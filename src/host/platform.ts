import { createHash } from 'node:crypto'
import type { Server } from 'node:net'
import { join } from 'node:path'
import { darwinHost } from './darwin.js'
import { bridgeDirIn, type HostRuntime } from './registration.js'
import { win32Host } from './win32.js'

// The seam between the native host and the system it runs on. Everything above it (the relay, the wire protocol, the
// client, the installer's entry) is one implementation for every system; what a system does its own way sits below it,
// in that system's module. This is the only module under src/host and src/client that reads process.platform, and
// importing it throws on no system, so the client loads wherever Node runs.

// What taking the bridge's address needs from the relay that starts.
export interface IAcquisition {
  // The relay's server, which does not listen yet.
  readonly server: Server
  readonly address: string
  // The package version this host names in its hello to the relay holding the address.
  readonly componentVersion: string
  // Ends the acquisition from outside: the browser's pipe ended or the takeover's deadline passed, as its reason says.
  readonly stop: AbortSignal
  // The browser's pipe, whose end the relay records here before it fires stop.
  readonly pipe: { readonly isOpen: boolean }
}

// What the installer registers, and what removal takes away again: the unpacked extension in extensionFolder, whose id
// is the one origin that may start the host, and the runtime that runs the entry, which the launcher runs the host
// with.
export interface IInstallTarget {
  readonly extensionFolder: string
  readonly extensionId: string
  readonly runtime: HostRuntime
}

export interface IHostPlatform {
  // Takes the bridge's address for the relay's server, in two steps. The call makes ready what the address needs on
  // this system and waits on nobody for it: on macOS the socket's folder, on Windows nothing. The function it returns
  // binds the server at the address, taking the address over from a relay that holds it: it resolves once the server
  // listens, or without listening when the browser's pipe ended first, and rejects when the address could not be
  // taken. The relay starts the takeover's deadline between the two, so the deadline counts what waits on another
  // host and not what this host makes ready by itself.
  readonly acquire: (acquisition: IAcquisition) => () => Promise<void>
  // The text of the launcher the browser runs to start the host with runtime.
  readonly launcherText: (runtime: HostRuntime) => string
  // Writes the launcher and registers the host with the browsers, reporting what it wrote on standard output.
  readonly install: (target: IInstallTarget) => void
  // Takes away what install registered for the same target, reporting what it did in one line on standard output.
  readonly remove: (target: IInstallTarget) => void
}

// Where the native host's relay listens for a user whose home folder is home: the address Node's net module binds and
// connects to. Whoever reaches the relay acts in the user's signed-in Slack, and the browser starts the host with
// almost no environment, so the place is fixed per user. On macOS it is a socket in the folder of the host's files,
// which only that user can open. On Windows Node's net module reaches no socket at a path, only a named pipe, so there
// it is one fixed pipe per user, named after the socket path the same rule gives under that home: the prefix below,
// followed by the lowercase hex SHA-256 digest of that path's UTF-8 bytes. The home is hashed as it is spelled, so
// every process that computes the address has to be given the same spelling of it: a client built on the same rule
// reaches the host only then.
export const socketPathIn = (home: string): string => {
  const socketPath = join(bridgeDirIn(home), 'bridge.sock')
  if (process.platform !== 'win32') {
    return socketPath
  }

  return `\\\\.\\pipe\\misha-browser-${createHash('sha256').update(socketPath).digest('hex')}`
}

// The side of the system this process runs on.
export const hostPlatform = (): IHostPlatform => {
  if (process.platform === 'darwin') {
    return darwinHost
  }

  if (process.platform === 'win32') {
    return win32Host
  }

  throw new Error(`The native host runs on macOS and Windows, not ${process.platform}`)
}
