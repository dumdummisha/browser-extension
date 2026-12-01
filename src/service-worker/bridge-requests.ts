import type { ExtensionFrame, HostFrame } from '../protocol/messages.js'

export type BridgeRequest = Extract<HostFrame, { type: 'request' }>
type BridgeReply = Extract<ExtensionFrame, { type: 'reply' }>

// How a handler learns its caller has given up: the caller's deadline, in milliseconds since the epoch, and a signal
// that aborts when the caller cancelled the request or can no longer take its reply.
export interface IAbandonment {
  readonly deadline: number
  readonly signal: AbortSignal
}

// How a handler streams its reply in parts (protocol messages.ts reply-part): send posts part index on the request's
// own link at once and throws when posting fails. On a link that is no longer ready it posts nothing and says nothing;
// a link stops being ready only when it closes or turns incompatible, which aborts the request, so its credit wait
// ends. credit waits for the client's ack of that part, and rejects
// with the signal's reason once it aborts. The request grants part 0, so each part but the first is sent only after
// the previous one's credit. A part is sent and its credit installed with nothing asynchronous between them, so the ack
// cannot come before its wait.
export interface IPartChannel {
  readonly send: (index: number, bytes: Uint8Array) => void
  readonly credit: (index: number, signal: AbortSignal) => Promise<void>
}

export type RequestHandler = (params: unknown, abandonment: IAbandonment, parts: IPartChannel) => unknown

// The one wait for a part's ack a request may have.
interface ICreditSlot {
  readonly index: number
  readonly resolve: () => void
  readonly signal: AbortSignal
  readonly onAbort: () => void
}

// A request's credit: at most one part waits for its ack. Only the ack of the waiting part's index grants it; an ack of
// any other index, a repeat, or one that comes after the wait moved on grants nothing. The slot is cleared before its
// wait settles, so whatever runs next finds it free.
export class PartCredit {
  private slot: ICreditSlot | null = null

  public wait(index: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(signal.reason)
    }

    if (this.slot !== null) {
      return Promise.reject(new Error(`Part ${index} waited for credit while part ${this.slot.index} still did`))
    }

    const { promise, resolve, reject } = Promise.withResolvers<undefined>()

    const onAbort = (): void => {
      this.slot = null
      reject(signal.reason)
    }

    this.slot = { index, resolve: () => resolve(undefined), signal, onAbort }
    signal.addEventListener('abort', onAbort, { once: true })

    return promise
  }

  public grant(index: number): void {
    const { slot } = this
    if (slot?.index !== index) {
      return
    }

    this.slot = null
    slot.signal.removeEventListener('abort', slot.onAbort)
    slot.resolve()
  }
}

// Throws once the caller has given up, or will have by at, so nothing more of the request is handed to a page.
export const throwIfAbandoned = ({ deadline, signal }: IAbandonment, at = Date.now()): void => {
  if (signal.aborted || at >= deadline) {
    throw new Error('The caller gave up on the request before it was sent, so it was not sent')
  }
}

// The reply to one request, from the handler its method names: the Slack methods and the tab methods, whose names
// never overlap (protocol tab.ts). A handler that throws or rejects answers its own request with the error, so a
// failing command never reaches the rest of the service worker: the Slack observer, the pending queue and the other
// requests carry on.
export const answerRequest = async (
  handlers: Readonly<Record<string, RequestHandler>>,
  { id, method, params, deadline }: BridgeRequest,
  signal: AbortSignal,
  parts: IPartChannel
): Promise<BridgeReply> => {
  const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined
  if (handler === undefined) {
    return {
      type: 'reply',
      id,
      error: `This extension does not know ${method}; it is older than its client. Reload it.`,
    }
  }

  try {
    return { type: 'reply', id, result: await handler(params, { deadline, signal }, parts) }
  } catch (error) {
    return { type: 'reply', id, error: error instanceof Error ? error.message : String(error) }
  }
}
