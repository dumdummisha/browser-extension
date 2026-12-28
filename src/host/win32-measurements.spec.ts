import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { FRAME_HEADER_BYTES } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { COMPONENT_VERSION } from './component-version.js'
import { HOST_SCRIPT, type HostRuntime, runtimeOf } from './launcher.js'
import { WINDOWS_ONLY } from './testing.js'
import { type ILaunchArea, LAUNCH_MODES, LAUNCH_ORIGIN, launchArea, sendFrame, systemProgram } from './win32-testing.js'

// What the Windows side of the host takes for granted about the system, measured where it runs: how the command
// processor runs a launcher of the host's shape in each of its modes, what reg.exe answers, and how the account's home
// is spelled. The text of a launcher is written out here, so these hold whatever the installer writes.

// The runtime the specs run on, which is the one a launcher written here runs the host with.
const RUNTIME_KIND = runtimeOf(process.versions, process.execPath).kind

const HOST_HELLO = {
  type: 'hello',
  role: 'host',
  protocolRevision: PROTOCOL_REVISION,
  componentVersion: COMPONENT_VERSION,
}

// Selects UTF-8 for the lines that follow, which name paths, and ends the launch when that fails.
const CODE_PAGE_LINE = '"%SystemRoot%\\System32\\chcp.com" 65001 >nul || exit\r\n'

// A launcher's text: nothing is echoed, the code page is selected, and one last line sets the variable that makes
// Electron run as Node, starts the runtime with the script and ends the command processor when the runtime ends.
const launcherTextFor = (
  kind: HostRuntime['kind'],
  runtime: string,
  script: string,
  codePageLine = CODE_PAGE_LINE
): string =>
  `@echo off\r\n${codePageLine}${kind === 'electron' ? 'set ELECTRON_RUN_AS_NODE=1& ' : ''}"${runtime}" "${script}" & exit\r\n`

interface IHostLaunch {
  readonly area: ILaunchArea
  readonly launcher: string
  readonly text: string
  // The home the launched host takes its bridge name from.
  readonly home: string
}

// A launcher for the real host, whose runtime and script it names by paths with a letter outside ASCII.
const hostLauncher = async (context: TestContext): Promise<IHostLaunch> => {
  const area = await launchArea(context, 'misha-launch-')
  const runtimeDir = await area.link('Zo\u00eb runtime', dirname(process.execPath))
  const scriptDir = await area.link('Zo\u00eb host', dirname(HOST_SCRIPT))
  const home = join(area.dir, 'home')
  const launcher = join(area.dir, 'native-host.bat')

  const text = launcherTextFor(
    RUNTIME_KIND,
    join(runtimeDir, basename(process.execPath)),
    join(scriptDir, basename(HOST_SCRIPT))
  )

  await mkdir(home)
  await writeFile(launcher, text)

  return { area, launcher, text, home }
}

describe('[host] Windows measurements - a launch through the command processor', { skip: WINDOWS_ONLY }, () => {
  for (const mode of LAUNCH_MODES) {
    it(`should hand a batch file the origin and the parent window as its arguments, ${mode}`, async (context) => {
      // Arrange - a batch file that writes its first three arguments to standard output. It names them one by one:
      // %* is a command extension, and with extensions off it stays an asterisk.
      const area = await launchArea(context, 'misha-launch-')
      const probe = join(area.dir, 'probe.bat')
      await writeFile(probe, '@echo off\r\necho %1 %2 %3\r\n')

      // Act
      const launched = await area.launch(probe, mode)
      await launched.output.ended
      const code = await launched.exited

      // Assert - a batch file takes the equals sign for a separator, so --parent-window=0 reaches it as two arguments
      assert.equal(launched.output.bytes().toString(), `${LAUNCH_ORIGIN} --parent-window 0\r\n`, launched.complaints())
      assert.equal(code, 0)
    })

    it(`should start the host on this runtime with nothing on standard output before its first frame, and carry a frame each way, ${mode}`, async (context) => {
      // Arrange
      const { area, launcher, home } = await hostLauncher(context)

      // Act - the host's hello, then its answer to a first frame that is no hello
      const launched = await area.launch(launcher, mode, { USERPROFILE: home })
      const hello = await launched.output.frame()
      sendFrame(launched, { type: 'listener' })
      const answer = await launched.output.frame()
      launched.input.end()
      const code = await launched.exited
      await launched.output.ended

      // Assert
      assert.deepEqual(hello, HOST_HELLO, launched.complaints())
      assert.ok(typeof answer === 'object' && answer !== null && 'reason' in answer && 'leg' in answer)
      assert.deepEqual([answer.reason, answer.leg], ['unexpected-frame', 'extension-host'])
      context.diagnostic(`runtime ${RUNTIME_KIND}, ${mode}: the command processor ended with ${code}`)
    })
  }
})

