import { z } from 'zod'
import { chromeVersionProblem } from '../protocol/chrome-version.js'

// Whether the service worker reloads the extension when it starts (service-worker.ts checkFolderVersion). After a
// browser restart, Chromium can run the worker script it stored at registration rather than the one now in the
// extension's folder: in Chrome for Testing 158, headless, a changed manifest version did not replace the stored worker,
// and the extension's own reload did. So the worker compares the version the build compiled into it with the version in
// its folder's manifest.json, and on a difference reloads the extension. Its reload record (reload-record.ts) keeps the
// last folder version for which an automatic reload was attempted, so the same attempt is not repeated across starts.
// The record commits before the reload, so an attempt that a crash interrupts is not retried: that needs the Reload
// button. A prototype of this check, which kept its record in chrome.storage.local, was observed in the same browser:
// the new worker's code ran 10 to 12 ms after the reload, and over six starts it attempted one reload.

// How long the start's version check may take before the worker abandons it and opens the bridge without it. A
// resource bound chosen between two limits: far above the check's measured time (1 to 10 ms from a stale worker's start
// to its reload, measured on the prototype in Chrome for Testing 158), and below the 30 seconds of inactivity after which
// Chrome ends an extension service worker
// (https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle, "Idle and shutdown"),
// leaving room for the native connection within that lifetime.
export const FOLDER_CHECK_TIMEOUT_MS = 10_000

// The folder's manifest.json as the worker read it: its version, or why it could not be read.
export type FolderManifestRead =
  | { readonly kind: 'read'; readonly version: string }
  | { readonly kind: 'failed'; readonly reason: string }

const FolderManifestSchema = z.looseObject({ version: z.string() })

// The folder's manifest.json, parsed, as the worker reads it. A version Chrome would refuse is no version to reload for:
// the folder could not be read.
export const folderManifestRead = (manifest: unknown): FolderManifestRead => {
  const parsed = FolderManifestSchema.safeParse(manifest)
  if (!parsed.success) {
    return { kind: 'failed', reason: z.prettifyError(parsed.error) }
  }

  const problem = chromeVersionProblem(parsed.data.version)

  return problem === null
    ? { kind: 'read', version: parsed.data.version }
    : { kind: 'failed', reason: `The folder manifest's version ${problem}` }
}

// What the worker does: go on (current), reload after recording the folder version (reload), or go on and report that a
// reload for this folder version was already attempted (reloaded-before), or that the folder manifest could not be read
// (unreadable). Only reload changes anything.
export type FolderVersionDecision =
  | { readonly kind: 'current' }
  | { readonly kind: 'reload'; readonly remember: string }
  | { readonly kind: 'reloaded-before'; readonly folderVersion: string }
  | { readonly kind: 'unreadable'; readonly reason: string }

// compiledVersion is the version built into the worker, and reloadedFor the last folder version for which a reload was
// attempted, or null when none was.
export const folderVersionDecision = (
  compiledVersion: string,
  folder: FolderManifestRead,
  reloadedFor: string | null
): FolderVersionDecision => {
  if (folder.kind === 'failed') {
    return { kind: 'unreadable', reason: folder.reason }
  }

  if (folder.version === compiledVersion) {
    return { kind: 'current' }
  }

  if (folder.version === reloadedFor) {
    return { kind: 'reloaded-before', folderVersion: folder.version }
  }

  return { kind: 'reload', remember: folder.version }
}
