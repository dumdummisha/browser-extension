import { chmodSync, constants, lstatSync, rmSync } from 'node:fs'
import { type FileHandle, open } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  createFrameReader,
  createLineReader,
  encodeFrame,
  encodeLine,
  FRAME_HEADER_BYTES,
  HOST_MESSAGE_MAX_BYTES,
} from '../protocol/framing.js'
import {
  type IHandshakeEnd,
  incompatibility,
  incompatibilityMessage,
  isHello,
  readHello,
} from '../protocol/handshake.js'
import {
  type BridgeIncompatible,
  BridgeIncompatibleSchema,
  type ClientHello,
  type ClientMessage,
  ClientHelloSchema,
  ClientMessageSchema,
  ExtensionFrameSchema,
  ExtensionHelloSchema,
  type HostFrame,
  type HostHello,
  HostHelloSchema,
  PROTOCOL_REVISION,
  type RelayControl,
  type RelayMessage,
  type Takeover,
  TakeoverSchema,
} from '../protocol/messages.js'
import { ensurePrivateDir } from './paths.js'

// The steps of a takeover on Windows, as tests and probes observe them: a bind of the pipe name is tried, it bound, or
// another process holds the name; a connect to the holder was issued; the takeover lines were written to the holder.
export const TAKEOVER_STEPS = ['binding', 'bound', 'in-use', 'connecting', 'requested'] as const
export type TakeoverStep = (typeof TAKEOVER_STEPS)[number]

interface IRelayOptions {
  // The browser's end of the native messaging pipe: frames from the extension arrive on input, go out on output.
  readonly input: Readable
  readonly output: Writable
  // Where the relay listens: a socket path on macOS, a pipe name on Windows (paths.ts socketPathIn).
  readonly socketPath: string
  // The package version the host names in its hello (component-version.ts).
  readonly componentVersion: string
  // How long a host taking the bridge over waits for the holder's hello and for the holder to let go, in
  // milliseconds; when it passes, this host gives up and leaves the holder in place (on macOS it also releases the
  // bridge lock). null sets no deadline, so only a refusal, an answer or the end of the browser's pipe ends the
  // takeover. Its production value has to come from a measurement of host startup and takeover on the supported
  // systems, or from the owner: none exists yet, which is a release-readiness prerequisite (native-host.ts).
  readonly takeoverDeadlineMs: number | null
  // Told each step of a takeover on Windows as it happens; the host passes nothing.
  readonly onTakeoverStep?: (step: TakeoverStep) => void
}

// The host's extension leg (protocol handshake.ts). It never returns to awaiting-hello, and an incompatible leg stays so
// until the browser's pipe ends, which ends this host.
type ExtensionLegState =
  | { readonly state: 'awaiting-hello' | 'ready' }
  | { readonly state: 'incompatible'; readonly diagnostic: BridgeIncompatible }

// A line on its way to a client: a download part, tagged with the relay's id of its request so the part can be
// dropped while it waits; any other line; or the end of the connection.
type QueuedLine =
  | { readonly kind: 'part'; readonly line: string; readonly requestId: number }
  | { readonly kind: 'other'; readonly line: string }
  | { readonly kind: 'end' }

// What a client is sent, in order, without writing past what its socket takes: while the socket is full its lines wait
// in queue, and the next drain flushes them, waiting again at each write that fills the socket. flowing: lines go
// straight to the socket; blocked: they queue; closing: the queue holds what goes before the end (a refused
// connection's diagnostic, or what a client that half-closed was already given) and admits nothing more; ended: the end
// went out; closed: the socket closed. Only the outbox ends the socket, and nothing is written once it ended or closed.
class ClientOutbox {
  private state: 'flowing' | 'blocked' | 'closing' | 'ended' | 'closed' = 'flowing'
  private queue: QueuedLine[] = []

  constructor(private readonly socket: Socket) {}

  // A line for the client; a part names the relay's id of its request.
  public enqueue(line: string, partOf: number | null = null): void {
    const queued: QueuedLine = partOf === null ? { kind: 'other', line } : { kind: 'part', line, requestId: partOf }

    if (this.state === 'flowing') {
      this.write(queued)
    } else if (this.state === 'blocked') {
      this.queue.push(queued)
    }
  }

