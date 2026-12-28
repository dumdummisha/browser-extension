import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer, type Server, type ServerOpts, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, type Writable } from 'node:stream'
import type { TestContext } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { createFrameReader, createLineReader, encodeFrame, encodeLine } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { darwinHost } from './darwin.js'
import { hostPlatform } from './platform.js'
import { startNativeHostRelay } from './relay.js'
import { win32Host } from './win32.js'

// Spec helpers: a native host relay whose browser pipe the test holds, the queue what it sends arrives in, clients of
// that relay, a server of the test's own on a socket path, the hellos, and a folder and an address of the test's own.

// The host's package version in these tests, unlike the clients' and the extension's: equal revisions talk whatever
// versions say.
export const HOST_VERSION = '9.8.7'
// The takeover deadline of a relay in these tests, well inside the test runner's timeout: a takeover between two
// relays here settles within milliseconds.
export const TAKEOVER_DEADLINE_MS = 5000
// A deadline far shorter than the tests' own, for the takeovers that are meant to run into it.
export const SHORT_TAKEOVER_DEADLINE_MS = 100

// What node:test's skip option takes for a spec of one system's side of the host: the reason on the other system, and
// false on its own. The seam says which side this process runs on (platform.ts is the one reader of process.platform).
export const MACOS_ONLY = hostPlatform() !== darwinHost && 'this spec tests the macOS side of the host (darwin.ts)'
export const WINDOWS_ONLY = hostPlatform() !== win32Host && 'this spec tests the Windows side of the host (win32.ts)'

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

// A relay as a spec talks to it from both sides, whichever process the relay runs in.
export interface IRelayEnds {
  readonly socketPath: string
  // The extension's end of the native messaging pipe: frames written here reach the relay, and what the relay sends
  // the extension arrives in the inbox.
  readonly input: Writable
  readonly extension: IQueue<unknown>
}

// A relay that runs in the spec's own process.
export interface IRelay extends IRelayEnds {
  readonly server: Server
  readonly input: PassThrough
}

