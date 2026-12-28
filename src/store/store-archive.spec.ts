import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { temporaryDirectory } from '../host/testing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { builtManifest, MANIFEST_DESCRIPTION_MAX_LENGTH, packStoreArchive } from './store-archive.js'

const REPOSITORY_ROOT = new URL('../../', import.meta.url)
const EXTENSION_DIR = fileURLToPath(new URL('dist/extension', REPOSITORY_ROOT))
const DIST_DIR = fileURLToPath(new URL('dist', REPOSITORY_ROOT))
const SOURCE_DIR = fileURLToPath(new URL('src', REPOSITORY_ROOT))
// The folders of dist/ the build writes from its own steps rather than tsc: the bundled extension and the store archive.
const BUNDLED_DIRS = ['extension', 'store-archive']
// What tsc writes for a source module: its JavaScript and, with declaration on, its types.
const COMPILED_SUFFIX = /\.(?:d\.ts|js)$/u
const JsonObjectSchema = z.record(z.string(), z.unknown())
const BuiltVersionSchema = z.object({ version: z.string(), background: z.object({ service_worker: z.string() }) })

const readJson = (path: string): Record<string, unknown> =>
  JsonObjectSchema.parse(JSON.parse(readFileSync(path, 'utf8')))

const PACKAGE_VERSION = readJson(fileURLToPath(new URL('package.json', REPOSITORY_ROOT))).version
const SOURCE_MANIFEST = readJson(fileURLToPath(new URL('src/extension/manifest.json', REPOSITORY_ROOT)))

// The extension's version with the protocol revision and the service worker file it carries, recorded together. A
// browser restart can keep running the worker Chromium stored at registration, even under a changed version (observed
// in Chrome for Testing 158, headless); the worker reloads the extension at its start when its folder holds another
// version than the one built into it (folder-version.ts). So a new protocol revision ships under a new version, or
// the old worker keeps speaking the old one. A renamed worker file ships under a new version too: under an unchanged
// version the stored registration keeps naming the old file, and the extension is left with no background.
const VERSION_RECORD = { protocolRevision: 4, serviceWorker: 'service-worker.js', extensionVersion: '0.3.0' }

// What node:test's skip option takes for a spec that packs the archive: packStoreArchive runs /usr/bin/zip and the
// specs read the archive back with /usr/bin/unzip, and Windows has neither.
const NO_ZIP_ON_WINDOWS = process.platform === 'win32' && 'the store archive is packed with /usr/bin/zip'

// The store archive of the build `pnpm test` made, in a folder of the test's own.
const packedArchive = async (context: TestContext): Promise<string> => {
  const dir = await temporaryDirectory(context, 'misha-store-archive-')
  const archive = join(dir, 'misha-browser.zip')

  packStoreArchive(EXTENSION_DIR, archive)

  return archive
}

const archivedManifest = (archive: string): Record<string, unknown> =>
  JsonObjectSchema.parse(
    JSON.parse(execFileSync('/usr/bin/unzip', ['-p', archive, 'manifest.json'], { encoding: 'utf8' }))
  )

describe('[store] Store archive - content', { skip: NO_ZIP_ON_WINDOWS }, () => {
  it('should hold only the manifest at its root and the scripts and icons it names', async (context) => {
    // Act
    const archive = await packedArchive(context)

    // Assert
    const entries = execFileSync('/usr/bin/unzip', ['-Z1', archive], { encoding: 'utf8' }).trim().split('\n')

    assert.deepEqual(entries.toSorted(), [
      'icons/misha-128.png',
      'icons/misha-16.png',
      'icons/misha-32.png',
      'icons/misha-48.png',
      'manifest.json',
      'observer.js',
      'relay.js',
      'service-worker.js',
    ])
  })

  it("should leave the key out of the archive's manifest only, keeping it in the built extension's", async (context) => {
    // Act
    const archive = await packedArchive(context)

    // Assert
    const built = readJson(join(EXTENSION_DIR, 'manifest.json'))
    const { key, ...withoutKey } = built

    assert.deepEqual(archivedManifest(archive), withoutKey)
    assert.equal(key, SOURCE_MANIFEST.key)
  })

  it('should give the built and the archived manifest the package.json version', async (context) => {
    // Act
    const archive = await packedArchive(context)

    // Assert
    const versions = [readJson(join(EXTENSION_DIR, 'manifest.json')).version, archivedManifest(archive).version]
    assert.deepEqual(versions, [PACKAGE_VERSION, PACKAGE_VERSION])
  })
})

