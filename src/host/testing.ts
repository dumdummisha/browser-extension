import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer, type Server, type ServerOpts, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { TestContext } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { createFrameReader, createLineReader, encodeFrame, encodeLine } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { startNativeHostRelay } from './relay.js'

// Spec helpers: a native host relay whose browser pipe the test holds, the queue what it sends arrives in, clients of
// that relay, a server of the test's own on a socket path, the hellos, and a folder and an address of the test's own.

// The host's package version in these tests, unlike the clients' and the extension's: equal revisions talk whatever
// versions say.
export const HOST_VERSION = '9.8.7'
// The takeover deadline of a relay in these tests, well inside the test runner's timeout: a takeover between two
// relays here settles within milliseconds.
export const TAKEOVER_DEADLINE_MS = 5000

// What node:test's skip option takes for a spec that needs the native host, or a server on a socket path like the
// host's: on Windows the reason, and false everywhere else. The host does not run on Windows yet: Node cannot listen
// on a socket path there, the bridge folder cannot be made owner-only without a POSIX user, the installer is for macOS
// and the launcher is a shell script.
export const NO_HOST_ON_WINDOWS = process.platform === 'win32' && 'the native host does not run on Windows yet'

export const EXTENSION_HELLO = {
  type: 'hello',
  role: 'extension',
  protocolRevision: PROTOCOL_REVISION,
  componentVersion: '1.2.3',
}

export const HOST_HELLO = {
  type: 'hello',
  role: 'host',
  protocolRevision: PROTOCOL_REVISION,
  componentVersion: HOST_VERSION,
}

export const CLIENT_HELLO = {
  type: 'hello',
  role: 'client',
  protocolRevision: PROTOCOL_REVISION,
  componentVersion: '1.2.4',
}
// A caller's deadline that has not passed (2100-01-01).
export const DEADLINE = 4_102_444_800_000

export interface IQueue<TItem> {
  readonly put: (item: TItem) => void
  readonly next: () => Promise<TItem>
  // How many items came that nobody took yet.
  readonly size: () => number
}

// The relay with the extension's end of its pipe in the test's hands: frames written to input reach the relay, and
// what the relay sends the extension arrives in frames.
export interface ITestRelay {
  readonly server: Server
  readonly input: PassThrough
  readonly frames: IQueue<unknown>
}

// A relay the spec talks to from both sides.
export interface IRelay {
  readonly server: Server
  readonly socketPath: string
  // The extension's end of the native messaging pipe: frames written here reach the relay, and what the relay sends
  // the extension arrives in the inbox.
  readonly input: PassThrough
  readonly extension: IQueue<unknown>
}

// A connection to a relay's socket, with the lines the relay sent it.
export interface IClient {
  readonly socket: Socket
  readonly inbox: IQueue<unknown>
}

// Items in the order they came, taken one at a time. Each waits in a box, since an item may itself be undefined.
export const createQueue = <TItem>(): IQueue<TItem> => {
  const boxes: { readonly item: TItem }[] = []
  const waiters: ((item: TItem) => void)[] = []

  return {
    put: (item) => {
      const waiter = waiters.shift()
      if (waiter === undefined) {
        boxes.push({ item })
      } else {
        waiter(item)
      }
    },
    next: () => {
      const box = boxes.shift()

      return box === undefined ? new Promise((resolve) => waiters.push(resolve)) : Promise.resolve(box.item)
    },
    size: () => boxes.length,
  }
}

// A relay listening on socketPath whose extension has not said hello yet; the host's hello to the extension is the
// first of its frames, naming componentVersion. A relay still listening when the test ends sees its browser's pipe
// end, and closes.
export const startTestRelay = async (
  context: TestContext,
  socketPath: string,
  componentVersion = HOST_VERSION
): Promise<ITestRelay> => {
  const input = new PassThrough()
  const output = new PassThrough()
  const frames = createQueue<unknown>()
  output.on('data', createFrameReader(frames.put))

  const server = await startNativeHostRelay({
    input,
    output,
    socketPath,
    componentVersion,
    takeoverDeadlineMs: TAKEOVER_DEADLINE_MS,
  })

  context.after(async () => {
    if (server.listening) {
      const closed = once(server, 'close')
      input.end()
      await closed
    }
  })

  return { server, input, frames }
}

// Listens on socketPath and hands each connection to onConnection, or rejects with the error of a bind that failed.
// When the test ends, the server closes and every connection still open is destroyed.
export const listenOn = async (
  context: TestContext,
  socketPath: string,
  options: ServerOpts,
  onConnection: (socket: Socket) => void
): Promise<Server> => {
  const open = new Set<Socket>()

  const server = createServer(options, (socket) => {
    open.add(socket)
    socket.on('close', () => open.delete(socket))
    onConnection(socket)
  })

  // once takes both of its listeners off when either event comes, so an error of the listening server is not swallowed.
  const bound = once(server, 'listening')
  server.listen(socketPath)
  await bound

  context.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve))

    for (const socket of open) {
      socket.destroy()
    }

    await closed
  })

  return server
}

