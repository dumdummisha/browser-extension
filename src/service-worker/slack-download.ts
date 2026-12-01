import { armDeadline } from '../protocol/deadline-timer.js'
import { FILE_CHUNK_BYTES, FILE_DOWNLOAD_MAX_BYTES } from '../protocol/slack.js'
import type { IAbandonment, IPartChannel } from './bridge-requests.js'

// A private Slack file, fetched by the service worker itself rather than by a Slack page. A page's fetch of
// files.slack.com is a cross-origin read from app.slack.com, which the browser lets the page see only when Slack's
// response allows the page's origin, and Slack sends that for some files and not for others. The extension's own
// context reads any response from a host its host access covers (manifest.json host_permissions), so the read does not
// depend on which files Slack allows. The request goes with the browser's cookies and no token: the browser sends each
// cookie only to the hosts its domain covers, so Slack's cookies, whose domain is slack.com, go to no other domain, a
// host a redirect leads to included.

// Where a private file's bytes are taken from: files.slack.com, the host of url_private and url_private_download in
// Slack's file object (docs.slack.dev/messaging/working-with-files), and the only host the protocol accepts a file's
// address on (protocol slack.ts FILE_URL_HOSTNAME).
const SLACK_FILE_ORIGINS: ReadonlySet<string> = new Set(['https://files.slack.com'])

// Why a download did not complete, as a fixed code, which the caller words (service-worker.ts):
// - deadline-passed: the caller's deadline passed before the request went out, so nothing was sent
// - caller-gone: the caller gave up before the request went out, so nothing was sent
// - file-unreachable: fetch rejected, so no response came (a network failure, or a request the browser blocked)
// - file-refused: the response came from a Slack file origin with a status other than 2xx
// - file-bytes-lost: the response's bytes stopped arriving
// - part-undelivered: a part could not be posted to the native host
// - transfer-deadline-passed: the caller's deadline passed after the request went out
// - transfer-abandoned: the caller gave up after the request went out
export type SlackDownloadFailure =
  | 'deadline-passed'
  | 'caller-gone'
  | 'file-unreachable'
  | 'file-refused'
  | 'file-bytes-lost'
  | 'part-undelivered'
  | 'transfer-deadline-passed'
  | 'transfer-abandoned'

// What a download answers. file: every byte went out in parts, byteLength in all. file-redirected: the response came
// from somewhere other than a Slack file origin, after a redirect, so its bytes were not taken; endedAt is the scheme
// and host it came from, never its path or query, which can carry a signature, and null for an address that does not
// read as a URL with a host. too-large: the read that would pass FILE_DOWNLOAD_MAX_BYTES came, receivedBytes counting
// it, and none of it went out. failed: receivedBytes is what had arrived when it stopped.
export type SlackDownloadResult =
  | { readonly kind: 'file'; readonly byteLength: number }
  | { readonly kind: 'file-redirected'; readonly endedAt: string | null }
  | { readonly kind: 'too-large'; readonly receivedBytes: number }
  | {
      readonly kind: 'failed'
      readonly failure: SlackDownloadFailure
      readonly status: number | null
      readonly receivedBytes: number
    }

// Why the download's own controller aborted: its deadline, its caller giving up, or the cleanup after an outcome.
const DEADLINE = Symbol('deadline')
const ABANDONED = Symbol('abandoned')
const CLEANUP = Symbol('cleanup')

// Thrown once the download is seen stopped, with the reason its controller aborted with.
class TransferStopped extends Error {
  constructor(public readonly reason: unknown) {
    super('The download stopped')
  }
}

// What the download holds that its cleanup releases, and the body bytes counted so far.
interface IHeldBody {
  response: Response | null
  reader: ReadableStreamDefaultReader<Uint8Array> | null
  receivedBytes: number
}

// The part being filled: its buffer and how much of it is filled, the unread rest of the last read with where that rest
// starts, and whether the body ended.
interface IPartFill {
  readonly buffer: Uint8Array
  filled: number
  carry: Uint8Array | null
  carryOffset: number
  isEof: boolean
}