describe('[store] Store archive - version', () => {
  it("should change the extension's version with every protocol revision and service worker file", () => {
    // Act
    const { version, background } = BuiltVersionSchema.parse(readJson(join(EXTENSION_DIR, 'manifest.json')))
    const built = { protocolRevision: PROTOCOL_REVISION, serviceWorker: background.service_worker, version }

    // Assert
    const unshipped = [
      built.protocolRevision === VERSION_RECORD.protocolRevision
        ? null
        : `PROTOCOL_REVISION is ${built.protocolRevision}, not ${VERSION_RECORD.protocolRevision}: the service worker ` +
          'reloads the extension at its start only when its folder holds another version than the one built into ' +
          'it, and a browser restart can keep running the stored worker, so the old worker would keep speaking ' +
          `revision ${VERSION_RECORD.protocolRevision}.`,
      built.serviceWorker === VERSION_RECORD.serviceWorker
        ? null
        : `The service worker file is ${built.serviceWorker}, not ${VERSION_RECORD.serviceWorker}: under an ` +
          'unchanged version Chromium keeps the stored registration of the old file after a restart, and the ' +
          'extension is left with no background.',
    ].filter((problem) => problem !== null)

    if (unshipped.length > 0 && built.version === VERSION_RECORD.extensionVersion) {
      assert.fail(
        `The extension's version is still ${built.version}. ${unshipped.join(' ')} Raise the version in ` +
          'package.json and record the new values in VERSION_RECORD (observed in Chrome for Testing 158, headless).'
      )
    }

    assert.deepEqual(
      { protocolRevision: built.protocolRevision, serviceWorker: built.serviceWorker, extensionVersion: built.version },
      VERSION_RECORD,
      `The built extension (version ${built.version}, protocol revision ${built.protocolRevision}, service worker ` +
        `${built.serviceWorker}) is not what VERSION_RECORD names. Record the current values, keeping a new revision ` +
        'or worker file on a version no earlier build carried: a restart can keep running the stored worker, which ' +
        'reloads the extension only when its folder holds another version.'
    )
  })
})

describe('[store] Store archive - manifest', () => {
  it("should keep the description within Chrome's limit", () => {
    // Act
    const { description } = SOURCE_MANIFEST

    // Assert
    assert.ok(typeof description === 'string' && description.length <= MANIFEST_DESCRIPTION_MAX_LENGTH)
  })

  it("should refuse a description longer than Chrome's limit", () => {
    // Arrange
    const source = { ...SOURCE_MANIFEST, description: 'x'.repeat(MANIFEST_DESCRIPTION_MAX_LENGTH + 1) }

    // Act + Assert
    assert.throws(() => builtManifest(source, { version: '1.2.3' }), {
      message: "The manifest's description has 133 characters, more than Chrome's 132",
    })
  })

  it('should refuse a source manifest that names a version of its own', () => {
    // Act + Assert
    assert.throws(() => builtManifest({ ...SOURCE_MANIFEST, version: '1.2.3' }, { version: '1.2.3' }), {
      name: 'ZodError',
    })
  })
})

describe('[store] Build output', () => {
  it('should hold no compiled module whose source is gone, so a deleted module neither ships nor runs as a spec', () => {
    // Act - pnpm test builds first, as every build does. The paths are relative to dist/, with the system's separator.
    const orphans = readdirSync(DIST_DIR, { recursive: true, encoding: 'utf8' })
      .filter((path) => !BUNDLED_DIRS.some((dir) => path === dir || path.startsWith(`${dir}${sep}`)))
      .filter((path) => COMPILED_SUFFIX.test(path))
      .filter((path) => !existsSync(join(SOURCE_DIR, path.replace(COMPILED_SUFFIX, '.ts'))))

    // Assert
    assert.deepEqual(orphans, [])
  })
})
