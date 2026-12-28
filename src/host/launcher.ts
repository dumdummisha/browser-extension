import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { extensionIdFromKey } from './extension-id.js'
import { hostPlatform } from './platform.js'
import type { HostRuntime } from './registration.js'

// What the host installer writes, built in one place: the launcher the browser runs to start the native host, and the
// native messaging manifest that registers it. The Misha app imports this (misha-browser/native-host) to recognize
// exactly what the installer wrote for the extension folder it gave the installer, before it removes it, so the two
// never keep separate templates.
export { HOST_SCRIPT, type HostRuntime, type INativeHostManifest, nativeHostManifest } from './registration.js'

const ExtensionManifestSchema = z.object({ key: z.string() })

// The runtime a process runs on, from its process.versions and process.execPath: Electron names its own version there,
// also while it runs as Node.
export const runtimeOf = (versions: NodeJS.ProcessVersions, executable: string): HostRuntime =>
  versions.electron === undefined ? { kind: 'node', executable } : { kind: 'electron', executable }

// The launcher's text for a runtime, as the system this process runs on starts a host (platform.ts): it runs
// HOST_SCRIPT with the runtime.
export const launcherText = (runtime: HostRuntime): string => hostPlatform().launcherText(runtime)

// The id of the unpacked extension in extensionDir, which Chrome derives from the public key in its manifest. The key
// is the extension's identity, not signing material. A manifest without one (the store archive's leaves it out) would
// get an id from the folder's path, which nothing here can name, so it is refused.
export const extensionId = (extensionDir: string): string => {
  const manifestPath = join(extensionDir, 'manifest.json')
  const manifest = ExtensionManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')))
  if (!manifest.success) {
    throw new Error(`${manifestPath} has no public key, so the extension's id would depend on where it is loaded from`)
  }

  return extensionIdFromKey(manifest.data.key)
}