const failed = (failure: SlackDownloadFailure, status: number | null, receivedBytes: number): SlackDownloadResult => ({
  kind: 'failed',
  failure,
  status,
  receivedBytes,
})

const stoppedOutcome = (reason: unknown, receivedBytes: number): SlackDownloadResult => {
  if (reason === DEADLINE) {
    return failed('transfer-deadline-passed', null, receivedBytes)
  }

  if (reason === ABANDONED) {
    return failed('transfer-abandoned', null, receivedBytes)
  }

  throw new Error('The download stopped for a reason it does not know')
}

// Moves what the part can take of the last read's rest into the part. The rest was counted when it was read.
const takeCarry = (part: IPartFill, carry: Uint8Array): void => {
  const taken = Math.min(FILE_CHUNK_BYTES - part.filled, carry.length - part.carryOffset)
  part.buffer.set(carry.subarray(part.carryOffset, part.carryOffset + taken), part.filled)
  part.filled += taken
  part.carryOffset += taken

  if (part.carryOffset === carry.length) {
    part.carry = null
  }
}

// One read of the body, counted here and nowhere else. The read that would pass the limit ends the download with
// nothing of it sent; null means the download goes on.
const readOnce = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  part: IPartFill,
  held: IHeldBody,
  live: () => void
): Promise<SlackDownloadResult | null> => {
  let read: ReadableStreamReadResult<Uint8Array>

  try {
    read = await reader.read()
  } catch {
    live()
    return failed('file-bytes-lost', null, held.receivedBytes)
  }

  live()
  if (read.done) {
    part.isEof = true
    return null
  }

  const receivedBytes = held.receivedBytes + read.value.length
  if (receivedBytes > FILE_DOWNLOAD_MAX_BYTES) {
    return { kind: 'too-large', receivedBytes }
  }

  held.receivedBytes = receivedBytes
  part.carry = read.value
  part.carryOffset = 0

  return null
}

// Fills the part from the last read's rest first, then from fresh reads, until it is full or the body ended; an
// outcome that ends the download early comes back instead.
const fillPart = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  part: IPartFill,
  held: IHeldBody,
  live: () => void
): Promise<SlackDownloadResult | null> => {
  while (part.filled < FILE_CHUNK_BYTES && !part.isEof) {
    if (part.carry === null) {
      const ended = await readOnce(reader, part, held, live)
      if (ended !== null) {
        return ended
      }
    } else {
      takeCarry(part, part.carry)
    }
  }

  return null
}

// The client's ack of the part sent last. A wait that ends without the download being stopped is a failure of the
// credit, not of the file.
const awaitCredit = async (credited: Promise<void>, live: () => void): Promise<void> => {
  try {
    await credited
  } catch {
    live()
    throw new Error("A part's credit ended though the download had not stopped")
  }

  live()
}

// Sends the body in parts of FILE_CHUNK_BYTES, the last one shorter, each only after the client acknowledged the one
// before (the request itself grants part 0), so no more of the body is read while the client has not asked for it.
// The download holds the part being filled and at most the rest of one read beside it. Once the body ended, the last
// part's ack is waited for before the file is answered, so the terminal reply never overtakes it.
const streamParts = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  parts: IPartChannel,
  signal: AbortSignal,
  held: IHeldBody,
  live: () => void
): Promise<SlackDownloadResult> => {
  const part: IPartFill = {
    buffer: new Uint8Array(FILE_CHUNK_BYTES),
    filled: 0,
    carry: null,
    carryOffset: 0,
    isEof: false,
  }

  for (let index = 0; ; index += 1) {
    const ended = await fillPart(reader, part, held, live)
    if (ended !== null) {
      return ended
    }

    live()
    if (part.filled === 0) {
      return { kind: 'file', byteLength: held.receivedBytes }
    }

    try {
      parts.send(index, part.buffer.subarray(0, part.filled))
    } catch {
      return failed('part-undelivered', null, held.receivedBytes)
    }

    // Installed with nothing asynchronous since the send, so the ack cannot come before its wait.
    const credited = parts.credit(index, signal)
    await awaitCredit(credited, live)
    part.filled = 0
  }
}

