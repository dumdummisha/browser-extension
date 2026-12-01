import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { COMPONENT_VERSION } from '../host/component-version.js'
import { armDeadline } from '../protocol/deadline-timer.js'
import { type BridgeEvent, type BridgePlatform, platformOf } from '../protocol/events.js'
import type { ConnectionState } from '../protocol/handshake.js'
import type { BridgeIncompatible, RelayMessage } from '../protocol/messages.js'
import {
  chunkCount,
  chunkRange,
  FILE_DOWNLOAD_MAX_BYTES,
  type PreparedUpload,
  SLACK_BRIDGE_METHODS,
  type SlackAccount,
  type SlackAnswer,
  type SlackBridgeMethod,
  type SlackBridgeParams,
  type SlackMethod,
} from '../protocol/slack.js'
import type { BridgeStatus } from '../protocol/status.js'
import {
  TAB_BRIDGE_METHODS,
  type TabBridgeMethod,
  type TabBridgeParams,
  type TabBridgeResult,
} from '../protocol/tab.js'
import { DownloadStream, type ReplyPart } from './download-stream.js'
import { BridgeError, RelayConnection } from './relay-connection.js'

export { FileTooLargeError } from './download-stream.js'
export { BridgeError, BridgeIncompatibleError } from './relay-connection.js'

// A client of the relay's socket (src/host/relay.ts): the app's Slack calls, file transfers and, once it listens, the
// extension's events and status, and the browser tools' tab commands. One connection carries all of it, once its
// handshake completed (relay-connection.ts); while the client listens, it connects again after the relay went away
// (the browser quit, the extension reloaded) and sends listen again once ready, so it stays the listener. A client that
// does not listen connects again on its next request.

// The default request timeout: an upload's bytes go to Slack within one request, and a download's whole transfer within
// one.
export const REQUEST_TIMEOUT_MS = 120_000
export const RECONNECT_DELAY_MS = 2_000

// Takes one event. The client acknowledges it only once the promise resolves, which the app makes happen only after it
// committed the event; a rejection leaves it unacknowledged, and the extension forwards it again.
export type EventHandler = (event: BridgeEvent) => Promise<void>
// Every status snapshot the extension pushes, and undefined each time a ready connection to the relay stops being
// ready (it dropped, or turned out incompatible).
export type StatusListener = (status: BridgeStatus | undefined) => void

// The bridge's own state, apart from Slack's: the state of the client's current connection (closed when it has none),
// and the latest incompatibility it learned, kept through disconnects until a later handshake completes.
export interface IBridgeState {
  readonly connection: ConnectionState
  readonly incompatibility: BridgeIncompatible | null
}

export type BridgeStateListener = (state: IBridgeState) => void
export type UploadShare = Omit<SlackBridgeParams<'slackUploadFinish'>, 'account'>

export interface IBridgeClientOptions {
  readonly socketPath: string
  readonly requestTimeoutMs: number
  readonly reconnectDelayMs: number
  // Where an event the handler rejected is reported; it stays unacknowledged.
  readonly onHandlerError: (event: BridgeEvent, error: unknown) => void
}

type BridgeMethod = SlackBridgeMethod | TabBridgeMethod

// Why a request may not go out now: its caller gave up or its deadline passed; null when it may.
const unsendable = (method: BridgeMethod, signal: AbortSignal | undefined, deadline: number): BridgeError | null => {
  if (signal?.aborted === true) {
    return new BridgeError(`The caller abandoned ${method} before it was sent`)
  }

  if (deadline - Date.now() <= 0) {
    return new BridgeError(`The caller's deadline passed before ${method} was sent`)
  }

  return null
}

// Tries the call's cancel once. The call's own outcome stands whether or not the cancel is delivered. Only a download
// also stops on its own at its deadline in the extension; a page call already handed over has no such stop, and a tab
// command does not look at its caller giving up.
const cancelOnce = (connection: RelayConnection, id: number): void => {
  try {
    connection.send({ type: 'cancel', id })
  } catch {
    // The call settles all the same.
  }
}

export class BridgeClient {
  private connection: RelayConnection | null = null
  private handler: EventHandler | null = null
  private latestStatus: BridgeStatus | undefined
  private incompatibility: BridgeIncompatible | null = null
  private readonly statusListeners = new Set<StatusListener>()
  private readonly bridgeStateListeners = new Set<BridgeStateListener>()
  // Each platform's events, one at a time in the order they came: an event waits only for its own platform's previous
  // one, so a handler that has not settled holds back its platform's events and no other's.
  private readonly eventChains = new Map<BridgePlatform, Promise<void>>()
  private reconnectTimer: NodeJS.Timeout | undefined
  private nextId = 1
  private isClosed = false

