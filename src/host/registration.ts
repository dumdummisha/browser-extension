import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NATIVE_HOST_NAME } from '../protocol/messages.js'

// What a registration of the native host is made of, whatever the system: the folder under the user's home that holds
// the host's files, the script a launcher runs, the runtime that runs it and the native messaging manifest. Each
// system's side of the host builds on these, so they sit below the seam (platform.ts), and launcher.ts, the package's
// entry, passes them on.

// The runtime that runs the native host: the one that ran the installer. A packaged Electron app runs it with its own
// executable as Node (ELECTRON_RUN_AS_NODE=1); a development checkout runs it with the Node that ran the installer.
// The executable is an absolute path, since the browser starts the host with almost no environment.
export type HostRuntime =
  | { readonly kind: 'electron'; readonly executable: string }
  | { readonly kind: 'node'; readonly executable: string }

export interface INativeHostManifest {
  readonly name: typeof NATIVE_HOST_NAME
  readonly description: string
  readonly path: string
  readonly type: 'stdio'
  readonly allowed_origins: readonly [string]
}

// The host's script beside this module, as the runtime that loaded this package resolves it (inside the app's packed
// resources for a packaged app).
export const HOST_SCRIPT = fileURLToPath(new URL('native-host.js', import.meta.url))

const HOST_DESCRIPTION = 'Misha browser bridge'

// The folder of the host's files under a user's home. The browser starts the host with almost no environment, so the
// place is fixed per user.
export const bridgeDirIn = (home: string): string => join(home, '.misha', 'browser-bridge')

// The runtime's executable, which a launcher may name only by an absolute path.
export const absoluteExecutable = ({ executable }: HostRuntime): string => {
  if (!isAbsolute(executable)) {
    throw new Error(`The native host's runtime must be named by an absolute path, not ${executable}`)
  }

  return executable
}

// The native messaging manifest for the launcher at launcherPath. allowed_origins names exactly the extension with
// this id, so no other extension can start the host.
export const nativeHostManifest = (launcherPath: string, id: string): INativeHostManifest => ({
  name: NATIVE_HOST_NAME,
  description: HOST_DESCRIPTION,
  path: launcherPath,
  type: 'stdio',
  allowed_origins: [`chrome-extension://${id}/`],
})

// The manifest as the installer writes it to a file: UTF-8, with no byte order mark.
export const nativeHostManifestText = (launcherPath: string, id: string): string =>
  `${JSON.stringify(nativeHostManifest(launcherPath, id), null, 2)}\n`
