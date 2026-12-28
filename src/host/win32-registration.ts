import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { NATIVE_HOST_NAME } from '../protocol/messages.js'
import type { IInstallTarget } from './platform.js'
import { absoluteExecutable, bridgeDirIn, type HostRuntime, nativeHostManifestText } from './registration.js'

// How the native host is registered on Windows, and how a registration is taken away again. A browser finds the host
// through one registry value: the default value of a key named after the host, under the key the browser reads host
// registrations from, holds the path of the native messaging manifest. The manifest names a launcher, a batch file the
// browser runs through the command processor, and both files sit in the host's folder under the user's home. Where a
// registration is, is a parameter of everything here, so a spec works in a folder and under a registry key of its own.

// Where a registration is: the home whose folder of host files holds the launcher and the manifest, the registry key a
// browser reads host registrations from, and the reg.exe that reaches it.
export interface IRegistrationPlace {
  readonly home: string
  readonly registryRoot: string
  readonly registryProgram: string
}

// What an installation registers in a place: its two files with the text it writes to each, and the key whose default
// value names the manifest.
export interface IRegistration {
  readonly launcherPath: string
  readonly launcher: string
  readonly manifestPath: string
  readonly manifest: string
  readonly registryKey: string
}

// The two lines every launcher starts with, whatever it runs, in ASCII. The command processor writes what it echoes to
// standard output, which is the browser's message pipe, so the first line turns echo off and nothing may come before
// it, a byte order mark included. The second selects UTF-8, since the command processor reads a batch file in the
// console's code page and the last line names paths; when the switch fails in any way the launch ends there, before a
// path is read in another code page.
//
// Every launcher shares these bytes because an installer may replace the file while a command processor is running
// it, and the command processor goes on reading at the offset it had reached: with one prefix, that is the start of a
// whole last line in the new file too. A change to the prefix moves that offset.
const LAUNCHER_PREFIX = '@echo off\r\n"%SystemRoot%\\System32\\chcp.com" 65001 >nul || exit\r\n'

// A path the command processor reads as it is written. It replaces %NAME% in what it reads, inside quotes too, and
// !NAME! where delayed expansion is on, so a path that holds either character could come to name another file. Such a
// path is refused: the launcher's own path is read on the browser's command line, where nothing in the file could
// escape it, and one rule for every path needs no escaping in the file either.
const asWritten = (what: string, path: string): string => {
  if (/[%!]/u.test(path)) {
    throw new Error(
      `The native host's ${what} is at ${path}, and the Windows command processor rewrites a path that holds % or !`
    )
  }

  return path
}

// The launcher's text for a runtime and the host's script: a batch file, in UTF-8 with no byte order mark, each line
// ending in CR LF. Its last line starts the runtime with the script and ends the command processor when the runtime
// ends, so the command processor never reads the file again after the host. For Electron the same line first sets the
// variable that makes it run as Node, in the one form that assigns with command extensions off as well: no quotes,
// and no space before the ampersand, since everything up to it is the value. The browser's arguments are not passed
// on: the host reads none.
export const launcherTextFor = (runtime: HostRuntime, hostScript: string): string => {
  const executable = asWritten('runtime', absoluteExecutable(runtime))
  const command = `"${executable}" "${asWritten('script', hostScript)}" & exit\r\n`

  return runtime.kind === 'electron'
    ? `${LAUNCHER_PREFIX}set ELECTRON_RUN_AS_NODE=1& ${command}`
    : `${LAUNCHER_PREFIX}${command}`
}

// The home a registration may be made in or removed from: the one this process sees, which has to be the account's
// own profile folder as the system reports it. The registry key follows the account while the files follow the home,
// so a process that sees another home would share the key with the account's real home and keep files of its own. The
// two are compared as they are spelled, as the bridge's address takes the home (platform.ts socketPathIn): the same
// folder in another letter case gives another address.
export const sameHome = (seen: string, profile: string): string => {
  if (seen !== profile) {
    throw new Error(
      `The native host is registered only in the account's own home folder: this process sees ${seen} as its home, ` +
        `and the account's profile folder is ${profile}`
    )
  }

  return seen
}

// The home of the account this process runs as, for a registration. It only reads.
export const accountHome = (): string => sameHome(homedir(), userInfo().homedir)

