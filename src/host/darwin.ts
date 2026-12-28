import { execFileSync } from 'node:child_process'
import { chmodSync, constants, existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { type FileHandle, open } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { incompatibilityMessage } from '../protocol/handshake.js'
import { NATIVE_HOST_NAME } from '../protocol/messages.js'
import type { IAcquisition, IHostPlatform, IInstallTarget } from './platform.js'
import {
  absoluteExecutable,
  bridgeDirIn,
  HOST_SCRIPT,
  type HostRuntime,
  nativeHostManifestText,
} from './registration.js'
import { askHolderToLetGo, type HolderAnswer, takeoverStopped } from './takeover.js'

// The macOS side of the native host (platform.ts): its socket in a folder only this user can open, since whoever
// reaches the socket acts in the user's signed-in Slack, the lock under which hosts take the socket path in turn, the
// shell launcher, and the manifests in the browsers' own folders.

const BRIDGE_DIR = bridgeDirIn(homedir())
const LAUNCHER_PATH = join(BRIDGE_DIR, 'native-host')

// Each browser reads native messaging host manifests from its own NativeMessagingHosts folder.
const BROWSER_PROFILE_ROOTS = ['Google/Chrome', 'BraveSoftware/Brave-Browser'].map((root) =>
  join(homedir(), 'Library', 'Application Support', root)
)

const ROOT_UID = 0
const GROUP_WRITE_BIT = 0o020
const OTHER_WRITE_BIT = 0o002

// An ACL entry that allows something, as macOS's ls -le lists it below the file: " 0: group:everyone allow
// add_file,delete_child". An entry that denies only takes access away, like the one macOS puts on every home folder.
const ACL_ALLOW_ENTRY = /^ *\d+: .* allow /mu

// macOS's open(2) flag that takes an exclusive flock(2) lock on the file as it opens it, waiting while another open
// file holds one (sys/fcntl.h); Node names no constant for it. The kernel releases the lock when the file closes or its
// process dies, so a host that crashed never leaves the bridge locked.
const O_EXLOCK = 0x20
// Each flag is its own bit, so their sum is the mask open(2) takes.
const LOCK_OPEN_FLAGS = constants.O_RDWR + constants.O_CREAT + constants.O_NOFOLLOW + O_EXLOCK

const hasModeBit = (mode: number, bit: number): boolean => Math.floor(mode / bit) % 2 === 1

// chmod leaves a folder's ACL in place, so its mode bits alone do not make it owner-only. Any allow entry is refused,
// the owner's own too, since an owner-only folder needs none.
const refuseAclGrant = (path: string): void => {
  if (ACL_ALLOW_ENTRY.test(execFileSync('/bin/ls', ['-lde', '--', path], { encoding: 'utf8' }))) {
    throw new Error(`${path} has an ACL entry that allows access (ls -le lists it, and chmod -N removes it)`)
  }
}

// Makes dir, created when missing, a folder only this user can open, before anything goes in it. It fails when that
// cannot hold: dir is a symlink or another user's, or its ACL allows access, or its parent is a symlink, belongs to
// neither this user nor root, or lets anyone else write to it by its mode or its ACL, who could then swap dir for a
// folder of their own.
const ensurePrivateDir = (dir: string): void => {
  const uid = process.getuid?.()
  if (uid === undefined) {
    throw new Error(`${dir} needs a POSIX user to own it`)
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const parent = lstatSync(dirname(dir))

  const isParentTrusted =
    parent.isDirectory() &&
    [uid, ROOT_UID].includes(parent.uid) &&
    !hasModeBit(parent.mode, GROUP_WRITE_BIT) &&
    !hasModeBit(parent.mode, OTHER_WRITE_BIT)

  if (!isParentTrusted) {
    throw new Error(`${dirname(dir)} must be a folder of this user or root that nobody else may write to`)
  }

  refuseAclGrant(dirname(dir))

  const folder = lstatSync(dir)
  if (!folder.isDirectory() || folder.uid !== uid) {
    throw new Error(`${dir} must be a folder of this user, not a symlink`)
  }

  refuseAclGrant(dir)
  chmodSync(dir, 0o700)
}

// Locks the bridge for this host, waiting while another host holds it, until the returned file closes. Hosts the
// browsers start together clear and bind the socket path one at a time under it, so none acts on what it found at the
// path while another changes it. The wait ends with stop. The open itself cannot be interrupted, so a lock it takes
// after stop fired is closed at once and goes no further.
const lockBridge = (socketPath: string, stop: AbortSignal): Promise<FileHandle> =>
  new Promise((resolve, reject) => {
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

// What the holder's answer means for a host that holds the bridge lock: it goes on to bind once the holder let go, and
// gives up on anything else. A line that does not read after the takeover lines went out leaves the decision to the
// bind, which fails while the holder still listens at the path.
const afterHolderAnswer = (answer: HolderAnswer, socketPath: string, stop: AbortSignal): void => {
  switch (answer.kind) {
    case 'let-go':
      return
    case 'cut-before-hello':
      throw new Error(`The relay holding ${socketPath} closed before its hello`, { cause: answer.failure })
    case 'refused':
      throw new Error(`Could not take ${socketPath} over: ${incompatibilityMessage(answer.diagnostic)}`)
    case 'unreadable':
      if (!(answer.found instanceof Error)) {
        throw new Error(`Could not take ${socketPath} over: ${incompatibilityMessage(answer.found)}`)
      }

      if (!answer.isAsked) {
        throw new Error(`The relay holding ${socketPath} closed before its hello`, { cause: answer.found })
      }

      return
    case 'stopped':
      throw takeoverStopped(socketPath, stop)
  }
}

// Clears the socket path for this host, which holds the bridge lock, so no other host binds the path meanwhile. A relay
// listening there, another browser's host, is asked to let go (takeover.ts), and this host goes on only once that relay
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
    const answer = await askHolderToLetGo(holder, { role: 'takeover', componentVersion }, stop)
    afterHolderAnswer(answer, socketPath, stop)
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

// The newest browser to start its host takes the socket over. Only this user may open the folder or the socket. The
// folder is made so in the call itself, before the takeover it returns starts: checking the folder waits on no other
// host, so the relay's deadline, which starts between the two, does not count it (platform.ts). A pipe that ended
// meanwhile leaves the socket to whoever holds it.
const acquire = ({ server, address, componentVersion, stop, pipe }: IAcquisition): (() => Promise<void>) => {
  ensurePrivateDir(dirname(address))

  return async () => {
    const lock = await lockBridge(address, stop)

    try {
      await clearSocketPath(address, componentVersion, stop)

      if (!pipe.isOpen) {
        return
      }

      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(address, resolve)
      })

      chmodSync(address, 0o600)
    } finally {
      await lock.close()
    }
  }
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

// The launcher's text for a runtime: a shell script that runs HOST_SCRIPT with it.
const launcherText = (runtime: HostRuntime): string => {
  const command = `exec ${shellQuote(absoluteExecutable(runtime))} ${shellQuote(HOST_SCRIPT)}\n`

  return runtime.kind === 'electron' ? `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\n${command}` : `#!/bin/sh\n${command}`
}

// The launcher runs the host with the runtime that ran the installer (registration.ts): the Misha app's Electron
// executable as Node, or the Node of a development checkout, named by absolute path. Rerun the installer after an
// upgrade moves it. A launcher already there is removed and written anew, never written through, since a symlink left
// there before the folder was private could point anywhere.
const writeLauncher = (runtime: HostRuntime): void => {
  ensurePrivateDir(BRIDGE_DIR)
  rmSync(LAUNCHER_PATH, { force: true })
  writeFileSync(LAUNCHER_PATH, launcherText(runtime), { mode: 0o755, flag: 'wx' })
  process.stdout.write(`  launcher ${LAUNCHER_PATH}\n`)
}

const registerHost = (id: string): void => {
  const roots = BROWSER_PROFILE_ROOTS.filter((candidate) => existsSync(candidate))
  if (roots.length === 0) {
    throw new Error(`Neither Chrome nor Brave keeps a profile here: ${BROWSER_PROFILE_ROOTS.join(', ')}`)
  }

  const manifest = nativeHostManifestText(LAUNCHER_PATH, id)

  for (const root of roots) {
    const hostsDir = join(root, 'NativeMessagingHosts')
    mkdirSync(hostsDir, { recursive: true })
    writeFileSync(join(hostsDir, `${NATIVE_HOST_NAME}.json`), manifest)
    process.stdout.write(`  host     ${hostsDir}\n`)
  }
}

const install = ({ extensionFolder, extensionId, runtime }: IInstallTarget): void => {
  writeLauncher(runtime)
  registerHost(extensionId)

  // The "Load unpacked" picker is an NSOpenPanel whose treatsFilePackagesAsDirectories Chromium leaves at its default,
  // off (components/remote_cocoa/app_shim/select_file_dialog_bridge.mm), so the user cannot browse into an app there
  // and goes to the folder by its path. A copy of the folder loads as well, since the id comes from the manifest's key,
  // but it never updates with the folder.
  process.stdout.write(
    `\nLoad the extension once: open brave://extensions (or chrome://extensions), turn on Developer mode and click ` +
      `"Load unpacked". In the folder picker press Cmd+Shift+G, paste this folder's path, press Return and click ` +
      `Select:\n  ${extensionFolder}\n` +
      `Load it from this folder and not from a copy, because a copy does not update. Its id must be ${extensionId}. ` +
      `Reload any Slack tab that was open.\n`
  )
}

// Nothing on macOS calls a removal: an application that bundles the host takes away what the installer wrote there
// itself, which it recognizes by the launcher's text and the manifest (launcher.ts).
const remove = (): never => {
  throw new Error('The native host has no removal on macOS')
}

export const darwinHost: IHostPlatform = { acquire, launcherText, install, remove }
