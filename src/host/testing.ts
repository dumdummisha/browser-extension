import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server, type ServerOpts, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { TestContext } from 'node:test'
import { createFrameReader } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { startNativeHostRelay } from './relay.js'

// Spec helpers: a native host relay whose browser pipe the test holds, the queue what it sends arrives in, a server
// of the test's own on a socket path, the extension's hello, and a folder of the test's own.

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