// The one form the system's root is taken in: a drive letter, a colon and a separator, as in C:\Windows. The folder
// of the system's programs is joined to the root, and a root of another form could name another place once it is.
// Windows and .\Windows are read from the folder the process happens to work in, C:Windows from the folder it works
// in on that drive, and \Windows from the root of the drive it works on, as is ///Windows, whose three separators
// the join folds into one. \\Windows keeps its two, and a path that starts with two can name a server and a share,
// which the join takes from whatever follows: with System32 joined to it, that root is the share System32 on a
// server called Windows.
//
// Not every path that starts with two separators is on a network: \\?\C:\Windows names a folder on a drive in
// another notation. The rule takes none of them, so it needs no parser of those forms. A root that does name a server
// and a share is refused with them: a program under it would come from another computer.
const ON_A_DRIVE = /^[A-Za-z]:[\\/]/u

// A program of Windows' own by its absolute path, under the system's root, which the environment names as SystemRoot.
// It is never looked for through PATH, which could name a program of the same name anywhere. The root has to be on a
// drive, in the form above, for the same reason: whatever a path of another form led to would be run, and its exit
// status read as the system's answer.
export const systemProgramUnder = (root: string | undefined, name: string): string => {
  if (root === undefined || root === '') {
    throw new Error(`The environment names no SystemRoot, so ${name} cannot be found`)
  }

  if (!ON_A_DRIVE.test(root)) {
    throw new Error(
      `The environment's SystemRoot is ${root}, which does not start with a drive letter, a colon and a separator, ` +
        `so ${name} is not looked for under it`
    )
  }

  return join(root, 'System32', name)
}

// That program under the root this process's environment names.
export const systemProgram = (name: string): string => systemProgramUnder(process.env.SystemRoot, name)

// What the installation that runs hostScript with the target's runtime registers in a place, for the target's
// extension. It refuses what the installer refuses, and reads and writes nothing.
export const registrationIn = (
  { home, registryRoot }: IRegistrationPlace,
  { extensionId, runtime }: IInstallTarget,
  hostScript: string
): IRegistration => {
  const launcherPath = asWritten('launcher', join(bridgeDirIn(home), 'native-host.bat'))

  return {
    launcherPath,
    launcher: launcherTextFor(runtime, hostScript),
    manifestPath: join(bridgeDirIn(home), `${NATIVE_HOST_NAME}.json`),
    manifest: nativeHostManifestText(launcherPath, extensionId),
    registryKey: `${registryRoot}\\${NATIVE_HOST_NAME}`,
  }
}

// The bytes of the file at path, or undefined when nothing is there. Anything there that does not read as a file is an
// error.
const bytesAt = (path: string): Buffer | undefined => {
  if (statSync(path, { throwIfNoEntry: false }) === undefined) {
    return undefined
  }

  try {
    return readFileSync(path)
  } catch (cause) {
    throw new Error(`Could not read ${path}`, { cause })
  }
}

// Whether the file at path holds exactly text: missing when nothing is there, different when it holds anything else.
const fileState = (path: string, text: string): 'same' | 'missing' | 'different' => {
  const bytes = bytesAt(path)
  if (bytes === undefined) {
    return 'missing'
  }

  return bytes.equals(Buffer.from(text)) ? 'same' : 'different'
}

// Runs step. What it throws is added to failures and not passed on, so the steps after it still run.
const attempt = (failures: Error[], step: () => void): void => {
  try {
    step()
  } catch (error) {
    failures.push(error instanceof Error ? error : new Error(String(error)))
  }
}

// The error a failed write ends with, from its first failure and what failed after it. The first failure is why
// nothing was put in place, so it is what the caller gets. Closing the file and taking it away are attempted after it
// all the same, and what fails there is no reason of its own: it says a file may have stayed behind. It is added to
// the first failure's message, since the installer ends on the error uncaught and a reader then has its message to go
// by, and the first failure is the new error's cause.
const failedWrite = (first: Error, later: readonly Error[]): Error =>
  later.length === 0
    ? first
    : new Error(
        `${first.message}. Cleaning up after that failed as well: ${later.map(({ message }) => message).join('; ')}`,
        { cause: first }
      )

