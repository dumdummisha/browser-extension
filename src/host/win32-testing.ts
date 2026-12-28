import assert from 'node:assert/strict'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, rmdir, symlink } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import { encodeFrame, FRAME_HEADER_BYTES, HOST_MESSAGE_MAX_BYTES } from '../protocol/framing.js'
import { atEnd, createQueue, exitOf } from './testing.js'
import { systemProgram } from './win32-registration.js'

// Spec helpers of the Windows side: a stand-in for the way a Chromium browser starts a native messaging host, a
// folder its launches run in, and a registry key of a test's own.
//
// Chromium starts a host whose manifest names a batch file through the command processor, with the origin and the
// parent window as arguments and the host's standard streams redirected to two pipes it made:
//
//   %ComSpec% /d /s /c ""<launcher>" chrome-extension://<id>/ --parent-window=<n>" < <in pipe> > <out pipe>
//
// hidden, with the launcher's folder as the current directory. The stand-in runs that command line as it is. It
// differs from the browser in three ways only a browser closes: its pipes are duplex and take many instances where
// Chromium's are one-way with one, Node hides the child with CREATE_NO_WINDOW as well as SW_HIDE where Chromium uses
// SW_HIDE alone, and it never starts a program directly, which Chromium does only for an .exe under a policy or flag.

// How the command processor is set up when it runs the launcher. Chromium passes no switch for delayed expansion or
// command extensions, so on a user's machine both are whatever the registry says; the switches stand for those
// settings, which no spec may write.
export type LaunchMode =
  | 'as Chromium launches'
  | 'with delayed expansion on'
  | 'with delayed expansion off'
  | 'with command extensions off'

const MODE_SWITCHES: Readonly<Record<LaunchMode, readonly string[]>> = {
  'as Chromium launches': [],
  'with delayed expansion on': ['/v:on'],
  'with delayed expansion off': ['/v:off'],
  'with command extensions off': ['/e:off'],
}

export const LAUNCH_MODES: readonly LaunchMode[] = [
  'as Chromium launches',
  'with delayed expansion on',
  'with delayed expansion off',
  'with command extensions off',
]

// The origin Chromium names as the launcher's first argument: an extension's id is 32 letters from a to p.
export const LAUNCH_ORIGIN = `chrome-extension://${'abcdefghijklmnop'.repeat(2)}/`
const LAUNCH_ARGUMENTS = `${LAUNCH_ORIGIN} --parent-window=0`

// What the launched command wrote to its standard output.
export interface ILaunchOutput {
  // Every byte so far, in order.
  readonly bytes: () => Buffer
  // The next native messaging frame. It fails when the output holds something that is no frame, or ends first.
  readonly frame: () => Promise<unknown>
  // Resolves once the output closed: nothing more can come.
  readonly ended: Promise<void>
}

export interface IBrowserLaunch {
  readonly process: ChildProcess
  // The command processor's exit code, once it ended.
  readonly exited: Promise<number | null>
  // The launched command's standard input: what is written here reaches the host.
  readonly input: Socket
  readonly output: ILaunchOutput
  // What the command processor and what it started wrote to standard error so far.
  readonly complaints: () => string
  // Drops both pipes at once, without ending either: what the launched command sees when the browser goes away.
  readonly disconnect: () => void
}

export interface ILaunchArea {
  // A folder of the test's own, which holds what its launches need.
  readonly dir: string
  // Makes name in the folder another path to the folder target (a junction), and gives that path.
  readonly link: (name: string, target: string) => Promise<string>
  // Starts launcher as a browser would, with variables laid over the spec's own environment.
  readonly launch: (launcher: string, mode: LaunchMode, variables?: NodeJS.ProcessEnv) => Promise<IBrowserLaunch>
}

// What a launch holds until its test ends: its pipes, with their servers and the connections made to them, and the
// command processor once it was started. Each is kept here from the moment it exists, so the end of the test finds it
// whatever the launch did next.
interface IOwnedLaunch {
  readonly servers: Server[]
  readonly sockets: Set<Socket>
  command?: { readonly process: ChildProcess; readonly exited: Promise<number | null> }
}

// Reads the launched command's standard output as bytes and as frames.
const readOutput = (socket: Socket): ILaunchOutput => {
  const output: { buffer: Buffer; isEnded: boolean; wake: () => void } = {
    buffer: Buffer.alloc(0),
    isEnded: false,
    wake: () => undefined,
  }

  let consumed = 0

  const ended = new Promise<void>((resolve) => {
    socket.once('close', () => {
      output.isEnded = true
      output.wake()
      resolve()
    })
  })

  socket.on('data', (chunk: Buffer) => {
    output.buffer = Buffer.concat([output.buffer, chunk])
    output.wake()
  })

  const frame = async (): Promise<unknown> => {
    for (;;) {
      const unread = output.buffer.subarray(consumed)
      const length = unread.length >= FRAME_HEADER_BYTES ? unread.readUInt32LE(0) : 0
      assert.ok(
        length <= HOST_MESSAGE_MAX_BYTES,
        `Standard output holds what is no frame: ${JSON.stringify(unread.toString('latin1'))}`
      )

      if (unread.length >= FRAME_HEADER_BYTES && unread.length >= FRAME_HEADER_BYTES + length) {
        consumed += FRAME_HEADER_BYTES + length
        const message: unknown = JSON.parse(unread.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length).toString())

        return message
      }

      assert.ok(
        !output.isEnded,
        `Standard output ended before a whole frame: ${JSON.stringify(unread.toString('latin1'))}`
      )

      await new Promise<void>((resolve) => {
        output.wake = resolve
      })
    }
  }

  return { bytes: () => output.buffer, frame, ended }
}