  // Drops the parts of the request still waiting in the queue; one already handed to the socket stays.
  public drop(requestId: number): void {
    this.queue = this.queue.filter((queued) => queued.kind !== 'part' || queued.requestId !== requestId)
  }

  // Ends the connection after the diagnostic, if any, discarding every line still waiting.
  public end(diagnostic: string | null): void {
    this.closeAfter(diagnostic === null ? [] : [{ kind: 'other', line: diagnostic }])
  }

  // Ends the connection after every line still waiting, admitting nothing more.
  public finish(): void {
    this.closeAfter(this.queue)
  }

  public closed(): void {
    this.socket.off('drain', this.flush)
    this.queue = []
    this.state = 'closed'
  }

  private closeAfter(lines: readonly QueuedLine[]): void {
    if (this.state !== 'flowing' && this.state !== 'blocked') {
      return
    }

    const isFlowing = this.state === 'flowing'
    this.queue = [...lines, { kind: 'end' }]
    this.state = 'closing'

    // A blocked socket's pending drain flushes the queue; a flowing one has none, so it is flushed now.
    if (isFlowing) {
      this.flush()
    }
  }

  // Writes the waiting lines in order until the queue empties, the end goes out, or a write fills the socket again.
  private readonly flush = (): void => {
    for (let queued = this.queue.shift(); queued !== undefined; queued = this.queue.shift()) {
      if (!this.write(queued)) {
        return
      }
    }

    if (this.state === 'blocked') {
      this.state = 'flowing'
    }
  }

  // Writes one line, or the end; false once the socket is full or ended, so nothing more goes now.
  private write(queued: QueuedLine): boolean {
    if (queued.kind === 'end') {
      this.queue = []
      this.state = 'ended'
      this.socket.end()
      return false
    }

    if (this.socket.write(queued.line)) {
      return true
    }

    if (this.state === 'flowing') {
      this.state = 'blocked'
    }

    this.socket.once('drain', this.flush)

    return false
  }
}

// A client connection, its leg and its outbox: awaiting its hello, agreed as a client or as a host taking the socket
// over, or refused, once the relay sent it the diagnostic and ended it.
interface IClientConnection {
  readonly socket: Socket
  readonly outbox: ClientOutbox
  leg: 'awaiting-hello' | ClientHello['role'] | 'refused'
}

interface IPendingRequest {
  readonly client: IClientConnection
  readonly clientId: number
}

// The longest line a client may send, in characters, twice the largest frame the extension takes, since a request that
// fits is about as long as its frame. A longer line closes the client's connection before it ends, so no client can
// make the relay hold an endless line; whether a message fits the extension is checked on its frame.
const CLIENT_LINE_MAX_LENGTH = 2 * HOST_MESSAGE_MAX_BYTES

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const warn = (message: string): void => {
  process.stderr.write(`misha-browser host: ${message}\n`)
}

// macOS's open(2) flag that takes an exclusive flock(2) lock on the file as it opens it, waiting while another open
// file holds one (sys/fcntl.h); Node names no constant for it. The kernel releases the lock when the file closes or its
// process dies, so a host that crashed never leaves the bridge locked.
const O_EXLOCK = 0x20
// Each flag is its own bit, so their sum is the mask open(2) takes.
const LOCK_OPEN_FLAGS = constants.O_RDWR + constants.O_CREAT + constants.O_NOFOLLOW + O_EXLOCK

// How a takeover ends when stop fires: its deadline passed or the browser's pipe ended, as stop's reason says.
const takeoverStopped = (socketPath: string, stop: AbortSignal): Error =>
  new Error(`Could not take ${socketPath} over: ${errorMessage(stop.reason)}`)