// Puts text at path. A file that already holds it is left alone, so a run that changes nothing writes no file.
// Otherwise the text is written beside its place and renamed into it, so whoever reads the path finds a whole file,
// the earlier or the new one.
//
// The file beside it has a name of this write's own and is created only if nothing is at that name. A name every
// write shared would be opened for overwriting: whatever was there would lose its contents, a file elsewhere too if
// the name was a hard link of it, and two installers running at once would write into one file and could rename it
// into place half written. The file is closed whether or not the text went into it, and renamed only when both
// succeeded. When the write, the close or the rename fails, the file this write created is taken away, and nothing
// else; a failure of the close or of the removal never stands in for the one before it (failedWrite).
const putFile = (path: string, text: string): void => {
  if (fileState(path, text) === 'same') {
    return
  }

  const beside = `${path}.${randomUUID()}.new`
  const created = openSync(beside, 'wx')
  const failures: Error[] = []

  attempt(failures, () => writeFileSync(created, text))
  attempt(failures, () => closeSync(created))

  if (failures.length === 0) {
    attempt(failures, () => renameSync(beside, path))
  }

  const [first] = failures
  if (first === undefined) {
    return
  }

  attempt(failures, () => rmSync(beside, { force: true }))

  throw failedWrite(first, failures.slice(1))
}

// Runs reg.exe for a purpose and gives its exit status. Its console text is not read: it is in the system's language
// and the console's code page. A run without a status is reported by its purpose.
const registryStatus = (program: string, args: readonly string[], purpose: string): number => {
  const { error, status } = spawnSync(program, args, { stdio: 'ignore', windowsHide: true })
  if (error !== undefined) {
    throw new Error(`Could not ${purpose}: ${program} did not start (${error.message})`)
  }

  if (status === null) {
    throw new Error(`Could not ${purpose}: ${program} ended without an exit status`)
  }

  return status
}

// Registers the host in a place: the launcher, then the manifest that names it, then the registry value that names
// the manifest, so the value is written only after the file it names. That is an order of writes and no promise about
// what a browser finds: a removal that could not delete the value leaves it naming a manifest that is gone. Whatever is
// at the three names is replaced. The value is written every time, and serves a browser installed later as well.
export const registerHost = (place: IRegistrationPlace, target: IInstallTarget, hostScript: string): IRegistration => {
  const registration = registrationIn(place, target, hostScript)
  const { launcherPath, launcher, manifestPath, manifest, registryKey } = registration
  const purpose = `write the default value of ${registryKey}`

  mkdirSync(dirname(launcherPath), { recursive: true })
  putFile(launcherPath, launcher)
  putFile(manifestPath, manifest)

  const status = registryStatus(
    place.registryProgram,
    ['add', registryKey, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'],
    purpose
  )

  if (status !== 0) {
    throw new Error(`Could not ${purpose}: ${place.registryProgram} ended with status ${status}`)
  }

  return registration
}

// Takes this installation's registration out of a place, and gives the line that says what it did. Under one home the
// registry value and the manifest's path are the same for every installation, so what tells this one's registration
// from another's is the launcher's bytes (its runtime and script) and the manifest's (its extension): unless both
// files are exactly this installation's, nothing is removed. What the value holds is not read, so when both files
// match its deletion is attempted whatever another program may have written there since.
//
// The value goes first and the launcher last, since the launcher is the evidence: a run interrupted before the
// manifest went finds both files again and can repeat. reg.exe specifies status 1 as a failure, not as an absent
// value, and a run interrupted after the registry step must be able to run again, so status 1 goes on to the files
// and the line says no more than is known. The key itself stays, and no query follows the delete: for a key without a
// default value a query succeeds all the same. Any other end of reg.exe leaves the files and is an error.
//
// The line reports what this run did to the registration. It does not say that no host can start: a launch that had
// already read the registration goes on, and a host that is running keeps running.
export const removeRegistration = (place: IRegistrationPlace, target: IInstallTarget, hostScript: string): string => {
  const { launcherPath, launcher, manifestPath, manifest, registryKey } = registrationIn(place, target, hostScript)
  const purpose = `delete the default value of ${registryKey}`

  for (const [path, text] of [
    [launcherPath, launcher],
    [manifestPath, manifest],
  ] as const) {
    const state = fileState(path, text)
    if (state !== 'same') {
      return `not this installation's: ${path} is ${state}`
    }
  }

  const status = registryStatus(place.registryProgram, ['delete', registryKey, '/ve', '/f'], purpose)
  if (status !== 0 && status !== 1) {
    throw new Error(`Could not ${purpose}: ${place.registryProgram} ended with status ${status}`)
  }

  rmSync(manifestPath)
  rmSync(launcherPath)

  return status === 0 ? 'removed' : 'files removed; registry value absent or not deleted'
}
