import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { NATIVE_HOST_NAME } from '../protocol/messages.js'

// Where the native host's relay listens for a user whose home folder is home: the path Node's net module listens on
// and connects to. Whoever reaches the relay acts in the user's signed-in Slack, and the browser starts the host with
// almost no environment, so the place is fixed per user. On macOS it is a socket in a folder only this user can open.
// Node reaches no Unix socket on Windows, only a named pipe, so there it is one fixed pipe per user, named after the
// socket path the same rule gives under that home: \\.\pipe\misha-browser- followed by the lowercase hex SHA-256 digest
// of that path's UTF-8 bytes. Every client that computes the address must compute exactly this.
export const socketPathIn = (home: string): string => {
  const socketPath = join(home, '.misha', 'browser-bridge', 'bridge.sock')
  if (process.platform !== 'win32') {
    return socketPath
  }

  return `\\\\.\\pipe\\misha-browser-${createHash('sha256').update(socketPath).digest('hex')}`
}

// The installer's folder: the launcher it writes, and on Windows the manifest whose path it registers.
export const BRIDGE_DIR = join(homedir(), '.misha', 'browser-bridge')
export const SOCKET_PATH = socketPathIn(homedir())
export const LAUNCHER_PATH = join(BRIDGE_DIR, process.platform === 'win32' ? 'native-host.bat' : 'native-host')
export const MANIFEST_PATH = join(BRIDGE_DIR, `${NATIVE_HOST_NAME}.json`)

const ROOT_UID = 0
const GROUP_WRITE_BIT = 0o020
const OTHER_WRITE_BIT = 0o002

// An ACL entry that allows something, as macOS's ls -le lists it below the file: " 0: group:everyone allow
// add_file,delete_child". An entry that denies only takes access away, like the one macOS puts on every home folder.
const ACL_ALLOW_ENTRY = /^ *\d+: .* allow /mu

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
export const ensurePrivateDir = (dir: string): void => {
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