// Locks the bridge for this host, waiting while another host holds it, until the returned file closes. Hosts the
// browsers start together clear and bind the socket path one at a time under it, so none acts on what it found at the
// path while another changes it. The wait ends with stop. The open itself cannot be interrupted, so a lock it takes
// after stop fired is closed at once and goes no further.
const lockBridge = (socketPath: string, stop: AbortSignal): Promise<FileHandle> => {
  if (process.platform !== 'darwin') {
    throw new Error(`The bridge's lock takes macOS's O_EXLOCK, which ${process.platform} does not have`)
  }

  return new Promise((resolve, reject) => {
    const onStop = (): void => reject(takeoverStopped(socketPath, stop))
    stop.addEventListener('abort', onStop, { once: true })

    open(`${socketPath}.lock`, LOCK_OPEN_FLAGS, 0o600).then(
      (lock) => {
        stop.removeEventListener('abort', onStop)

        if (stop.aborted) {
          void lock.close()
        } else {
          resolve(lock)
        }
      },
      (error: unknown) => {
        stop.removeEventListener('abort', onStop)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    )

    if (stop.aborted) {
      onStop()
    }
  })
}

// The protocol fields of an end's hello.
const protocolOf = ({ componentVersion }: IHandshakeEnd): Pick<HostHello, 'protocolRevision' | 'componentVersion'> => ({
  protocolRevision: PROTOCOL_REVISION,
  componentVersion,
})

// Asks the relay holding the socket to let go, as a host taking it over (messages.ts takeover). The holder's hello must
// agree before takeover goes out; a holder of another revision, or one whose hello does not read, is refused with the
// diagnostic and keeps the socket, since the browser-restart recovery is what ends a host this one cannot talk to. A
// holder that refuses this host's hello sends its diagnostic before it ends the connection. Either refusal closes the
// connection at once, whether or not the holder ends its side. The holder's extension-leg state, which follows its
// hello, says nothing about the takeover and is dropped. stop ends the exchange from outside (its deadline passed, or
// the browser's pipe ended): the connection is destroyed and the takeover fails with stop's reason.
const takeOver = (holder: Socket, socketPath: string, local: IHandshakeEnd, stop: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const state: {
      isGreeted: boolean
      refusal: BridgeIncompatible | null
      isStopped: boolean
      failure?: Error
    } = { isGreeted: false, refusal: null, isStopped: false }

    const onStop = (): void => {
      state.isStopped = true
      holder.destroy()
    }

    const readLines = createLineReader((raw) => {
      if (state.isGreeted) {
        const diagnostic = BridgeIncompatibleSchema.safeParse(raw)
        if (diagnostic.success && diagnostic.data.leg === 'host-client') {
          state.refusal = diagnostic.data
          holder.destroy()
        }

        return
      }

      state.isGreeted = true

      const reading = readHello(raw, HostHelloSchema, local, 'host-client')
      if (reading.kind === 'incompatible') {
        state.refusal = reading.diagnostic
        holder.end(encodeLine(reading.diagnostic), () => holder.destroy())
        return
      }

      const hello: ClientHello = { type: 'hello', role: 'takeover', ...protocolOf(local) }
      holder.end(`${encodeLine(hello)}${encodeLine({ type: 'takeover' } satisfies Takeover)}`)
    }, CLIENT_LINE_MAX_LENGTH)

    holder.setEncoding('utf8')

    holder.on('data', (chunk: string) => {
      try {
        readLines(chunk)
      } catch (error) {
        holder.destroy(error instanceof Error ? error : new Error(String(error)))
      }
    })

    holder.on('error', (error) => {
      state.failure = error
    })

    holder.once('close', () => {
      stop.removeEventListener('abort', onStop)

      if (state.refusal !== null) {
        reject(new Error(`Could not take ${socketPath} over: ${incompatibilityMessage(state.refusal)}`))
      } else if (state.isStopped) {
        reject(takeoverStopped(socketPath, stop))
      } else if (state.isGreeted) {
        resolve()
      } else {
        reject(new Error(`The relay holding ${socketPath} closed before its hello`, { cause: state.failure }))
      }
    })

    if (stop.aborted) {
      onStop()
    } else {
      stop.addEventListener('abort', onStop, { once: true })
    }
  })

