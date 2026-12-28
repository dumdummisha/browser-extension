import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { NATIVE_HOST_NAME } from '../protocol/messages.js'
import { extensionId, launcherText, nativeHostManifest, runtimeOf } from './launcher.js'
import { NO_INSTALLER_ON_WINDOWS, temporaryDirectory } from './testing.js'

// The id Chrome derives from the public key in the extension's manifest, as the README states it.
const CURRENT_EXTENSION_ID = 'nhedacaoeaehebjdjbppfhfcofmmijbn'
// This package's built extension, beside the compiled spec.
const BUILT_EXTENSION_DIR = fileURLToPath(new URL('../extension', import.meta.url))

describe('[host] Launcher - runtime', () => {
  it('should refuse a runtime not named by an absolute path', { skip: NO_INSTALLER_ON_WINDOWS }, () => {
    // Act + Assert
    assert.throws(() => launcherText({ kind: 'node', executable: 'node' }), {
      message: "The native host's runtime must be named by an absolute path, not node",
    })
  })

  it('should tell Electron, also running as Node, from Node by the versions it names', () => {
    // Act
    const runtimes = [
      runtimeOf({ ...process.versions, electron: '38.0.0' }, '/Applications/Example.app/Contents/MacOS/Example'),
      runtimeOf({ ...process.versions, electron: undefined }, '/opt/example/bin/node'),
    ]

    // Assert
    assert.deepEqual(runtimes, [
      { kind: 'electron', executable: '/Applications/Example.app/Contents/MacOS/Example' },
      { kind: 'node', executable: '/opt/example/bin/node' },
    ])
  })
})

describe('[host] Launcher - identity', () => {
  it("should derive the current extension's id from the built manifest's key", () => {
    // Act
    const id = extensionId(BUILT_EXTENSION_DIR)

    // Assert
    assert.equal(id, CURRENT_EXTENSION_ID)
  })

  it('should refuse an extension whose manifest has no public key', async (context) => {
    // Arrange - a manifest like the store archive's, which leaves the key out
    const dir = await temporaryDirectory(context, 'misha-extension-')
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Example' }))

    // Act + Assert
    assert.throws(() => extensionId(dir), {
      message: `${join(dir, 'manifest.json')} has no public key, so the extension's id would depend on where it is loaded from`,
    })
  })

  it('should register the launcher for exactly the extension with the given id', () => {
    // Act
    const manifest = nativeHostManifest('/tmp/example-home/.misha/browser-bridge/native-host', CURRENT_EXTENSION_ID)

    // Assert
    assert.deepEqual(manifest, {
      name: NATIVE_HOST_NAME,
      description: 'Misha browser bridge',
      path: '/tmp/example-home/.misha/browser-bridge/native-host',
      type: 'stdio',
      allowed_origins: [`chrome-extension://${CURRENT_EXTENSION_ID}/`],
    })
  })
})