interface ICodePageLaunch {
  readonly area: ILaunchArea
  readonly launcher: string
  // A folder to stand for the system's root in the launch's environment, with an empty System32.
  readonly root: string
  // What the sentinel writes to standard output when it starts.
  readonly mark: string
}

// A launcher whose runtime is a sentinel: the system's attrib.exe, which starts whatever SystemRoot the environment
// names (Node does not) and writes the attributes of the file it is given, and so that file's name, to standard
// output. With the code page line, the launcher's text is the host's own.
const sentinelLauncher = async (context: TestContext, codePageLine = CODE_PAGE_LINE): Promise<ICodePageLaunch> => {
  const area = await launchArea(context, 'misha-launch-')
  const root = join(area.dir, 'root')
  const launcher = join(area.dir, 'native-host.bat')
  const marked = join(area.dir, 'marked.txt')
  await mkdir(join(root, 'System32'), { recursive: true })
  await writeFile(marked, '')
  await writeFile(launcher, launcherTextFor('node', systemProgram('attrib.exe'), marked, codePageLine))

  return { area, launcher, root, mark: basename(marked) }
}

// Puts a program of the spec's own where the launcher's text names chcp.com under root: a copy of the command
// processor, which reads its commands from the launch's standard input, so that "exit <status>" written there ends
// it with that status.
const supplyCodePageProgram = (root: string): Promise<void> =>
  copyFile(systemProgram('cmd.exe'), join(root, 'System32', 'chcp.com'))

// A status a program is left with when an unhandled exception ends it (an access violation), which the command
// processor holds as a negative number.
const EXCEPTION_STATUS = -1_073_741_819

describe('[host] Windows measurements - a failed code page switch', { skip: WINDOWS_ONLY }, () => {
  it('should end the program the spec supplies for chcp.com with the status the spec tells it', async (context) => {
    // Arrange
    const { root } = await sentinelLauncher(context)
    await supplyCodePageProgram(root)
    const program = join(root, 'System32', 'chcp.com')

    // Act
    const statuses = [0, 1, EXCEPTION_STATUS].map(
      (status) =>
        spawnSync(program, ['65001'], {
          input: `exit ${status}\r\n`,
          env: { ...process.env, SystemRoot: root },
          windowsHide: true,
        }).status
    )

    // Assert - Node reports an exit status as an unsigned number
    assert.deepEqual(statuses, [0, 1, 2 ** 32 + EXCEPTION_STATUS])
  })

  for (const mode of LAUNCH_MODES) {
    it(`should start nothing and end the command processor when chcp.com is missing, ${mode}`, async (context) => {
      // Arrange
      const { area, launcher, root } = await sentinelLauncher(context)

      // Act
      const launched = await area.launch(launcher, mode, { SystemRoot: root })
      const code = await launched.exited
      await launched.output.ended

      // Assert
      assert.equal(launched.output.bytes().length, 0, launched.output.bytes().toString('latin1'))
      context.diagnostic(`chcp.com missing, ${mode}: the command processor ended with ${code}`)
    })

    it(`should start the sentinel in the same environment from a text with no code page line, ${mode}`, async (context) => {
      // Arrange - the control of the case above
      const { area, launcher, root, mark } = await sentinelLauncher(context, '')

      // Act
      const launched = await area.launch(launcher, mode, { SystemRoot: root })
      await launched.exited
      await launched.output.ended

      // Assert
      assert.ok(launched.output.bytes().toString('latin1').includes(mark), launched.complaints())
    })

    for (const [what, status] of [
      ['status 1', 1],
      ['a negative status', EXCEPTION_STATUS],
    ] as const) {
      it(`should start nothing and end the command processor when the code page command ends with ${what}, ${mode}`, async (context) => {
        // Arrange
        const { area, launcher, root } = await sentinelLauncher(context)
        await supplyCodePageProgram(root)

        // Act
        const launched = await area.launch(launcher, mode, { SystemRoot: root })
        launched.input.write(`exit ${status}\r\n`)
        const code = await launched.exited
        await launched.output.ended

        // Assert
        assert.equal(launched.output.bytes().length, 0, launched.output.bytes().toString('latin1'))
        context.diagnostic(`code page command ended with ${status}, ${mode}: the command processor ended with ${code}`)
      })
    }

    it(`should start the sentinel when the code page command ends with status 0, ${mode}`, async (context) => {
      // Arrange - the control of the two cases above
      const { area, launcher, root, mark } = await sentinelLauncher(context)
      await supplyCodePageProgram(root)

      // Act
      const launched = await area.launch(launcher, mode, { SystemRoot: root })
      launched.input.write('exit 0\r\n')
      await launched.exited
      await launched.output.ended

      // Assert
      assert.ok(launched.output.bytes().toString('latin1').includes(mark), launched.complaints())
    })
  }
})