// The fetch and what its response holds. An abort or a passed deadline seen at any check is reported as that, before
// the response is classified.
const download = async (
  url: string,
  signal: AbortSignal,
  parts: IPartChannel,
  held: IHeldBody,
  live: () => void
): Promise<SlackDownloadResult> => {
  let response: Response

  try {
    response = await fetch(url, { credentials: 'include', redirect: 'follow', signal })
  } catch {
    live()
    return failed('file-unreachable', null, 0)
  }

  held.response = response
  live()

  const endedAt = URL.parse(response.url)
  if (endedAt === null || !SLACK_FILE_ORIGINS.has(endedAt.origin)) {
    const isHostRead = endedAt !== null && endedAt.host !== ''

    return { kind: 'file-redirected', endedAt: isHostRead ? `${endedAt.protocol}//${endedAt.host}` : null }
  }

  if (!response.ok) {
    return failed('file-refused', response.status, 0)
  }

  const { body } = response
  if (body === null) {
    return { kind: 'file', byteLength: 0 }
  }

  held.reader = body.getReader()

  return streamParts(held.reader, parts, signal, held, live)
}

// Releases what the download held. A download that did not end with its file cancels the body, so its source stops,
// before the reader's lock goes, since releasing the lock alone leaves the source running. A body that fails to cancel
// or a lock already released leaves nothing more to release, and never replaces the outcome.
const releaseBody = async ({ response, reader }: IHeldBody, isFile: boolean): Promise<void> => {
  try {
    if (!isFile && reader !== null) {
      await reader.cancel()
    } else if (!isFile && response?.body && !response.bodyUsed) {
      await response.body.cancel()
    }
  } catch {
    // The body is past cancelling; the lock below is released all the same.
  } finally {
    try {
      reader?.releaseLock()
    } catch {
      // A lock already released changes nothing.
    }
  }
}

// Fetches the file at url and sends it in parts through parts, only while its caller still waits. Nothing is sent once
// the caller gave up or its deadline passed, checked before the fetch; after that, a cancel, the deadline (by its timer
// and by the clock after every wait) or the loss of the connection aborts the fetch, the body's read and the wait for
// credit at any point. Slack may answer a file's address with a redirect, which the fetch follows, so the bytes are
// taken only from a response that came from a Slack file origin. The first outcome stands: the cleanup's own abort and
// release never replace it.
export const fetchSlackFile = async (
  url: string,
  { deadline, signal }: IAbandonment,
  parts: IPartChannel
): Promise<SlackDownloadResult> => {
  if (signal.aborted) {
    return failed('caller-gone', null, 0)
  }

  if (Date.now() >= deadline) {
    return failed('deadline-passed', null, 0)
  }

  const local = new AbortController()
  const clearDeadline = armDeadline(deadline, () => local.abort(DEADLINE))
  const onAbandon = (): void => local.abort(ABANDONED)
  signal.addEventListener('abort', onAbandon, { once: true })

  // An abort already seen keeps its reason; otherwise a passed deadline aborts now, whether or not its timer ran.
  const live = (): void => {
    if (signal.aborted) {
      local.abort(ABANDONED)
    }

    if (!local.signal.aborted && Date.now() >= deadline) {
      local.abort(DEADLINE)
    }

    if (local.signal.aborted) {
      throw new TransferStopped(local.signal.reason)
    }
  }

  const held: IHeldBody = { response: null, reader: null, receivedBytes: 0 }
  let outcome: SlackDownloadResult | null = null

  try {
    outcome = await download(url, local.signal, parts, held, live)

    return outcome
  } catch (error) {
    if (!(error instanceof TransferStopped)) {
      throw error
    }

    outcome = stoppedOutcome(error.reason, held.receivedBytes)

    return outcome
  } finally {
    const isFile = outcome?.kind === 'file'

    try {
      clearDeadline()
      signal.removeEventListener('abort', onAbandon)

      if (!isFile) {
        local.abort(CLEANUP)
      }
    } finally {
      await releaseBody(held, isFile)
    }
  }
}