// Listens at a pipe of the launch's own: its name, and the one connection the command processor makes to it.
const pipeFor = async (owned: IOwnedLaunch): Promise<{ readonly name: string; readonly end: Promise<Socket> }> => {
  const name = `\\\\.\\pipe\\misha-browser-test-launch-${randomUUID()}`
  const ends = createQueue<Socket>()

  const server = createServer((socket) => {
    owned.sockets.add(socket)
    socket.on('error', () => undefined)
    socket.on('close', () => owned.sockets.delete(socket))
    ends.put(socket)
  })

  owned.servers.push(server)
  const bound = once(server, 'listening')
  server.listen(name)
  await bound

  return { name, end: ends.next() }
}

const launch = async (
  launches: IOwnedLaunch[],
  launcher: string,
  mode: LaunchMode,
  variables: NodeJS.ProcessEnv
): Promise<IBrowserLaunch> => {
  const comspec = process.env.ComSpec
  assert.ok(comspec !== undefined, 'The environment names no ComSpec')
  const owned: IOwnedLaunch = { servers: [], sockets: new Set() }
  launches.push(owned)
  const [input, output] = [await pipeFor(owned), await pipeFor(owned)]
  // Whatever runs the specs, the launched command gets no ELECTRON_RUN_AS_NODE: a host that runs as Node by
  // inheritance would show nothing of the launcher's own assignment.
  const { ELECTRON_RUN_AS_NODE: _unset, ...inherited } = process.env

  const child = spawn(
    comspec,
    [
      '/d',
      '/s',
      ...MODE_SWITCHES[mode],
      '/c',
      `""${launcher}" ${LAUNCH_ARGUMENTS}"`,
      '<',
      input.name,
      '>',
      output.name,
    ],
    {
      cwd: dirname(launcher),
      env: { ...inherited, ...variables },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    }
  )

  const exited = exitOf(child)
  owned.command = { process: child, exited }
  const complaints = { text: '' }
  child.stderr.setEncoding('utf8')

  child.stderr.on('data', (chunk: string) => {
    complaints.text = `${complaints.text}${chunk}`
  })

  // The command processor opens both pipes before it runs the launcher. One that ended first could not, and one that
  // could not be started never will: exited rejects with the error of that start.
  const failed = exited.then((code) => {
    throw new Error(`The command processor ended with ${code} before it opened its pipes: ${complaints.text}`)
  })

  const [inputEnd, outputEnd] = await Promise.race([Promise.all([input.end, output.end]), failed])

  return {
    process: child,
    exited,
    input: inputEnd,
    output: readOutput(outputEnd),
    complaints: () => complaints.text,
    disconnect: () => {
      inputEnd.destroy()
      outputEnd.destroy()
    },
  }
}

// Whether the process pid still runs. Only the system's answer that there is no such process says it is gone. A probe
// that fails any other way, as one of a process this one may not query does, says nothing about the process, and its
// error goes to the caller.
export const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)

    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false
    }

    throw error
  }
}

// Kills a command processor with everything it started, unless it was never started or its end was already reported:
// taskkill's exit status, or undefined when there was nothing to kill.
const killTree = ({ pid, exitCode, signalCode }: ChildProcess): number | null | undefined => {
  if (pid === undefined || exitCode !== null || signalCode !== null) {
    return undefined
  }

  return spawnSync(systemProgram('taskkill.exe'), ['/T', '/F', '/PID', String(pid)], { windowsHide: true }).status
}

// Ends what a launch left: the command processor with everything it started, and the launch's pipes. The pipes go
// before anything is waited for, since a host that outlived the kill ends when its input does. The command
// processor's exit is waited for only when it is sure to come: nothing had to be killed, the kill succeeded, or the
// system says there is no such process any more. A command processor that was never started has no exit. One that
// still runs after a kill that failed fails the test's end with what the kill answered, and one the system cannot be
// asked about fails it with the error of that question (isRunning), where a wait would stay pending for good.
const endLaunch = async ({ servers, sockets, command }: IOwnedLaunch): Promise<void> => {
  const killed = command === undefined ? undefined : killTree(command.process)

  for (const socket of sockets) {
    socket.destroy()
  }

  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  const pid = command?.process.pid

  if (command === undefined || pid === undefined) {
    return
  }

  if (killed !== undefined && killed !== 0) {
    assert.equal(isRunning(pid), false, `taskkill ended with ${killed}, and the command processor ${pid} still runs`)
  }

  await command.exited
}