describe('[host] Windows measurements - a launcher replaced while its host runs', { skip: WINDOWS_ONLY }, () => {
  it('should run nothing from the new file when the host ends', async (context) => {
    // Arrange - a running host, and a new file in which every offset the old one had leads to a command that writes
    const { area, launcher, text, home } = await hostLauncher(context)
    const launched = await area.launch(launcher, 'as Chromium launches', { USERPROFILE: home })
    const hello = await launched.output.frame()
    const line = 'echo replaced\r\n'
    const replacement = line.repeat(Math.ceil(Buffer.byteLength(text) / line.length) + 2)

    // Act - the file is written beside its place and renamed into it
    await writeFile(`${launcher}.new`, replacement)
    await rename(`${launcher}.new`, launcher)
    launched.input.end()
    const code = await launched.exited
    await launched.output.ended

    // Assert - standard output holds the host's one frame and nothing after it
    const written = launched.output.bytes()
    assert.deepEqual(hello, HOST_HELLO, launched.complaints())
    assert.equal(written.length, FRAME_HEADER_BYTES + written.readUInt32LE(0), written.toString('latin1'))
    context.diagnostic(`launcher replaced while its host ran: the command processor ended with ${code}`)
  })
})

// Runs reg.exe and gives its exit status.
const reg = (...args: readonly string[]): number | null => {
  const run = spawnSync(systemProgram('reg.exe'), args, { windowsHide: true })
  assert.equal(run.error, undefined)

  return run.status
}

// A registry key of the test's own under the user's hive, deleted with everything in it once the test ends.
const scratchKey = (context: TestContext): string => {
  const root = `HKCU\\Software\\misha-browser-test\\${randomUUID()}`
  context.after(() => reg('delete', root, '/f'))

  return `${root}\\NativeMessagingHosts\\misha.browser_bridge`
}

describe('[host] Windows measurements - reg.exe', { skip: WINDOWS_ONLY }, () => {
  it('should exit 0 from a delete of the default value, and leave the key, its other value and its subkey', (context) => {
    // Arrange
    const key = scratchKey(context)
    reg('add', key, '/ve', '/t', 'REG_SZ', '/d', 'C:\\made-up\\manifest.json', '/f')
    reg('add', key, '/v', 'other', '/t', 'REG_SZ', '/d', 'kept', '/f')
    reg('add', `${key}\\sub`, '/f')

    // Act
    const deleted = reg('delete', key, '/ve', '/f')

    // Assert
    assert.deepEqual([deleted, reg('query', key, '/v', 'other'), reg('query', `${key}\\sub`)], [0, 0, 0])
  })

  it('should exit 1 from a delete of the default value of a key that has none, and of a key that is absent', (context) => {
    // Arrange
    const key = scratchKey(context)
    reg('add', key, '/v', 'other', '/t', 'REG_SZ', '/d', 'kept', '/f')

    // Act
    const statuses = [reg('delete', key, '/ve', '/f'), reg('delete', `${key}\\absent`, '/ve', '/f')]

    // Assert
    assert.deepEqual(statuses, [1, 1])
  })

  it('should exit 0 from a query of the default value of a key, whether the key has one or not', (context) => {
    // Arrange
    const key = scratchKey(context)
    reg('add', key, '/ve', '/t', 'REG_SZ', '/d', 'C:\\made-up\\manifest.json', '/f')
    reg('add', `${key}\\bare`, '/v', 'other', '/t', 'REG_SZ', '/d', 'kept', '/f')

    // Act
    const statuses = [reg('query', key, '/ve'), reg('query', `${key}\\bare`, '/ve')]

    // Assert - so a query after a delete could not tell a deleted value from one that stayed
    assert.deepEqual(statuses, [0, 0])
  })
})

describe("[host] Windows measurements - the account's home", { skip: WINDOWS_ONLY }, () => {
  it('should find the home the environment names and the profile folder the system reports to be one string', (context) => {
    // Act - in the session the specs run in, with nothing set by the spec
    const [named, reported] = [homedir(), userInfo().homedir]

    // Assert
    context.diagnostic(`os.homedir() is ${JSON.stringify(named)}, os.userInfo().homedir is ${JSON.stringify(reported)}`)
    assert.equal(named, reported)
  })
})