// Clears the socket path for this host, which holds the bridge lock, so no other host binds the path meanwhile. A relay
// listening there, another browser's host, is asked to let go (takeOver), and this host goes on only once that relay
// closed the connection, which it does after closing its server. Node removes a server's path when the
// server closes, so the path must be the other relay's to remove before this host binds it, never after. A socket
// nothing listens on, left by a host that crashed, is removed while it is still the file that refused the connection;
// anything else at the path is left alone.
const clearSocketPath = async (socketPath: string, componentVersion: string, stop: AbortSignal): Promise<void> => {
  const probed = lstatSync(socketPath, { throwIfNoEntry: false })
  if (probed === undefined) {
    return
  }

  // The connect ends with stop too: the connection is destroyed, so one that would complete later goes no further.
  const holder = createConnection(socketPath)

  const failure = await new Promise<NodeJS.ErrnoException | null>((resolve, reject) => {
    const onStop = (): void => {
      holder.destroy()
      reject(takeoverStopped(socketPath, stop))
    }

    const settle = (outcome: NodeJS.ErrnoException | null): void => {
      stop.removeEventListener('abort', onStop)
      resolve(outcome)
    }

    holder.once('connect', () => settle(null))
    holder.on('error', settle)
    stop.addEventListener('abort', onStop, { once: true })

    if (stop.aborted) {
      onStop()
    }
  })

  if (failure === null) {
    await takeOver(holder, socketPath, { role: 'takeover', componentVersion }, stop)
    return
  }

  if (failure.code === 'ENOENT') {
    return
  }

  const refused = lstatSync(socketPath, { throwIfNoEntry: false })
  const isProbedSocket = probed.isSocket() && refused?.dev === probed.dev && refused.ino === probed.ino
  if (failure.code !== 'ECONNREFUSED' || !isProbedSocket) {
    throw new Error(`${socketPath} holds no socket a relay can take over (${failure.message})`)
  }

  rmSync(socketPath)
}

// macOS: takes the socket path for this host under the bridge lock, then binds it, owner-only. A browser's pipe that
// ended meanwhile leaves the path to whoever holds it.
const takeSocketPath = async (
  server: Server,
  socketPath: string,
  componentVersion: string,
  stop: AbortSignal,
  pipe: { readonly isOpen: boolean }
): Promise<void> => {
  const lock = await lockBridge(socketPath, stop)

  try {
    await clearSocketPath(socketPath, componentVersion, stop)

    if (!pipe.isOpen) {
      return
    }

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })

    chmodSync(socketPath, 0o600)
  } finally {
    await lock.close()
  }
}

// Windows: binds the bridge's pipe name. True once this host holds it; false when another process holds it, since
// Windows refuses the first instance of a pipe whose name exists (EADDRINUSE). Any other failure rejects.
const bindPipeName = (server: Server, name: string): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const onListening = (): void => {
      server.off('error', onError)
      resolve(true)
    }

    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening)

      if (error.code === 'EADDRINUSE') {
        resolve(false)
      } else {
        reject(error)
      }
    }

    server.once('listening', onListening)
    server.once('error', onError)
    server.listen(name)
  })

// Windows: connects to the relay holding the bridge's pipe name; null when the name went away since the bind found it
// held (ENOENT), so the caller binds again. Any other failure rejects: a failed connect does not show that the holder
// is gone. While every instance the holder keeps for new connections is taken, libuv waits for one in a thread nothing
// interrupts, so stop settles the connect at once and destroys the connection, and libuv closes a pipe that opens
// after that on arrival.
const connectToHolder = (name: string, stop: AbortSignal): Promise<Socket | null> =>
  new Promise((resolve, reject) => {
    const holder = createConnection(name)

    const settle = (): void => {
      stop.removeEventListener('abort', onStop)
      holder.off('connect', onConnect)
      holder.off('error', onError)
    }

    const onConnect = (): void => {
      settle()
      resolve(holder)
    }

    const onError = (error: NodeJS.ErrnoException): void => {
      settle()

      if (error.code === 'ENOENT') {
        resolve(null)
      } else {
        reject(error)
      }
    }

    const onStop = (): void => {
      settle()
      holder.destroy()
      reject(takeoverStopped(name, stop))
    }

    holder.once('connect', onConnect)
    holder.once('error', onError)
    stop.addEventListener('abort', onStop, { once: true })

    if (stop.aborted) {
      onStop()
    }
  })