// Lets what one end already wrote reach the other, so a queue that stays empty means nothing more went out.
export const drained = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// A folder of the test's own in the system's temporary folder, removed with what it holds once the test ends.
export const temporaryDirectory = async (context: TestContext, prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  context.after(() => rm(dir, { recursive: true, force: true }))

  return dir
}

// An address of the test's own for a relay or a server to listen at: a socket path in a folder of the test's own.
export const temporaryAddress = async (context: TestContext): Promise<string> =>
  join(await temporaryDirectory(context, 'misha-bridge-'), 'bridge.sock')

export const send = ({ socket }: IClient, message: unknown): void => {
  socket.write(encodeLine(message))
}

export const fromExtension = ({ input }: IRelay, frame: unknown): void => {
  input.write(encodeFrame(frame))
}

// A relay whose extension has not said hello yet, with the host's hello it sent the extension taken.
export const openRelayAt = async (context: TestContext, socketPath: string): Promise<IRelay> => {
  const { server, input, frames: extension } = await startTestRelay(context, socketPath)
  assert.deepEqual(await extension.next(), HOST_HELLO)

  return { server, socketPath, input, extension }
}

export const openRelay = async (context: TestContext): Promise<IRelay> =>
  openRelayAt(context, await temporaryAddress(context))

// A relay whose extension said hello, so its extension leg is ready.
export const startRelayAt = async (context: TestContext, socketPath: string): Promise<IRelay> => {
  const relay = await openRelayAt(context, socketPath)
  fromExtension(relay, EXTENSION_HELLO)

  return relay
}

export const startRelay = async (context: TestContext): Promise<IRelay> =>
  startRelayAt(context, await temporaryAddress(context))

// A relay that starts at socketPath with the browser pipe input, which the spec ends itself, and resolves or rejects
// as the start does.
export const takeOverWith = (
  socketPath: string,
  input: PassThrough,
  takeoverDeadlineMs: number | null
): Promise<Server> =>
  startNativeHostRelay({
    input,
    output: new PassThrough(),
    socketPath,
    componentVersion: HOST_VERSION,
    takeoverDeadlineMs,
  })

export const startRelayIn = (socketPath: string): Promise<Server> =>
  takeOverWith(socketPath, new PassThrough(), TAKEOVER_DEADLINE_MS)

// A connection that has not said hello, with the relay's hello taken.
export const openClient = async ({ socketPath }: IRelay): Promise<IClient> => {
  const socket = createConnection(socketPath)
  const inbox = createQueue<unknown>()
  socket.setEncoding('utf8')
  socket.on('data', createLineReader(inbox.put))
  assert.deepEqual(await inbox.next(), HOST_HELLO)

  return { socket, inbox }
}

// A client whose hello agreed, once the relay reports a ready extension leg: the leg may still have been awaiting the
// extension's hello, already on its way, when the client connected.
export const connectClient = async (relay: IRelay): Promise<IClient> => {
  const client = await openClient(relay)
  send(client, CLIENT_HELLO)

  const leg = await client.inbox.next()
  if (isDeepStrictEqual(leg, { type: 'extension-leg', state: 'awaiting-hello' })) {
    assert.deepEqual(await client.inbox.next(), { type: 'extension-leg', state: 'ready' })
  } else {
    assert.deepEqual(leg, { type: 'extension-leg', state: 'ready' })
  }

  return client
}

// Resolves once the relay closed the client's connection; a write cut off by it is no failure of the test.
export const closeOf = ({ socket }: IClient): Promise<unknown> => {
  socket.on('error', () => undefined)

  return new Promise((resolve) => socket.once('close', resolve))
}

// A request that went through and its reply came back proves the relay handled everything the client sent before it,
// and that nothing else reached the client in between.
export const roundTrip = async (relay: IRelay, client: IClient): Promise<void> => {
  send(client, { type: 'request', id: 99, method: 'slackCall', params: {}, deadline: DEADLINE })
  const request = await relay.extension.next()
  assert.ok(typeof request === 'object' && request !== null && 'id' in request && typeof request.id === 'number')
  fromExtension(relay, { type: 'reply', id: request.id, result: { ok: true } })
  assert.deepEqual(await client.inbox.next(), { type: 'reply', id: 99, result: { ok: true } })
}

// Sends the client's request and answers the id the relay gave it on its way to the extension.
export const requestFrom = async (relay: IRelay, client: IClient, id: number): Promise<number> => {
  send(client, { type: 'request', id, method: 'slackDownload', params: {}, deadline: DEADLINE })
  const request = await relay.extension.next()
  assert.ok(typeof request === 'object' && request !== null && 'id' in request && typeof request.id === 'number')

  return request.id
}

// A client that stops reading its socket, so the relay's writes to it fill it.
export const stopReading = ({ socket }: IClient): void => {
  socket.pause()
}

// The relay's own end of each connection a client makes from now on, in the order they come. Its listeners run after
// the relay's, so an event seen here was handled by the relay first.
export const serverEnds = (relay: IRelay): IQueue<Socket> => {
  const sockets = createQueue<Socket>()
  relay.server.on('connection', sockets.put)

  return sockets
}
