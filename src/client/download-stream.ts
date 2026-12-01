import { Readable } from 'node:stream'
import { armDeadline } from '../protocol/deadline-timer.js'
import type { RelayMessage } from '../protocol/messages.js'
import { DownloadResultSchema, FILE_CHUNK_BYTES } from '../protocol/slack.js'
import { BridgeError, type IPendingCall, type RelayConnection } from './relay-connection.js'

// The extension stopped a download at the first read past its limit: limitBytes is the limit, receivedBytes what had
// arrived by then, that read included. No complete file came.
export class FileTooLargeError extends BridgeError {
  constructor(
    public readonly limitBytes: number,
    public readonly receivedBytes: number
  ) {
    super(
      `Slack sent more than the ${limitBytes}-byte download limit for the file: ${receivedBytes} bytes had arrived ` +
        'when the download was stopped, so no complete file was returned'
    )

    this.name = 'FileTooLargeError'
  }
}

export type ReplyPart = Extract<RelayMessage, { type: 'reply-part' }>

// What a download needs of its connection: whether it can carry a message, sending one, and its calls by request id.
export type DownloadConnection = Pick<RelayConnection, 'state' | 'send' | 'calls'>

// One download as its request went out: the connection and the request's id, the most bytes it may carry (the
// protocol's FILE_DOWNLOAD_MAX_BYTES, which the client passes), the client's request timeout, which its error names,
// the caller's signal, and how download() settles before the stream is handed out.
export interface IDownloadCall {
  readonly connection: DownloadConnection
  readonly id: number
  readonly limitBytes: number
  readonly timeoutMs: number
  readonly signal: AbortSignal | undefined
  readonly resolve: (stream: Readable) => void
  readonly reject: (error: Error) => void
}

// awaiting-first: no part came yet; streaming: parts are coming, and owed holds a part whose ack the stream has not
// asked for yet; succeeded and failed are settled, and nothing that comes after changes them.
type DownloadState = 'awaiting-first' | 'streaming' | 'succeeded' | 'failed'

// A download's reply as a stream (protocol messages.ts reply-part): the stream is handed out with part 0, or already
// ended for an empty file, and each part is acknowledged when the stream next asks for data after it was pushed, so the
// extension sends no part the stream has no room for. A consumer that keeps the stream's high-water mark at one part
// holds about one part buffered and one in flight. A terminal success ends the stream after every pushed byte, which
// stays readable. A failure before the hand-out rejects download(); after it, it destroys the stream, which keeps the
// error for a consumer that reads later. Traffic that reads but breaks the download's sequence fails this download
// alone and cancels it at the extension, as a timeout, the caller's signal or the consumer's destroy does. The
// download's bookkeeping (its timer, its caller's listener and its call record) is released when it settles; the
// release is idempotent, since the client's receive releases a replied call before handing it the reply.
export class DownloadStream {
  public readonly call: IPendingCall
  private state: DownloadState = 'awaiting-first'
  private next = 0
  private count = 0
  private isAfterShortPart = false
  private owed: number | null = null
  private isHandedOut = false
  private clearDeadline: () => void = () => undefined
  private readonly stream: Readable

  constructor(private readonly download: IDownloadCall) {
    this.stream = new Readable({
      highWaterMark: FILE_CHUNK_BYTES,
      read: () => this.onRead(),
      destroy: (error, callback) => {
        this.onDestroy()
        callback(error)
      },
    })

    // An error the stream holds is the consumer's to read, also when nothing listens yet: an error that arrives in the
    // same socket read as a part destroys the stream before the consumer could attach a listener.
    this.stream.on('error', () => undefined)

    this.call = {
      method: 'slackDownload',
      resolve: (result) => this.onResult(result),
      reject: (error) => this.fail(error, false),
      release: () => this.release(),
      part: (part) => this.onPart(part),
    }
  }

  // Starts the download's clock, running out at deadline (milliseconds since the epoch), and listens to its caller,
  // once its request went out.
  public start(deadline: number): void {
    const { signal, timeoutMs } = this.download

    this.clearDeadline = armDeadline(deadline, () => {
      this.fail(new BridgeError(`The extension did not answer slackDownload within ${timeoutMs}ms`), true)
    })

    signal?.addEventListener('abort', this.onAbort, { once: true })
  }

  private readonly onAbort = (): void => {
    this.fail(new BridgeError('The caller abandoned slackDownload'), true)
  }

  private isLive(): boolean {
    return this.state === 'awaiting-first' || this.state === 'streaming'
  }