// Windows: asks the relay holding the bridge's pipe name to let go, with the lines takeOver sends on macOS. Three
// things differ. The lines go out with write, not end: a Windows pipe has no half-close, and libuv ends the read of a
// pipe whose writing side shut down on a short timer, which could settle this wait before the holder let go. A stop
// settles the attempt at once, without waiting for the connection to close. And the attempt resolves when the holder
// cuts the connection, before its hello too: a live holder greets every connection at once and cuts one only when it
// lets the bridge go, to this host or to another host taking it over at the same time, so the caller then binds again.
// Once the takeover line is written the holder may let go whatever happens here, and a stopped host still never binds.
// What this host finds itself ends the start with its error and never sends it back to the bind: a line that does not
// read, a holder of another revision or whose hello does not read (refused with the diagnostic, as on macOS), and the
// holder's refusal of this host's hello.
const takeOverPipe = (
  holder: Socket,
  name: string,
  local: IHandshakeEnd,
  stop: AbortSignal,
  onStep: (step: TakeoverStep) => void
): Promise<void> =>
  new Promise((resolve, reject) => {
    const state = { isGreeted: false, isSettled: false }

    const settle = (failure: Error | null): void => {
      if (state.isSettled) {
        return
      }

      state.isSettled = true
      stop.removeEventListener('abort', onStop)

      if (failure === null) {
        resolve()
      } else {
        reject(failure)
      }
    }

    const onStop = (): void => {
      settle(takeoverStopped(name, stop))
      holder.destroy()
    }

    const readLines = createLineReader((raw) => {
      if (state.isGreeted) {
        const diagnostic = BridgeIncompatibleSchema.safeParse(raw)
        if (diagnostic.success && diagnostic.data.leg === 'host-client') {
          settle(new Error(`Could not take ${name} over: ${incompatibilityMessage(diagnostic.data)}`))
          holder.destroy()
        }

        return
      }

      state.isGreeted = true

      const reading = readHello(raw, HostHelloSchema, local, 'host-client')
      if (reading.kind === 'incompatible') {
        settle(new Error(`Could not take ${name} over: ${incompatibilityMessage(reading.diagnostic)}`))
        holder.write(encodeLine(reading.diagnostic), () => holder.destroy())
        return
      }

      const hello: ClientHello = { type: 'hello', role: 'takeover', ...protocolOf(local) }
      holder.write(`${encodeLine(hello)}${encodeLine({ type: 'takeover' } satisfies Takeover)}`)
      onStep('requested')
    }, CLIENT_LINE_MAX_LENGTH)

    holder.setEncoding('utf8')

    holder.on('data', (chunk: string) => {
      try {
        readLines(chunk)
      } catch (error) {
        settle(new Error(`The relay holding ${name} sent a line that does not read`, { cause: error }))
        holder.destroy()
      }
    })

    // A failed read or write is the holder's cut, which the close that follows reports.
    holder.on('error', () => undefined)
    holder.once('close', () => settle(null))
    stop.addEventListener('abort', onStop, { once: true })

    if (stop.aborted) {
      onStop()
    }
  })

// Windows: takes the bridge's pipe name for this host. The bind is the one decision of who holds it: whoever binds
// serves, and a host that finds the name held asks the holder to let go and binds again once the holder cut the
// connection, or once the name went away before a connection was made. Each new bind follows such a change of the
// holder, never a timer. A stopped host never binds.
const takePipeName = async (
  server: Server,
  name: string,
  componentVersion: string,
  stop: AbortSignal,
  onStep: (step: TakeoverStep) => void
): Promise<void> => {
  const local: IHandshakeEnd = { role: 'takeover', componentVersion }

  for (;;) {
    if (stop.aborted) {
      throw takeoverStopped(name, stop)
    }

    onStep('binding')

    if (await bindPipeName(server, name)) {
      onStep('bound')
      return
    }

    onStep('in-use')
    // Node opens the pipe, or starts libuv's wait for a free instance, inside the call.
    const connecting = connectToHolder(name, stop)
    onStep('connecting')
    const holder = await connecting

    if (holder !== null) {
      await takeOverPipe(holder, name, local, stop, onStep)
    }
  }
}