// A stand-in for the relay holding an address, which the spec controls.
export interface IStandInHolder {
  readonly server: Server
  // One entry per connection it accepted, and every line it was sent.
  readonly accepted: IQueue<unknown>
  readonly received: IQueue<unknown>
  // One entry each time a peer ended its side of a connection, and for nothing else: a connection that closed with
  // no end of its peer's side leaves none. A spec of a socket, whose two sides end apart, waits here.
  readonly ends: IQueue<unknown>
  // One entry per connection once it is over for the holder: at its peer's end, or at its close when no end came
  // first. A pipe's connection has no end of one side alone, and its peer's leaving reaches the holder as either, so
  // a spec of a pipe waits here.
  readonly cuts: IQueue<unknown>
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

// A test, as far as its end goes: it takes a hook to run once it has ended, and lines to show with its result. The
// context node:test gives a test is one.
interface IEndingTest {
  readonly after: (hook: () => Promise<void>) => void
  readonly diagnostic: (message: string) => void
}

// What ends the things each test started, in the order the test registered them.
const cleanups = new WeakMap<IEndingTest, (() => unknown)[]>()

// Registers a step that ends something a test started, to run once the test has ended. Every step of a test runs, in
// the order they were registered and whatever another step did, and the test then fails with everything that failed.
// node:test would not do that with a hook per step: it stops at the first hook that throws, so one failed cleanup
// would leave in place what the later ones end, such as a process, a pipe or a registry key. So a test has one hook,
// which runs the steps itself.
//
// What each step threw is also written out as a diagnostic of the test, before the hook throws. node:test drops what
// a hook throws when the test's own body has already failed, and the diagnostics are then all that says what the
// test may have left. A step that ends a folder or a registry key names it in what it throws.
export const atEnd = (context: IEndingTest, step: () => unknown): void => {
  const registered = cleanups.get(context)
  if (registered !== undefined) {
    registered.push(step)

    return
  }

  const steps = [step]
  cleanups.set(context, steps)

  context.after(async () => {
    const failures: unknown[] = []

    for (const next of steps) {
      try {
        await next()
      } catch (error) {
        failures.push(error)
      }
    }

    if (failures.length > 0) {
      for (const failure of failures) {
        const reason = failure instanceof Error ? failure.message : String(failure)
        context.diagnostic(`A cleanup of the test threw: ${reason}`)
      }

      throw new AggregateError(failures, 'Not every cleanup of the test succeeded')
    }
  })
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

  atEnd(context, async () => {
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

  atEnd(context, async () => {
    const closed = new Promise((resolve) => server.close(resolve))

    for (const socket of open) {
      socket.destroy()
    }

    await closed
  })

  return server
}

// A stand-in holder listening at address: it greets each connection with greeting, or stays silent when greeting is
// null, keeps every line it is sent, and keeps its side of each connection open whatever the peer does.
export const holdAddress = async (
  context: TestContext,
  address: string,
  greeting: unknown
): Promise<IStandInHolder> => {
  const accepted = createQueue<unknown>()
  const received = createQueue<unknown>()
  const ends = createQueue<unknown>()
  const cuts = createQueue<unknown>()

  const server = await listenOn(context, address, { allowHalfOpen: true }, (socket) => {
    accepted.put('accepted')
    socket.setEncoding('utf8')
    socket.on('data', createLineReader(received.put))
    socket.on('error', () => undefined)

    socket.on('end', () => {
      ends.put('ended')
      cuts.put('cut')
    })

    socket.on('close', () => {
      if (!socket.readableEnded) {
        cuts.put('cut')
      }
    })

    if (greeting !== null) {
      socket.write(encodeLine(greeting))
    }
  })

  return { server, accepted, received, ends, cuts }
}

// Lets what one end already wrote reach the other, so a queue that stays empty means nothing more went out.
export const drained = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// A folder of the test's own in the system's temporary folder, removed with what it holds once the test ends.
export const temporaryDirectory = async (context: TestContext, prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  atEnd(context, () => rm(dir, { recursive: true, force: true }))

  return dir
}

// An address of the test's own for a relay or a server to listen at: on macOS a socket path in a folder of the test's
// own, on Windows a pipe name no other test has and no user's bridge can have (platform.ts socketPathIn).
export const temporaryAddress = async (context: TestContext): Promise<string> =>
  hostPlatform() === win32Host
    ? `\\\\.\\pipe\\misha-browser-test-${randomUUID()}`
    : join(await temporaryDirectory(context, 'misha-bridge-'), 'bridge.sock')

// The environment of a child process a spec starts on process.execPath to run a script. A spec that itself runs on
// Electron as Node has to say so for the child too, which would otherwise start as an Electron app.
export const scriptEnvironment = (variables: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  ...(process.versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
  ...variables,
})

// How a process a spec started ended: its exit code, or null when a signal ended it. A process that could not be
// started emits an error and never an exit, so the promise then rejects with that error, where a wait for the exit
// alone would stay pending for good.
export const exitOf = (child: ChildProcess): Promise<number | null> => {
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('exit', resolve)
    child.once('error', reject)
  })

  // The error is for whoever waits. Until someone does, it must not count as a rejection nothing handled.
  exited.catch(() => undefined)

  return exited
}

export const send = ({ socket }: IClient, message: unknown): void => {
  socket.write(encodeLine(message))
}

export const fromExtension = ({ input }: IRelayEnds, frame: unknown): void => {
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
export const openClient = async ({ socketPath }: IRelayEnds): Promise<IClient> => {
  const socket = createConnection(socketPath)
  const inbox = createQueue<unknown>()
  socket.setEncoding('utf8')
  socket.on('data', createLineReader(inbox.put))
  assert.deepEqual(await inbox.next(), HOST_HELLO)

  return { socket, inbox }
}

// A client whose hello agreed, once the relay reports a ready extension leg: the leg may still have been awaiting the
// extension's hello, already on its way, when the client connected.
export const connectClient = async (relay: IRelayEnds): Promise<IClient> => {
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
export const roundTrip = async (relay: IRelayEnds, client: IClient): Promise<void> => {
  send(client, { type: 'request', id: 99, method: 'slackCall', params: {}, deadline: DEADLINE })
  const request = await relay.extension.next()
  assert.ok(typeof request === 'object' && request !== null && 'id' in request && typeof request.id === 'number')
  fromExtension(relay, { type: 'reply', id: request.id, result: { ok: true } })
  assert.deepEqual(await client.inbox.next(), { type: 'reply', id: 99, result: { ok: true } })
}

// Sends the client's request and answers the id the relay gave it on its way to the extension.
export const requestFrom = async (relay: IRelayEnds, client: IClient, id: number): Promise<number> => {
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
