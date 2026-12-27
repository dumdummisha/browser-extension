import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server, type ServerOpts, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { TestContext } from 'node:test'
import { createFrameReader } from '../protocol/framing.js'
import { NATIVE_HOST_NAME, PROTOCOL_REVISION } from '../protocol/messages.js'
import { startNativeHostRelay } from './relay.js'

// Spec helpers: a native host relay whose browser pipe the test holds, the queue what it sends arrives in, a server
// of the test's own on a socket path or pipe name, the extension's hello, a folder of the test's own, and on Windows a
// registry key of the test's own and a browser that starts a launcher as Chrome does.

// The host's package version in these tests, unlike the clients' and the extension's: equal revisions talk whatever
// versions say.
export const HOST_VERSION = '9.8.7'
// The takeover deadline of a relay in these tests, well inside the test runner's timeout: a takeover between two
// relays here settles within milliseconds.
export const TAKEOVER_DEADLINE_MS = 5000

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

// Listens on socketPath and hands each connection to onConnection. When the test ends, the server closes and every
// connection still open is destroyed.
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

  await new Promise<void>((resolve) => server.listen(socketPath, resolve))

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

// A pipe name no other test uses: where a relay of the test's own listens on Windows (paths.ts socketPathIn).
export const testPipeName = (): string => `\\\\.\\pipe\\misha-browser-test-${randomUUID()}`

// A folder of the test's own in the system's temporary folder, removed with what it holds once the test ends.
export const temporaryDirectory = async (context: TestContext, prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  context.after(() => rm(dir, { recursive: true, force: true }))

  return dir
}

// Windows: a registry key of the test's own, below a root of its own under HKCU\Software, which is deleted with
// everything below it once the test ends. Nothing here touches a key a browser reads.
export const testRegistryKey = (context: TestContext): string => {
  const root = `HKCU\\Software\\misha-browser-test-${randomUUID()}`
  const systemRoot = process.env.SystemRoot ?? ''

  context.after(() => {
    // The root exists only once a test wrote below it; reg.exe answers a missing key as a failure.
    const listing = execFileSync(join(systemRoot, 'System32', 'reg.exe'), ['query', 'HKCU\\Software'], {
      encoding: 'latin1',
      windowsHide: true,
    })

    if (listing.toLowerCase().includes(`hkey_current_user${root.slice('HKCU'.length)}`.toLowerCase())) {
      execFileSync(join(systemRoot, 'System32', 'reg.exe'), ['delete', root, '/f'], { windowsHide: true })
    }
  })

  return `${root}\\${NATIVE_HOST_NAME}`
}

// How long libuv waits in one WaitNamedPipeW call for a free instance of a pipe whose instances are all taken (uv's
// src/win/pipe.c): the longest wait inside the runtime that can keep a process alive after it should have ended.
export const BUSY_WAIT_MS = 30_000

// Resolves with the promise's value, or rejects naming what did not happen once ms passed.
export const within = async <TValue>(promise: Promise<TValue>, ms: number, what: string): Promise<TValue> => {
  const timer: { handle?: NodeJS.Timeout } = {}

  const expired = new Promise<never>((_, reject) => {
    timer.handle = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms)
  })

  try {
    return await Promise.race([promise, expired])
  } finally {
    clearTimeout(timer.handle)
  }
}

// What the host wrote to the browser and the end of the processes the browser started, as the browser sees them.
export interface IBrowserRoute {
  // The browser's end of the host's stdin: frames to the host go here.
  readonly toHost: Socket
  // The browser's end of the host's stdout.
  readonly fromHost: Socket
  // Every byte the host wrote to the browser so far, in order.
  readonly written: () => Buffer
  readonly frames: IQueue<unknown>
  // cmd.exe, the process the browser starts and tracks.
  readonly wrapper: ChildProcess
  // Resolves with what reached stderr once cmd.exe and every process that inherited its handles exited: they all hold
  // its stderr, which ends when the last of them is gone.
  readonly released: Promise<string>
}

const acceptOne = (server: Server): Promise<Socket> =>
  new Promise((resolve) => {
    server.once('connection', resolve)
  })

// Starts launcherPath as Chrome starts a native host on Windows by default: cmd.exe /d /s /c with the quoted launcher
// and the arguments, its stdin and stdout redirected from and to two named pipes the browser listens on, and the
// launcher's folder as the working folder. cmdFlags go before /s, as a setting of the user's own would apply. When
// the test ends, the browser closes both pipes and ends cmd.exe if it still runs, as Chrome does on a disconnect.
export const startThroughBrowser = async (
  context: TestContext,
  launcherPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cmdFlags: readonly string[] = []
): Promise<IBrowserRoute> => {
  const comspec = process.env.ComSpec
  if (comspec === undefined || comspec === '') {
    throw new Error('ComSpec is not set, so cmd.exe cannot be started as the browser starts it')
  }

  const suffix = randomUUID().replaceAll('-', '')
  const inName = `\\\\.\\pipe\\chrome.nativeMessaging.in.${suffix}`
  const outName = `\\\\.\\pipe\\chrome.nativeMessaging.out.${suffix}`
  const [inServer, outServer] = [createServer(), createServer()]
  await new Promise<void>((resolve) => inServer.listen(inName, resolve))
  await new Promise<void>((resolve) => outServer.listen(outName, resolve))
  const accepted = Promise.all([acceptOne(inServer), acceptOne(outServer)])

  const wrapper = spawn(
    comspec,
    ['/d', ...cmdFlags, '/s', '/c', `""${launcherPath}" ${args.join(' ')}" < ${inName} > ${outName}`],
    {
      cwd: dirname(launcherPath),
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    }
  )

  const { stderr } = wrapper
  const said: string[] = []
  stderr.setEncoding('utf8')
  stderr.on('data', (text: string) => said.push(text))
  const released = once(stderr, 'close').then(() => said.join(''))
  const pipes: Socket[] = []

  context.after(async () => {
    for (const pipe of pipes) {
      pipe.destroy()
    }

    inServer.close()
    outServer.close()

    if (wrapper.exitCode === null && wrapper.signalCode === null) {
      wrapper.kill()
    }

    await within(released, BUSY_WAIT_MS, 'The end of the processes the browser started')
  })

  const exitedFirst = once(wrapper, 'exit').then(([code]: unknown[]) =>
    Promise.reject(new Error(`cmd.exe exited (${String(code)}) before it opened the browser's pipes`))
  )

  const [toHost, fromHost] = await Promise.race([accepted, exitedFirst])
  pipes.push(toHost, fromHost)
  inServer.close()
  outServer.close()

  const chunks: Buffer[] = []
  const frames = createQueue<unknown>()
  const readFrames = createFrameReader(frames.put)

  fromHost.on('data', (chunk: Buffer) => {
    chunks.push(chunk)
    readFrames(chunk)
  })

  toHost.on('error', () => undefined)
  fromHost.on('error', () => undefined)

  return { toHost, fromHost, written: () => Buffer.concat(chunks), frames, wrapper, released }
}