// The browser starts one host per extension connection, and every client process connects to its socket. Each leg
// opens with both hellos (protocol handshake.ts): the extension's native leg, and each client's socket leg, which the
// relay greets at once whatever its extension leg says, followed by that leg's state. Once a client agreed and the
// extension leg is ready, the relay renumbers the clients' requests so each reply from the extension finds its way back
// to the client that asked, tells the extension when a request's caller has given up (the client cancelled it, or its
// connection closed), and passes what the extension sends unasked, events and status, to the one listener: the newest
// client to send listen. It tells the extension each time a listener attaches, so the extension sends its status and
// every waiting event. An incompatible extension leg carries no normal traffic, while the socket keeps listening to
// hand its diagnostic to every client that connects. The relay lives as long as the browser's pipe: when input ends,
// the socket closes and the process can exit. A download's reply comes in parts, each passed to the client that asked,
// and each part's ack goes back to the extension only from that client. Each client's lines wait in its own queue while
// its socket is full; a download's parts waiting there go when their request ends, and a refused connection gets its
// diagnostic and end through that queue.
export const startNativeHostRelay = async ({
  input,
  output,
  socketPath,
  componentVersion,
  takeoverDeadlineMs,
  onTakeoverStep = () => undefined,
}: IRelayOptions): Promise<Server> => {
  const local: IHandshakeEnd = { role: 'host', componentVersion }
  const hello: HostHello = { type: 'hello', role: 'host', ...protocolOf(local) }
  const pending = new Map<number, IPendingRequest>()
  const clients = new Set<IClientConnection>()
  // Held in an object, since the pipe's end handler changes it while the socket is being taken.
  const pipe = { isOpen: true }
  // Ends a takeover still under way when the browser's pipe ends or the takeover's deadline passes.
  const takeoverStop = new AbortController()
  let extensionLeg: ExtensionLegState = { state: 'awaiting-hello' }
  let listener: IClientConnection | null = null
  let nextId = 1

  // Chrome closes the pipe on a frame larger than HOST_MESSAGE_MAX_BYTES, which would cut off the listener and every
  // caller; such a frame is refused here instead, and false says nothing of it went out.
  const toExtension = (frame: HostFrame | HostHello | BridgeIncompatible): boolean => {
    const encoded = encodeFrame(frame)
    if (encoded.length - FRAME_HEADER_BYTES > HOST_MESSAGE_MAX_BYTES) {
      return false
    }

    output.write(encoded)

    return true
  }

  // Every line a client gets goes through its outbox, in order; partOf tags a download part with its request's id.
  const toClient = (
    client: IClientConnection,
    message: RelayMessage | RelayControl | HostHello,
    partOf: number | null = null
  ): void => {
    client.outbox.enqueue(encodeLine(message), partOf)
  }

  const extensionLegControl = (): RelayControl =>
    extensionLeg.state === 'incompatible'
      ? extensionLeg.diagnostic
      : { type: 'extension-leg', state: extensionLeg.state }

  const announceExtensionLeg = (): void => {
    for (const client of clients) {
      if (client.leg !== 'refused') {
        toClient(client, extensionLegControl())
      }
    }
  }

  // Tells the extension the caller of each pending request that matches has given up, and forgets the request and its
  // queued parts, so a reply or part that still comes reaches nobody. Nothing goes out once the browser's pipe has ended.
  const cancelPending = (isGivenUp: (request: IPendingRequest) => boolean): void => {
    for (const [id, request] of pending) {
      if (isGivenUp(request)) {
        pending.delete(id)
        request.client.outbox.drop(id)
        if (pipe.isOpen) {
          toExtension({ type: 'cancel', id })
        }
      }
    }
  }

  // The extension leg cannot be used: every client learns it, and the requests in flight and the listener are dropped
  // without a word to the extension, since no normal traffic crosses an incompatible leg.
  const extensionLegFailed = (diagnostic: BridgeIncompatible): void => {
    extensionLeg = { state: 'incompatible', diagnostic }

    for (const [id, { client }] of pending) {
      client.outbox.drop(id)
    }

    pending.clear()
    listener = null
    announceExtensionLeg()
  }

  // The client's leg carries nothing more: its requests are given up, it stops listening, and its outbox discards what
  // waits and sends the diagnostic, if any, then the end of its connection.
  const closeClient = (client: IClientConnection, diagnostic: BridgeIncompatible | null): void => {
    client.leg = 'refused'
    cancelPending((request) => request.client === client)

    if (listener === client) {
      listener = null
    }

    client.outbox.end(diagnostic === null ? null : encodeLine(diagnostic))
  }

  // A client that half-closed sends nothing more: it stops listening, its pending requests are given up and their
  // queued parts dropped, and it gets the lines it was already given before its end.
  const finishClient = (client: IClientConnection): void => {
    if (listener === client) {
      listener = null
    }

    cancelPending((request) => request.client === client)
    client.outbox.finish()
  }

  // Passes a part's ack on under the extension's id of the client's own pending request, so only the client that sent
  // the download can grant its next part; an ack of a request it does not hold is dropped.
  const ackPart = (client: IClientConnection, ack: Extract<ClientMessage, { type: 'part-ack' }>): void => {
    const [id] = [...pending].find(([, request]) => request.client === client && request.clientId === ack.id) ?? []
    if (id !== undefined) {
      toExtension({ ...ack, id })
    }
  }

  const relayClientMessage = (client: IClientConnection, raw: unknown): void => {
    const message = ClientMessageSchema.parse(raw)

    if (extensionLeg.state !== 'ready') {
      throw new Error(`A client sent ${message.type} while the extension leg is ${extensionLeg.state}`)
    }

    switch (message.type) {
      case 'request': {
        const id = nextId
        nextId += 1

        if (!toExtension({ ...message, id })) {
          toClient(client, {
            type: 'reply',
            id: message.id,
            error: `The request is larger than the ${HOST_MESSAGE_MAX_BYTES} bytes the extension takes from its host`,
          })
          return
        }

        pending.set(id, { client, clientId: message.id })
        return
      }
      case 'cancel':
        cancelPending((request) => request.client === client && request.clientId === message.id)
        return
      case 'listen':
        listener = client
        toExtension({ type: 'listener' })
        return
      case 'part-ack':
        ackPart(client, message)
        return
      case 'ack':
        // Only the listener was sent the event, so only its ack can mean the app committed it. An event's id is bounded
        // (event-id.ts), so an ack too large to pass on names no event.
        if (client === listener && !toExtension(message)) {
          throw new Error(`An ack is larger than the ${HOST_MESSAGE_MAX_BYTES} bytes the extension takes from its host`)
        }
    }
  }

  // A client's line in the state of its leg. A diagnostic from the client, which found this host's hello wrong, ends
  // its connection in any state. A second hello is a protocol failure, and closes the connection like any other.
  const receiveClientLine = (client: IClientConnection, raw: unknown): void => {
    if (client.leg === 'refused') {
      return
    }

    const diagnostic = BridgeIncompatibleSchema.safeParse(raw)
    if (diagnostic.success) {
      warn(`A client cannot use this host: ${incompatibilityMessage(diagnostic.data)}`)
      closeClient(client, null)
      return
    }

    switch (client.leg) {
      case 'awaiting-hello': {
        const reading = readHello(raw, ClientHelloSchema, local, 'host-client')
        if (reading.kind === 'incompatible') {
          closeClient(client, reading.diagnostic)
        } else {
          client.leg = reading.hello.role
        }

        return
      }
      case 'takeover':
        // A takeover never waits for the extension leg: the host that takes the socket over has its own. The
        // connection that asked is cut last, so once the host taking over sees it cut, this relay has closed every
        // other end of its socket: on Windows that host then binds the pipe name at once.
        TakeoverSchema.parse(raw)
        server.close()

        for (const { socket } of clients) {
          if (socket !== client.socket) {
            socket.destroy()
          }
        }

        client.socket.destroy()
        return
      case 'client':
        if (isHello(raw)) {
          throw new Error('A client said hello twice')
        }

        relayClientMessage(client, raw)
    }
  }

  // The extension's frame in the state of its leg. A diagnostic from the extension, which found this host's hello
  // wrong, makes the leg incompatible in any state; so does a second hello, with this host's own diagnostic.
  const receiveExtensionFrame = (raw: unknown): void => {
    if (extensionLeg.state === 'incompatible') {
      return
    }

    const diagnostic = BridgeIncompatibleSchema.safeParse(raw)
    if (diagnostic.success) {
      warn(`The extension cannot use this host: ${incompatibilityMessage(diagnostic.data)}`)
      extensionLegFailed(diagnostic.data)
      return
    }

    if (extensionLeg.state === 'awaiting-hello') {
      const reading = readHello(raw, ExtensionHelloSchema, local, 'extension-host')
      if (reading.kind === 'incompatible') {
        toExtension(reading.diagnostic)
        extensionLegFailed(reading.diagnostic)
        return
      }

      extensionLeg = { state: 'ready' }
      announceExtensionLeg()
      return
    }

    if (isHello(raw)) {
      const repeated = incompatibility('unexpected-frame', 'extension-host', local, raw)
      toExtension(repeated)
      extensionLegFailed(repeated)
      return
    }

    relayExtensionFrame(raw)
  }

  // A part goes to the client of its pending request, which it keeps; the reply ends the request and drops its parts
  // still queued, but is itself delivered.
  const relayExtensionFrame = (raw: unknown): void => {
    const frame = ExtensionFrameSchema.parse(raw)
    if (frame.type === 'reply-part') {
      const request = pending.get(frame.id)
      if (request !== undefined) {
        toClient(request.client, { ...frame, id: request.clientId }, frame.id)
      }

      return
    }

    if (frame.type !== 'reply') {
      // With no listener the extension still holds the events, and sends them again when one attaches.
      if (listener !== null) {
        toClient(listener, frame)
      }

      return
    }

    const request = pending.get(frame.id)
    if (request === undefined) {
      return
    }

    pending.delete(frame.id)
    request.client.outbox.drop(frame.id)
    toClient(request.client, { ...frame, id: request.clientId })
  }

  // Each client's listeners go in before its hello, then the state of the extension leg follows.
  // A client's end of input does not end the relay's side: its outbox does, once what it holds went out.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const connection: IClientConnection = { socket: client, outbox: new ClientOutbox(client), leg: 'awaiting-hello' }
    clients.add(connection)
    client.setEncoding('utf8')
    const readLines = createLineReader((raw) => receiveClientLine(connection, raw), CLIENT_LINE_MAX_LENGTH)

    // A client that breaks the protocol loses its connection; the browser's host and the other clients carry on.
    client.on('data', (chunk: string) => {
      try {
        readLines(chunk)
      } catch (error) {
        warn(`Closed a client connection that sent a malformed message: ${errorMessage(error)}`)
        client.destroy()
      }
    })

    client.on('error', (error) => warn(`A client connection failed: ${error.message}`))
    client.on('end', () => finishClient(connection))

    // A client whose connection closed can take no reply, so its pending requests are given up and nothing more is
    // written to it.
    client.on('close', () => {
      clients.delete(connection)
      connection.outbox.closed()

      if (listener === connection) {
        listener = null
      }

      cancelPending((request) => request.client === connection)
    })

    toClient(connection, hello)
    toClient(connection, extensionLegControl())
  })

  // The extension's listeners go in before the host's hello, which goes out before the socket is taken, since a
  // takeover may wait on the relay holding it.
  input.on('data', createFrameReader(receiveExtensionFrame))

  input.on('end', () => {
    pipe.isOpen = false
    takeoverStop.abort(new Error("the browser's native pipe ended"))
    server.close()

    for (const { socket } of clients) {
      socket.destroy()
    }
  })

  toExtension(hello)

  // The newest browser to start its host takes the bridge over. On macOS only this user may open the folder or the
  // socket; on Windows the pipe is in no folder, and the bind of its name decides who holds it. One deadline and the
  // pipe's end stop the whole takeover: on macOS the wait for the bridge lock, on both the connect to the holder and the
  // exchange with it.
  if (process.platform !== 'win32') {
    ensurePrivateDir(dirname(socketPath))
  }

  const deadline =
    takeoverDeadlineMs === null
      ? undefined
      : setTimeout(() => {
          takeoverStop.abort(new Error(`the takeover did not finish within ${takeoverDeadlineMs} ms`))
        }, takeoverDeadlineMs)

  try {
    await (process.platform === 'win32'
      ? takePipeName(server, socketPath, componentVersion, takeoverStop.signal, onTakeoverStep)
      : takeSocketPath(server, socketPath, componentVersion, takeoverStop.signal, pipe))
  } finally {
    clearTimeout(deadline)
  }

  return server
}
