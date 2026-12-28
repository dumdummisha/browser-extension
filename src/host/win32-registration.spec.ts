import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, statSync } from 'node:fs'
import { chmod, link, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { HOST_SCRIPT, launcherText, runtimeOf } from './launcher.js'
import type { IInstallTarget } from './platform.js'
import { scriptEnvironment, temporaryDirectory, WINDOWS_ONLY } from './testing.js'
import {
  type IRegistrationPlace,
  launcherTextFor,
  registerHost,
  removeRegistration,
  sameHome,
  systemProgram,
  systemProgramUnder,
} from './win32-registration.js'
import { defaultValueOf, reg, scratchRegistryRoot } from './win32-testing.js'
import { REGISTRY_ROOT } from './win32.js'

// How the host is registered on Windows and how a registration is taken away (win32-registration.ts), in a home and
// under a registry key of each test's own. No spec runs the two entries here: they work in the account's own home and
// under the key browsers read.

const REGISTRATION_MODULE = new URL('win32-registration.js', import.meta.url).href

// The two lines every launcher starts with.
const LAUNCHER_PREFIX = '@echo off\r\n"%SystemRoot%\\System32\\chcp.com" 65001 >nul || exit\r\n'

const NODE_RUNTIME = { kind: 'node', executable: 'C:\\Program Files\\nodejs\\node.exe' } as const
const ELECTRON_RUNTIME = { kind: 'electron', executable: 'C:\\Users\\Zo\u00eb Made-up\\Example\\Example.exe' } as const

// What the specs install: an extension id of their own, and the runtime they run on.
const TARGET: IInstallTarget = {
  extensionFolder: 'C:\\made-up\\extension',
  extensionId: 'abcdefghijklmnop'.repeat(2),
  runtime: runtimeOf(process.versions, process.execPath),
}

// Another installation's runtime and another extension's id.
const OTHER_RUNTIME = { kind: 'node', executable: 'C:\\made-up\\other\\node.exe' } as const
const OTHER_EXTENSION_ID = 'ponmlkjihgfedcba'.repeat(2)

// Prints the home the two entries would work in, or why they would not.
const HOME_PROCESS = `
  import(process.argv[1]).then(({ accountHome }) => {
    try {
      process.stdout.write(JSON.stringify({ home: accountHome() }))
    } catch (error) {
      process.stdout.write(JSON.stringify({ refusal: error.message }))
    }
  })
`

const homeRefusal = (seen: string, profile: string): string =>
  `The native host is registered only in the account's own home folder: this process sees ${seen} as its home, and ` +
  `the account's profile folder is ${profile}`

interface IScratchPlace {
  readonly place: IRegistrationPlace
  // A folder of the test's own, which holds the home.
  readonly dir: string
  readonly bridgeDir: string
  readonly launcherPath: string
  readonly manifestPath: string
  readonly registryKey: string
}

// A place of the test's own: a home whose path has a space, a letter outside ASCII, an ampersand and a parenthesis,
// and a registry key that is deleted once the test ends. The key comes first, so that its deletion is the first of
// the test's cleanup (win32-testing.ts scratchRegistryRoot).
const scratchPlace = async (context: TestContext): Promise<IScratchPlace> => {
  const registryRoot = scratchRegistryRoot(context)
  const dir = await temporaryDirectory(context, 'misha-registration-')
  const home = join(dir, 'Zo\u00eb & (home)')
  const bridgeDir = join(home, '.misha', 'browser-bridge')
  await mkdir(home)

  return {
    place: { home, registryRoot, registryProgram: systemProgram('reg.exe') },
    dir,
    bridgeDir,
    launcherPath: join(bridgeDir, 'native-host.bat'),
    manifestPath: join(bridgeDir, 'misha.browser_bridge.json'),
    registryKey: `${registryRoot}\\misha.browser_bridge`,
  }
}

// What identifies the file at path until it is written anew: a file renamed into the path is another file.
const fileIdentity = (path: string): readonly bigint[] => {
  const { ino, birthtimeNs, mtimeNs } = statSync(path, { bigint: true })

  return [ino, birthtimeNs, mtimeNs]
}

// What a file that is not the installer's holds.
const NOT_THE_INSTALLERS = "not the installer's\n"

interface IBystanders {
  // A file outside the folder of the host's files.
  readonly elsewhere: string
  // Two further names of that file (hard links), in the folder of the host's files: the path of each registration
  // file followed by ".new", where an installer that wrote through one fixed name beside each file would write.
  readonly besideLauncher: string
  readonly besideManifest: string
}

// Puts files that are not the installer's where its writes could reach them.
const bystanders = async ({ dir, bridgeDir, launcherPath, manifestPath }: IScratchPlace): Promise<IBystanders> => {
  const elsewhere = join(dir, 'elsewhere.txt')
  const [besideLauncher, besideManifest] = [`${launcherPath}.new`, `${manifestPath}.new`]
  await mkdir(bridgeDir, { recursive: true })
  await writeFile(elsewhere, NOT_THE_INSTALLERS)
  await link(elsewhere, besideLauncher)
  await link(elsewhere, besideManifest)

  return { elsewhere, besideLauncher, besideManifest }
}

// What each of the bystanders holds now.
const bystandersText = ({ elsewhere, besideLauncher, besideManifest }: IBystanders): Promise<string[]> =>
  Promise.all([elsewhere, besideLauncher, besideManifest].map((path) => readFile(path, 'utf8')))

// Runs act while the functions of node:fs that the test replaced through its mock are the ones every module calls,
// and puts the real ones back whatever act does. The module under test names those functions in its import, and such
// a name follows a replacement only once the module's names are synced with it.
const whileReplaced = (context: TestContext, act: () => void): void => {
  syncBuiltinESMExports()

  try {
    act()
  } finally {
    context.mock.restoreAll()
    syncBuiltinESMExports()
  }
}

// A program to stand where reg.exe is and end with a status that is neither 0 nor 1, whatever it is asked: the
// system's choice.exe, which takes none of reg.exe's arguments. The status is measured, not assumed.
const refusingProgram = (args: readonly string[]): { readonly program: string; readonly status: number } => {
  const program = systemProgram('choice.exe')
  const { status } = spawnSync(program, args, { stdio: 'ignore', windowsHide: true })
  assert.ok(status !== null && status !== 0 && status !== 1, `choice.exe ended with ${status}`)

  return { program, status }
}

describe('[host] Windows registration - launcher text', { skip: WINDOWS_ONLY }, () => {
  it('should run the host script with Node, after turning echo off and selecting UTF-8', () => {
    // Act
    const text = launcherText(NODE_RUNTIME)

    // Assert
    assert.equal(text, `${LAUNCHER_PREFIX}"C:\\Program Files\\nodejs\\node.exe" "${HOST_SCRIPT}" & exit\r\n`)
  })

  it('should set the variable that makes Electron run as Node on the line that starts it', () => {
    // Act
    const text = launcherText(ELECTRON_RUNTIME)

    // Assert
    assert.equal(
      text,
      `${LAUNCHER_PREFIX}set ELECTRON_RUN_AS_NODE=1& "C:\\Users\\Zo\u00eb Made-up\\Example\\Example.exe" "${HOST_SCRIPT}" & exit\r\n`
    )
  })

  it('should give both runtimes the same bytes, all ASCII, up to the one line that differs', () => {
    // Arrange - a script whose path has a letter outside ASCII, as the Electron runtime's has
    const script = 'C:\\Users\\Zo\u00eb Made-up\\host\\native-host.js'
    // The text through the last line break before its last line, which is the command line.
    const prefixOf = (text: Buffer): Buffer => text.subarray(0, text.lastIndexOf('\r\n', text.length - 3) + 2)

    // Act
    const node = Buffer.from(launcherTextFor(NODE_RUNTIME, script))
    const electron = Buffer.from(launcherTextFor(ELECTRON_RUNTIME, script))

    // Assert
    assert.deepEqual([prefixOf(node), prefixOf(electron)], [Buffer.from(LAUNCHER_PREFIX), Buffer.from(LAUNCHER_PREFIX)])
    assert.ok(prefixOf(node).every((byte) => byte < 0x80))
    assert.notDeepEqual(node, electron)
  })

  for (const [what, runtime, script, path] of [
    [
      'a runtime path with a percent sign',
      { kind: 'node', executable: 'C:\\100%\\node.exe' },
      HOST_SCRIPT,
      'C:\\100%\\node.exe',
    ],
    [
      'a runtime path with an exclamation mark',
      { kind: 'electron', executable: 'C:\\Wow!\\Example.exe' },
      HOST_SCRIPT,
      'C:\\Wow!\\Example.exe',
    ],
  ] as const) {
    it(`should refuse ${what}`, () => {
      // Act + Assert
      assert.throws(() => launcherTextFor(runtime, script), {
        message: `The native host's runtime is at ${path}, and the Windows command processor rewrites a path that holds % or !`,
      })
    })
  }

  for (const script of ['C:\\100%\\native-host.js', 'C:\\Wow!\\native-host.js']) {
    it(`should refuse the host script at ${script}`, () => {
      // Act + Assert
      assert.throws(() => launcherTextFor(NODE_RUNTIME, script), {
        message: `The native host's script is at ${script}, and the Windows command processor rewrites a path that holds % or !`,
      })
    })
  }
})

describe("[host] Windows registration - the account's home", { skip: WINDOWS_ONLY }, () => {
  it('should take a home that is spelled as the profile folder is', () => {
    // Act
    const home = sameHome('C:\\Users\\Zo\u00eb Made-up', 'C:\\Users\\Zo\u00eb Made-up')

    // Assert
    assert.equal(home, 'C:\\Users\\Zo\u00eb Made-up')
  })

  for (const [what, seen] of [
    ['another folder', 'C:\\Users\\Zo\u00eb Made-up\\scratch'],
    ['the profile folder in another letter case', 'c:\\users\\zo\u00eb made-up'],
  ] as const) {
    it(`should refuse ${what}, naming both`, () => {
      // Act + Assert
      assert.throws(() => sameHome(seen, 'C:\\Users\\Zo\u00eb Made-up'), {
        message: homeRefusal(seen, 'C:\\Users\\Zo\u00eb Made-up'),
      })
    })
  }

  it('should refuse, in a process whose environment names another home, and write nothing there', async (context) => {
    // Arrange
    const scratch = await temporaryDirectory(context, 'misha-home-')

    // Act - the function that gives the two entries their home
    const run = spawnSync(process.execPath, ['-e', HOME_PROCESS, REGISTRATION_MODULE], {
      env: scriptEnvironment({ USERPROFILE: scratch }),
      encoding: 'utf8',
      windowsHide: true,
    })

    // Assert
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(JSON.parse(run.stdout), { refusal: homeRefusal(scratch, userInfo().homedir) })
    assert.deepEqual(await readdir(scratch), [])
  })

  it('should register under the key Chrome reads for the user', () => {
    // Assert
    assert.equal(REGISTRY_ROOT, 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts')
  })
})

describe("[host] Windows registration - the system's programs", { skip: WINDOWS_ONLY }, () => {
  for (const [root, program] of [
    ['C:\\Windows', 'C:\\Windows\\System32\\reg.exe'],
    ['d:/Windows', 'd:\\Windows\\System32\\reg.exe'],
  ] as const) {
    it(`should find a program in the System32 folder of the root ${root}`, () => {
      // Act + Assert
      assert.equal(systemProgramUnder(root, 'reg.exe'), program)
    })
  }

  for (const [where, roots] of [
    [
      'is read from wherever the process works',
      ['Windows', '.\\Windows', 'C:Windows', '\\Windows', '\\', '///Windows'],
    ],
    ['would name a program on a network share', ['\\\\Windows', '\\\\server\\share\\Windows']],
  ] as const) {
    for (const root of roots) {
      it(`should refuse the root ${root}, which ${where}`, () => {
        // Act + Assert
        assert.throws(() => systemProgramUnder(root, 'reg.exe'), {
          message:
            `The environment's SystemRoot is ${root}, which does not start with a drive letter, a colon and a ` +
            'separator, so reg.exe is not looked for under it',
        })
      })
    }
  }
})

describe('[host] Windows registration - install', { skip: WINDOWS_ONLY }, () => {
  it('should write the launcher and the manifest that names it, and register the manifest', async (context) => {
    // Arrange
    const { place, dir, bridgeDir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)

    // Act
    const registration = registerHost(place, TARGET, HOST_SCRIPT)

    // Assert - the launcher starts with the at sign, so no byte order mark comes before it
    const launcher = await readFile(launcherPath)
    assert.deepEqual(
      [registration.launcherPath, registration.manifestPath, registration.registryKey],
      [launcherPath, manifestPath, registryKey]
    )

    assert.deepEqual(launcher, Buffer.from(launcherText(TARGET.runtime)))
    assert.equal(
      await readFile(manifestPath, 'utf8'),
      '{\n' +
        '  "name": "misha.browser_bridge",\n' +
        '  "description": "Misha browser bridge",\n' +
        `  "path": ${JSON.stringify(launcherPath)},\n` +
        '  "type": "stdio",\n' +
        '  "allowed_origins": [\n' +
        `    "chrome-extension://${TARGET.extensionId}/"\n` +
        '  ]\n' +
        '}\n'
    )

    assert.equal(await defaultValueOf(registryKey, dir), manifestPath)
    assert.deepEqual((await readdir(bridgeDir)).toSorted(), ['misha.browser_bridge.json', 'native-host.bat'])
  })

  it('should write no file when nothing changed, and the registry value all the same', async (context) => {
    // Arrange - a registration whose registry value went away
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, TARGET, HOST_SCRIPT)
    const before = [fileIdentity(launcherPath), fileIdentity(manifestPath)]
    assert.equal(reg('delete', registryKey, '/ve', '/f'), 0)

    // Act
    registerHost(place, TARGET, HOST_SCRIPT)

    // Assert
    assert.deepEqual([fileIdentity(launcherPath), fileIdentity(manifestPath)], before)
    assert.equal(await defaultValueOf(registryKey, dir), manifestPath)
  })

  it('should replace what another installation left at its three names', async (context) => {
    // Arrange
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, { ...TARGET, extensionId: OTHER_EXTENSION_ID, runtime: OTHER_RUNTIME }, HOST_SCRIPT)
    assert.equal(reg('add', registryKey, '/ve', '/t', 'REG_SZ', '/d', 'C:\\made-up\\other.json', '/f'), 0)

    // Act
    const { launcher, manifest } = registerHost(place, TARGET, HOST_SCRIPT)

    // Assert
    assert.deepEqual(
      [
        await readFile(launcherPath, 'utf8'),
        await readFile(manifestPath, 'utf8'),
        await defaultValueOf(registryKey, dir),
      ],
      [launcher, manifest, manifestPath]
    )
  })

  it('should leave files beside its own as they are, and a file elsewhere that they are further names of', async (context) => {
    // Arrange
    const scratch = await scratchPlace(context)
    const beside = await bystanders(scratch)

    // Act
    const { launcher, manifest } = registerHost(scratch.place, TARGET, HOST_SCRIPT)

    // Assert - the file elsewhere first: a write through one of its names would show there
    assert.deepEqual(await bystandersText(beside), [NOT_THE_INSTALLERS, NOT_THE_INSTALLERS, NOT_THE_INSTALLERS])

    assert.deepEqual(
      [await readFile(scratch.launcherPath, 'utf8'), await readFile(scratch.manifestPath, 'utf8')],
      [launcher, manifest]
    )

    assert.deepEqual((await readdir(scratch.bridgeDir)).toSorted(), [
      'misha.browser_bridge.json',
      'misha.browser_bridge.json.new',
      'native-host.bat',
      'native-host.bat.new',
    ])
  })

  it('should leave those files as they are, and nothing of its own behind, when the launcher cannot be replaced', async (context) => {
    // Arrange - another installation's launcher, which is read-only: Windows replaces no such file by a rename
    const scratch = await scratchPlace(context)
    const other = registerHost(scratch.place, { ...TARGET, runtime: OTHER_RUNTIME }, HOST_SCRIPT)
    const beside = await bystanders(scratch)
    await chmod(scratch.launcherPath, 0o444)

    // Act + Assert - the rename is what fails, after the installer wrote the launcher's text beside its place
    assert.throws(() => registerHost(scratch.place, TARGET, HOST_SCRIPT), { syscall: 'rename' })
    assert.deepEqual(await bystandersText(beside), [NOT_THE_INSTALLERS, NOT_THE_INSTALLERS, NOT_THE_INSTALLERS])
    assert.equal(await readFile(scratch.launcherPath, 'utf8'), other.launcher)

    assert.deepEqual((await readdir(scratch.bridgeDir)).toSorted(), [
      'misha.browser_bridge.json',
      'misha.browser_bridge.json.new',
      'native-host.bat',
      'native-host.bat.new',
    ])
  })

  it('should report the rename that failed, and after it that its own file could not be taken away', async (context) => {
    // Arrange - a rename and a removal that both fail, which no file or folder can be arranged to give
    const { place, bridgeDir } = await scratchPlace(context)
    const [refusedRename, refusedRemoval] = [new Error('the rename was refused'), new Error('the removal was refused')]

    context.mock.method(fs, 'renameSync', () => {
      throw refusedRename
    })

    const removal = context.mock.method(fs, 'rmSync', () => {
      throw refusedRemoval
    })

    // Act + Assert - the first failure leads, and is the cause
    whileReplaced(context, () => {
      assert.throws(() => registerHost(place, TARGET, HOST_SCRIPT), {
        message: 'the rename was refused. Cleaning up after that failed as well: the removal was refused',
        cause: refusedRename,
      })
    })

    // The one file there is the one the write created, and the removal was tried on it and on nothing else
    const left = await readdir(bridgeDir)
    assert.match(left.join(), /^native-host\.bat\.[0-9a-f-]{36}\.new$/u)

    assert.deepEqual(
      removal.mock.calls.map(({ arguments: [path] }) => path),
      left.map((name) => join(bridgeDir, name))
    )
  })

  it('should report the write that failed, and after it a close that failed too, and take its own file away', async (context) => {
    // Arrange - a write that fails, and a close that fails once it closed the file
    const { place, bridgeDir } = await scratchPlace(context)
    const [refusedWrite, refusedClose] = [new Error('the write was refused'), new Error('the close was refused')]
    const { closeSync } = fs

    context.mock.method(fs, 'writeFileSync', () => {
      throw refusedWrite
    })

    context.mock.method(fs, 'closeSync', (descriptor: number) => {
      closeSync(descriptor)
      throw refusedClose
    })

    // Act + Assert
    whileReplaced(context, () => {
      assert.throws(() => registerHost(place, TARGET, HOST_SCRIPT), {
        message: 'the write was refused. Cleaning up after that failed as well: the close was refused',
        cause: refusedWrite,
      })
    })

    assert.deepEqual(await readdir(bridgeDir), [])
  })

  it('should have written both files before the registry value, which a reg.exe that cannot start leaves unwritten', async (context) => {
    // Arrange
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    const missing = join(dir, 'missing', 'reg.exe')

    // Act + Assert
    assert.throws(
      () => registerHost({ ...place, registryProgram: missing }, TARGET, HOST_SCRIPT),
      (error) =>
        error instanceof Error &&
        error.message.startsWith(`Could not write the default value of ${registryKey}: ${missing} did not start (`)
    )

    assert.deepEqual([existsSync(launcherPath), existsSync(manifestPath)], [true, true])
    assert.equal(reg('query', registryKey), 1)
  })

  it('should report the status reg.exe ended with when the registry value is not written', async (context) => {
    // Arrange
    const { place, manifestPath, registryKey } = await scratchPlace(context)
    const { program, status } = refusingProgram(['add', registryKey, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'])

    // Act + Assert
    assert.throws(() => registerHost({ ...place, registryProgram: program }, TARGET, HOST_SCRIPT), {
      message: `Could not write the default value of ${registryKey}: ${program} ended with status ${status}`,
    })
  })

  for (const [what, folder, runtime, script] of [
    ['a home with a percent sign in its path', '100% home', TARGET.runtime, HOST_SCRIPT],
    ['a home with an exclamation mark in its path', 'home!', TARGET.runtime, HOST_SCRIPT],
    [
      'a runtime path the command processor rewrites',
      'home',
      { kind: 'node', executable: 'C:\\100%\\node.exe' },
      HOST_SCRIPT,
    ],
    ['a script path the command processor rewrites', 'home', TARGET.runtime, 'C:\\Wow!\\native-host.js'],
  ] as const) {
    it(`should refuse ${what}, before it writes anything`, async (context) => {
      // Arrange
      const { place, dir, registryKey } = await scratchPlace(context)
      const home = join(dir, folder)
      await mkdir(home)

      // Act + Assert
      assert.throws(
        () => registerHost({ ...place, home }, { ...TARGET, runtime }, script),
        (error) => error instanceof Error && error.message.endsWith('rewrites a path that holds % or !')
      )

      assert.deepEqual(await readdir(home), [])
      assert.equal(reg('query', registryKey), 1)
    })
  }

  it('should name the launcher path it refuses', async (context) => {
    // Arrange
    const { place, dir } = await scratchPlace(context)
    const home = join(dir, '100% home')

    // Act + Assert
    assert.throws(() => registerHost({ ...place, home }, TARGET, HOST_SCRIPT), {
      message:
        `The native host's launcher is at ${join(home, '.misha', 'browser-bridge', 'native-host.bat')}, and the ` +
        'Windows command processor rewrites a path that holds % or !',
    })
  })
})

describe('[host] Windows registration - removal', { skip: WINDOWS_ONLY }, () => {
  it("should remove the value, the manifest and the launcher that are this installation's, and nothing else of the key", async (context) => {
    // Arrange - a second value and a key below, which are not the registration's
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, TARGET, HOST_SCRIPT)
    assert.equal(reg('add', registryKey, '/v', 'other', '/t', 'REG_SZ', '/d', 'kept', '/f'), 0)
    assert.equal(reg('add', `${registryKey}\\sub`, '/f'), 0)

    // Act
    const line = removeRegistration(place, TARGET, HOST_SCRIPT)

    // Assert
    assert.equal(line, 'removed')
    assert.deepEqual([existsSync(launcherPath), existsSync(manifestPath)], [false, false])
    assert.equal(await defaultValueOf(registryKey, dir), undefined)
    assert.deepEqual([reg('query', registryKey, '/v', 'other'), reg('query', `${registryKey}\\sub`)], [0, 0])
  })

  it('should remove nothing when the launcher is missing', async (context) => {
    // Arrange
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, TARGET, HOST_SCRIPT)
    await rm(launcherPath)

    // Act
    const line = removeRegistration(place, TARGET, HOST_SCRIPT)

    // Assert
    assert.equal(line, `not this installation's: ${launcherPath} is missing`)
    assert.equal(existsSync(manifestPath), true)
    assert.equal(await defaultValueOf(registryKey, dir), manifestPath)
  })

  it('should remove nothing when the manifest allows another extension', async (context) => {
    // Arrange
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, { ...TARGET, extensionId: OTHER_EXTENSION_ID }, HOST_SCRIPT)

    // Act
    const line = removeRegistration(place, TARGET, HOST_SCRIPT)

    // Assert
    assert.equal(line, `not this installation's: ${manifestPath} is different`)
    assert.deepEqual([existsSync(launcherPath), existsSync(manifestPath)], [true, true])
    assert.equal(await defaultValueOf(registryKey, dir), manifestPath)
  })

  it('should remove nothing when the launcher runs another runtime', async (context) => {
    // Arrange
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, { ...TARGET, runtime: OTHER_RUNTIME }, HOST_SCRIPT)

    // Act
    const line = removeRegistration(place, TARGET, HOST_SCRIPT)

    // Assert
    assert.equal(line, `not this installation's: ${launcherPath} is different`)
    assert.deepEqual([existsSync(launcherPath), existsSync(manifestPath)], [true, true])
    assert.equal(await defaultValueOf(registryKey, dir), manifestPath)
  })

  it('should remove nothing when the manifest is missing', async (context) => {
    // Arrange
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, TARGET, HOST_SCRIPT)
    await rm(manifestPath)

    // Act
    const line = removeRegistration(place, TARGET, HOST_SCRIPT)

    // Assert
    assert.equal(line, `not this installation's: ${manifestPath} is missing`)
    assert.equal(existsSync(launcherPath), true)
    assert.equal(await defaultValueOf(registryKey, dir), manifestPath)
  })

  it('should remove both files and say what it knows when the key has no default value', async (context) => {
    // Arrange - as a run interrupted after the registry step leaves it
    const { place, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, TARGET, HOST_SCRIPT)
    assert.equal(reg('delete', registryKey, '/ve', '/f'), 0)

    // Act
    const line = removeRegistration(place, TARGET, HOST_SCRIPT)

    // Assert
    assert.equal(line, 'files removed; registry value absent or not deleted')
    assert.deepEqual([existsSync(launcherPath), existsSync(manifestPath)], [false, false])
  })

  it('should fail and keep both files when reg.exe cannot be started', async (context) => {
    // Arrange
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, TARGET, HOST_SCRIPT)
    const missing = join(dir, 'missing', 'reg.exe')

    // Act + Assert
    assert.throws(
      () => removeRegistration({ ...place, registryProgram: missing }, TARGET, HOST_SCRIPT),
      (error) =>
        error instanceof Error &&
        error.message.startsWith(`Could not delete the default value of ${registryKey}: ${missing} did not start (`)
    )

    assert.deepEqual([existsSync(launcherPath), existsSync(manifestPath)], [true, true])
    assert.equal(await defaultValueOf(registryKey, dir), manifestPath)
  })

  it('should fail and keep both files when reg.exe ends with a status other than 0 and 1', async (context) => {
    // Arrange
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    registerHost(place, TARGET, HOST_SCRIPT)
    const { program, status } = refusingProgram(['delete', registryKey, '/ve', '/f'])

    // Act + Assert
    assert.throws(() => removeRegistration({ ...place, registryProgram: program }, TARGET, HOST_SCRIPT), {
      message: `Could not delete the default value of ${registryKey}: ${program} ended with status ${status}`,
    })

    assert.deepEqual([existsSync(launcherPath), existsSync(manifestPath)], [true, true])
    assert.equal(await defaultValueOf(registryKey, dir), manifestPath)
  })

  it('should fail and remove nothing when the launcher path holds what does not read as a file', async (context) => {
    // Arrange - a folder where the launcher would be, beside this installation's manifest and its registry value
    const { place, dir, launcherPath, manifestPath, registryKey } = await scratchPlace(context)
    const { manifest } = registerHost(place, TARGET, HOST_SCRIPT)
    await rm(launcherPath)
    await mkdir(launcherPath)

    // Act + Assert
    assert.throws(() => removeRegistration(place, TARGET, HOST_SCRIPT), { message: `Could not read ${launcherPath}` })
    assert.equal(await readFile(manifestPath, 'utf8'), manifest)
    assert.equal(await defaultValueOf(registryKey, dir), manifestPath)
  })
})