  // Only a finite request timeout is accepted: NaN and positive infinity would leave every wait without a deadline it
  // can reach.
  constructor(private readonly options: IBridgeClientOptions) {
    if (!Number.isFinite(options.requestTimeoutMs)) {
      throw new RangeError(
        `The bridge client's requestTimeoutMs must be a finite number of milliseconds, not ${options.requestTimeoutMs}`
      )
    }
  }

  // Starts taking events. The client connects in the background and keeps connecting while the relay is away; the
  // status stream says when it is connected. Each connection's handshake is waited for within the client's request
  // timeout, as a request would wait for it.
  public listen(handler: EventHandler): void {
    const connection = this.current()
    this.handler = handler

    if (connection.state === 'ready') {
      connection.send({ type: 'listen' })
    } else {
      this.awaitListenerReadiness(connection)
    }
  }

  // The latest status snapshot; undefined while the client is not connected or has had none since it connected.
  public status(): BridgeStatus | undefined {
    return this.latestStatus
  }

  public onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener)

    return () => {
      this.statusListeners.delete(listener)
    }
  }

  public bridgeState(): IBridgeState {
    return { connection: this.connection?.state ?? 'closed', incompatibility: this.incompatibility }
  }

  // Every change of the bridge's own state: a connection that became ready, turned out incompatible or closed, and a
  // caller's deadline that passed before the handshake completed.
  public onBridgeState(listener: BridgeStateListener): () => void {
    this.bridgeStateListeners.add(listener)

    return () => {
      this.bridgeStateListeners.delete(listener)
    }
  }

  // signal, on this and the other Slack methods: aborting it abandons the call, and only that call. It rejects at once,
  // and once the cancel reaches the extension, nothing more of the call is handed to a Slack page, and a download's
  // fetch stops; what was already handed to a page still goes out.
  public async call(
    account: SlackAccount,
    method: SlackMethod,
    params: Readonly<Record<string, string>>,
    signal?: AbortSignal
  ): Promise<SlackAnswer> {
    const { slackCall } = SLACK_BRIDGE_METHODS
    const answer = await this.request('slackCall', slackCall.params.parse({ account, method, params }), signal)

    return slackCall.result.parse(answer)
  }

  // A private file, streamed from the extension part by part as the stream asks for more (download-stream.ts). The
  // caller reads it to its end or destroys it; only the end means a complete file, and an error after some data means a
  // prefix to discard. A file past FILE_DOWNLOAD_MAX_BYTES fails with FileTooLargeError. One deadline covers the whole
  // download, its parts' delivery and any time the stream is left unread included.
  public async download(account: SlackAccount, url: string, signal?: AbortSignal): Promise<Readable> {
    const method = 'slackDownload'
    const params = SLACK_BRIDGE_METHODS.slackDownload.params.parse({ account, url })
    const deadline = Date.now() + this.options.requestTimeoutMs

    const early = unsendable(method, signal, deadline)
    if (early !== null) {
      throw early
    }

    const connection = await this.ready(deadline, signal, method)

    // Nothing asynchronous runs from here until the request is sent, with its call registered first, so no part can
    // come before the download takes it.
    return new Promise((resolve, reject) => {
      const late = unsendable(method, signal, deadline)
      if (late !== null) {
        reject(late)
        return
      }

      const id = this.nextId
      const { requestTimeoutMs: timeoutMs } = this.options
      const limitBytes = FILE_DOWNLOAD_MAX_BYTES
      const download = new DownloadStream({ connection, id, limitBytes, timeoutMs, signal, resolve, reject })
      connection.calls.set(id, download.call)

      try {
        connection.send({ type: 'request', id, method, params, deadline })
      } catch (error) {
        connection.calls.delete(id)
        reject(error instanceof Error ? error : new BridgeError(String(error)))
        return
      }

      this.nextId += 1
      download.start(deadline)
    })
  }

  // The first upload step: the bytes go to Slack, which answers the file's id; nobody sees the file until finishUpload.
  public async prepareUpload(
    account: SlackAccount,
    filename: string,
    bytes: Uint8Array,
    signal?: AbortSignal
  ): Promise<PreparedUpload> {
    const { slackUploadChunk, slackUploadPrepare } = SLACK_BRIDGE_METHODS
    const uploadId = randomUUID()

    for (let index = 0; index < chunkCount(bytes.byteLength); index += 1) {
      const { start, end } = chunkRange(index, bytes.byteLength)
      const data = Buffer.from(bytes.subarray(start, end)).toString('base64')

      slackUploadChunk.result.parse(
        await this.request('slackUploadChunk', slackUploadChunk.params.parse({ uploadId, index, data }), signal)
      )
    }

    const params = slackUploadPrepare.params.parse({ account, uploadId, filename, byteLength: bytes.byteLength })

    return slackUploadPrepare.result.parse(await this.request('slackUploadPrepare', params, signal))
  }

  // The second upload step: shares exactly the prepared file, and answers Slack's completion answer as it is.
  public async finishUpload(account: SlackAccount, share: UploadShare, signal?: AbortSignal): Promise<SlackAnswer> {
    const { slackUploadFinish } = SLACK_BRIDGE_METHODS
    const params = slackUploadFinish.params.parse({ account, ...share })

    return slackUploadFinish.result.parse(await this.request('slackUploadFinish', params, signal))
  }

  // A tab command of the browser tools, with its result checked against the protocol.
  public async tab<TMethod extends TabBridgeMethod>(
    method: TMethod,
    params: TabBridgeParams<TMethod>
  ): Promise<TabBridgeResult<TMethod>> {
    const { params: paramsSchema, result } = TAB_BRIDGE_METHODS[method]

    return result.parse(await this.request(method, paramsSchema.parse(params)))
  }

  // The app a client brings to the front to raise the browser; null when the native host could not tell. It waits for
  // the connection's handshake within the client's request timeout.
  public async browserApp(): Promise<string | null> {
    const connection = await this.ready(Date.now() + this.options.requestTimeoutMs, undefined, 'browserApp')

    return connection.browserApp
  }

  public close(): Promise<void> {
    this.isClosed = true
    this.handler = null
    clearTimeout(this.reconnectTimer)
    this.connection?.destroy()
    this.connection = null

    return Promise.resolve()
  }

  // Resolves with the extension's result. Rejects when no answer came: the connection dropped or turned out
  // incompatible, the call timed out, the caller abandoned it, or the extension answered an error; for a write, the
  // outcome is then unknown. The deadline is set before the connection is, and bounds the handshake, the request and
  // its reply alike: the request carries it, so the extension sends nothing of it to Slack once the client stopped
  // waiting; an abandoned or timed-out call is cancelled at the extension.
  private async request(method: BridgeMethod, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const deadline = Date.now() + this.options.requestTimeoutMs

    if (signal?.aborted === true) {
      throw new BridgeError(`The caller abandoned ${method} before it was sent`)
    }

    const connection = await this.ready(deadline, signal, method)

    // Nothing asynchronous runs from here until the request is sent and registered, so the signal, the deadline and
    // the connection's state are checked where they hold for the send itself.
    return new Promise((resolve, reject) => {
      const late = unsendable(method, signal, deadline)
      if (late !== null) {
        reject(late)
        return
      }

      const id = this.nextId

      try {
        connection.send({ type: 'request', id, method, params, deadline })
      } catch (error) {
        reject(error instanceof Error ? error : new BridgeError(String(error)))
        return
      }

      this.nextId += 1

      // A call that was abandoned or timed out is cancelled at the extension, while the connection can carry it: a
      // closed or incompatible one already failed the call.
      const cancel = (): void => {
        if (connection.state === 'ready') {
          cancelOnce(connection, id)
        }
      }

      const abandon = (): void => {
        connection.calls.delete(id)
        clearDeadline()
        cancel()
        reject(new BridgeError(`The caller abandoned ${method}`))
      }

      const clearDeadline = armDeadline(deadline, () => {
        connection.calls.delete(id)
        signal?.removeEventListener('abort', abandon)
        cancel()
        reject(new BridgeError(`The extension did not answer ${method} within ${this.options.requestTimeoutMs}ms`))
      })

      const release = (): void => {
        clearDeadline()
        signal?.removeEventListener('abort', abandon)
      }

      connection.calls.set(id, { method, resolve, reject, release })
      signal?.addEventListener('abort', abandon, { once: true })
    })
  }

  // The current connection once it is ready, waited for within deadline and signal.
  private async ready(deadline: number, signal: AbortSignal | undefined, what: string): Promise<RelayConnection> {
    const connection = this.current()
    await connection.whenReady(deadline, signal, what)

    return connection
  }

  // The connection a caller uses: the current one unless it closed, else a new one. An incompatible connection stays
  // current, so callers get its diagnostic at once until the relay ends it.
  private current(): RelayConnection {
    if (this.isClosed) {
      throw new BridgeError('The bridge client is closed')
    }

    if (this.connection === null || this.connection.state === 'closed') {
      this.connection = new RelayConnection(this.options.socketPath, COMPONENT_VERSION, {
        onMessage: (connection, message) => this.receive(connection, message),
        onReady: (connection) => this.connectionReady(connection),
        onIncompatible: (diagnostic) => this.connectionIncompatible(diagnostic),
        onClose: (connection, wasReady) => this.connectionClosed(connection, wasReady),
      })
    }

    return this.connection
  }

  // The listener's wait for a connection's handshake. Its failure is the connection's to report; once ready, the
  // connection sends listen (connectionReady).
  private awaitListenerReadiness(connection: RelayConnection): void {
    connection.whenReady(Date.now() + this.options.requestTimeoutMs, undefined, 'listen').catch(() => undefined)
  }

  private connectionReady(connection: RelayConnection): void {
    this.incompatibility = null

    if (this.handler !== null) {
      connection.send({ type: 'listen' })
    }

    this.publishBridgeState()
  }

  // Only a ready connection brings status, so a status still held came over the connection that just failed.
  private connectionIncompatible(diagnostic: BridgeIncompatible): void {
    this.incompatibility = diagnostic

    if (this.latestStatus !== undefined) {
      this.publishStatus(undefined)
    }

    this.publishBridgeState()
  }

  private connectionClosed(connection: RelayConnection, wasReady: boolean): void {
    if (this.connection === connection) {
      this.connection = null
    }

    this.disconnected(wasReady)
    this.publishBridgeState()
  }

  private receive(connection: RelayConnection, message: RelayMessage): void {
    switch (message.type) {
      case 'reply-part':
        this.receivePart(connection, message)
        return
      case 'reply': {
        const call = connection.calls.get(message.id)
        if (call === undefined) {
          return
        }

        connection.calls.delete(message.id)
        call.release()

        if ('error' in message) {
          call.reject(new BridgeError(`The extension failed ${call.method}: ${message.error}`))
        } else {
          call.resolve(message.result)
        }

        return
      }
      case 'event': {
        const platform = platformOf(message)
        const next = (this.eventChains.get(platform) ?? Promise.resolve()).then(() => this.deliver(connection, message))
        this.eventChains.set(
          platform,
          next.catch(() => undefined)
        )
        void next
        return
      }
      case 'status':
        this.publishStatus(message)
    }
  }

  // A part goes to its download. A part for a call that is no download breaks that call's sequence: it fails, and only
  // it, and is cancelled at the extension.
  private receivePart(connection: RelayConnection, part: ReplyPart): void {
    const call = connection.calls.get(part.id)
    if (call === undefined) {
      return
    }

    if (call.part !== undefined) {
      call.part(part)
      return
    }

    connection.calls.delete(part.id)
    call.release()
    cancelOnce(connection, part.id)
    call.reject(new BridgeError(`The extension sent a download part for ${call.method}, which downloads nothing`))
  }

  // Each platform's events are handled one at a time, in the order they came. The ack goes back on the connection that
  // brought the event while it is still ready; if it closed or turned out incompatible meanwhile, the extension
  // forwards the event again to a compatible listener, and the app's commit takes the repeat.
  private async deliver(connection: RelayConnection, event: BridgeEvent): Promise<void> {
    const { handler } = this
    if (handler === null) {
      return
    }

    try {
      await handler(event)
    } catch (error) {
      this.options.onHandlerError(event, error)
      return
    }

    if (connection.state === 'ready') {
      connection.send({ type: 'ack', id: event.id })
    }
  }

  private disconnected(wasConnected: boolean): void {
    if (wasConnected) {
      this.publishStatus(undefined)
    }

    if (this.handler !== null && !this.isClosed) {
      this.reconnectTimer = setTimeout(() => this.reconnect(), this.options.reconnectDelayMs)
    }
  }

  // A connection a request opened meanwhile already sent listen once it became ready.
  private reconnect(): void {
    if (this.handler === null || this.isClosed) {
      return
    }

    const connection = this.current()
    if (connection.state === 'awaiting-hello') {
      this.awaitListenerReadiness(connection)
    }
  }

  private publishStatus(status: BridgeStatus | undefined): void {
    this.latestStatus = status

    for (const listener of this.statusListeners) {
      listener(status)
    }
  }

  private publishBridgeState(): void {
    const state = this.bridgeState()

    for (const listener of this.bridgeStateListeners) {
      listener(state)
    }
  }
}