  // A part is pushed with its ack owed first, so a read the push itself causes finds the ack to send. Nothing is
  // written after the push: a consumer reading in its data event may already have acknowledged or destroyed.
  private onPart({ index, data }: ReplyPart): void {
    if (!this.isLive()) {
      return
    }

    const bytes = Buffer.from(data, 'base64')
    const broken = this.brokenBy(index, bytes.length)
    if (broken !== null) {
      this.fail(new BridgeError(`The extension sent a download part that breaks the protocol (${broken})`), true)
      return
    }

    const isFirst = this.state === 'awaiting-first'
    this.state = 'streaming'
    this.next = index + 1
    this.count += bytes.length
    this.isAfterShortPart = bytes.length < FILE_CHUNK_BYTES
    this.owed = index
    this.isHandedOut = true
    this.stream.push(bytes)

    if (isFirst) {
      this.download.resolve(this.stream)
    }
  }

  // What is wrong with part index of byteLength decoded bytes here, or null when it is the part due.
  private brokenBy(index: number, byteLength: number): string | null {
    if (this.owed !== null) {
      return `part ${index} came while part ${this.owed} was unacknowledged`
    }

    if (index !== this.next) {
      return `part ${index} came where part ${this.next} was due`
    }

    if (this.isAfterShortPart) {
      return `part ${index} came after a part shorter than ${FILE_CHUNK_BYTES} bytes`
    }

    if (byteLength > FILE_CHUNK_BYTES) {
      return `part ${index} holds ${byteLength} bytes, more than ${FILE_CHUNK_BYTES}`
    }

    if (this.count + byteLength > this.download.limitBytes) {
      return `part ${index} brings the file to ${this.count + byteLength} bytes, past the ${this.download.limitBytes}-byte limit`
    }

    return null
  }

  // The stream asks for more: the owed ack goes, once. A read with nothing owed sends nothing and keeps nothing, since
  // the next push answers it.
  private onRead(): void {
    const { owed } = this
    if (!this.isLive() || owed === null) {
      return
    }

    this.owed = null

    try {
      this.download.connection.send({ type: 'part-ack', id: this.download.id, index: owed })
    } catch (error) {
      this.fail(error instanceof Error ? error : new BridgeError(String(error)), false)
    }
  }

  // The terminal reply's result: the length every part added up to, which ends the stream once the last part's ack
  // went, or the refusal of a file past the limit.
  private onResult(raw: unknown): void {
    if (!this.isLive()) {
      return
    }

    const result = DownloadResultSchema.safeParse(raw)
    if (!result.success) {
      this.breakSequence('its result does not read')
      return
    }

    if (!result.data.ok) {
      this.fail(new FileTooLargeError(result.data.limitBytes, result.data.receivedBytes), false)
      return
    }

    if (this.owed !== null) {
      this.breakSequence(`the download ended while part ${this.owed} was unacknowledged`)
      return
    }

    if (result.data.byteLength !== this.count) {
      this.breakSequence(`the download ended at ${result.data.byteLength} bytes where ${this.count} arrived`)
      return
    }

    this.succeed()
  }

  // The bookkeeping goes before the stream's end, so the stream's own destroy after its end cancels nothing, and every
  // pushed byte stays for the consumer.
  private succeed(): void {
    this.release()
    this.state = 'succeeded'
    this.stream.push(null)

    if (!this.isHandedOut) {
      this.isHandedOut = true
      this.download.resolve(this.stream)
    }
  }

  private breakSequence(check: string): void {
    this.fail(new BridgeError(`The extension sent a download reply that breaks the protocol (${check})`), true)
  }

  // Settles the download as failed, once: the state is written before the stream is destroyed, so nothing runs on it
  // after a destroy that acts at once.
  private fail(error: Error, isCancelled: boolean): void {
    if (!this.isLive()) {
      return
    }

    this.release()
    this.state = 'failed'
    this.owed = null

    if (isCancelled) {
      this.cancel()
    }

    if (this.isHandedOut) {
      this.stream.destroy(error)
    } else {
      this.download.reject(error)
    }
  }

  // The consumer destroyed the stream (destroy(), a loop that broke off, a failed pipeline): the download is
  // abandoned. A stream destroyed after its end or after a failure cancels nothing.
  private onDestroy(): void {
    if (!this.isLive()) {
      return
    }

    this.release()
    this.state = 'failed'
    this.owed = null
    this.cancel()
  }

  // A cancel goes only while the connection can carry it: a closed or incompatible one already failed the download. It
  // is tried once; one that cannot be sent leaves the extension to stop at the deadline, and the download's own outcome
  // stands either way.
  private cancel(): void {
    const { connection, id } = this.download

    if (connection.state !== 'ready') {
      return
    }

    try {
      connection.send({ type: 'cancel', id })
    } catch {
      // The download settles all the same.
    }
  }

  private release(): void {
    const { connection, id, signal } = this.download

    this.clearDeadline()
    signal?.removeEventListener('abort', this.onAbort)
    connection.calls.delete(id)
  }
}