// A folder of the test's own and the launches that run in it. When the test ends, every launch is ended before the
// folder is removed, since Windows removes no folder a running process has as its current directory, and the folder's
// links are taken away one by one, so that nothing reaches through one into the folder it names.
export const launchArea = async (context: TestContext, prefix: string): Promise<ILaunchArea> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const launches: IOwnedLaunch[] = []
  const links: string[] = []

  atEnd(context, async () => {
    await Promise.all(launches.map(endLaunch))
    await Promise.all(links.map((link) => rmdir(link)))
    await rm(dir, { recursive: true, force: true })
  })

  return {
    dir,
    link: async (name, target) => {
      const link = join(dir, name)
      await symlink(target, link, 'junction')
      links.push(link)

      return link
    },
    launch: (launcher, mode, variables = {}) => launch(launches, launcher, mode, variables),
  }
}

// Writes one frame to the launched command's standard input.
export const sendFrame = ({ input }: IBrowserLaunch, frame: unknown): void => {
  input.write(encodeFrame(frame))
}

// The whole native messaging frames in bytes, each with its four length bytes, in the order they came.
export const framesIn = (bytes: Buffer): Buffer[] => {
  const frames: Buffer[] = []
  let offset = 0

  while (bytes.length - offset >= FRAME_HEADER_BYTES) {
    const end = offset + FRAME_HEADER_BYTES + bytes.readUInt32LE(offset)
    if (end > bytes.length) {
      break
    }

    frames.push(bytes.subarray(offset, end))
    offset = end
  }

  return frames
}

// Runs the system's reg.exe and gives its exit status.
export const reg = (...args: readonly string[]): number | null => {
  const run = spawnSync(systemProgram('reg.exe'), args, { windowsHide: true })
  assert.equal(run.error, undefined)

  return run.status
}

// A registry key of the test's own under the user's hive, to stand where a browser reads the registrations of native
// messaging hosts. The key above it is made here, so that deleting it has one expected answer whatever the test wrote,
// and is deleted with everything in it once the test ends, also when the test failed.
//
// The deletion is registered before the key is made, so a key whose making failed part way is deleted as well. Only
// status 0 confirms a deletion: reg.exe has one status, 1, for a delete that failed, whatever the reason. Any other
// answer fails the cleanup and names the key. After a making that was not confirmed there may have been no key to
// delete, so the failure then says that it does not show one was left.
export const scratchRegistryRoot = (context: TestContext): string => {
  const scratch = `HKCU\\Software\\misha-browser-test\\${randomUUID()}`
  const key = { isMade: false }

  atEnd(context, () => {
    const deleted = reg('delete', scratch, '/f')
    const answer = `reg.exe ended with ${deleted} for the delete of ${scratch}`

    assert.ok(
      deleted === 0,
      key.isMade ? answer : `${answer}, whose making was not confirmed, so this does not say that a key was left`
    )
  })

  assert.equal(reg('add', scratch, '/f'), 0)
  key.isMade = true

  return `${scratch}\\NativeMessagingHosts`
}

// The default value of a registry key that exists, or undefined when the key has none. reg.exe writes its console
// text in the console's code page, so the key is exported to a file in dir, which is UTF-16, and read from there.
export const defaultValueOf = async (key: string, dir: string): Promise<string | undefined> => {
  const file = join(dir, `${randomUUID()}.reg`)
  assert.equal(reg('export', key, file, '/y'), 0)
  // The export holds the key's own section first, then one for each key below it.
  const [, own = ''] = (await readFile(file, 'utf16le')).split(/^\[/mu)
  const data = /^@="(?<data>.*)"\r?$/mu.exec(own)?.groups?.data
  if (data === undefined) {
    return undefined
  }

  // The file escapes a backslash and a quote as JSON does.
  const value: unknown = JSON.parse(`"${data}"`)
  assert.ok(typeof value === 'string')

  return value
}

// The processes whose parent is the process pid, as the system lists them now.
export const childrenOf = (pid: number): { readonly pid: number; readonly name: string }[] => {
  const run = spawnSync(
    systemProgram(join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object { $_.ProcessId.ToString() + ' ' + $_.Name }`,
    ],
    { encoding: 'utf8', windowsHide: true }
  )

  assert.equal(run.status, 0, run.stderr)

  return run.stdout
    .split(/\r?\n/u)
    .filter((line) => line !== '')
    .map((line) => {
      const [id = '', ...name] = line.split(' ')
      const child = Number(id)
      assert.ok(Number.isInteger(child) && child > 0, `The system listed no process id in "${line}"`)

      return { pid: child, name: name.join(' ') }
    })
}
