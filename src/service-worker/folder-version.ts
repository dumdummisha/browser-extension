// Whether the service worker reloads the extension when it starts (service-worker.ts checkFolderVersion). After a
// browser restart, Chromium can run the worker script it stored at registration rather than the one now in the
// extension's folder: in Chrome for Testing 158, headless, a changed manifest version did not replace the stored worker,
// and the extension's own reload did. So the worker compares the version the build compiled into it with the version in
// its folder's manifest.json, and on a difference reloads the extension. It does that once per folder version: it
// remembers the version it reloaded for (reload-record.ts), so a reload that left the same code running cannot loop. In
// the same browser the new files ran about 10 ms after the stale worker started, after a browser restart and after a
// worker start in a running browser alike, and over six starts it reloaded once.

// The folder's manifest.json as the worker read it: its version, or why it could not be read.
export type FolderManifestRead =
  | { readonly kind: 'read'; readonly version: string }
  | { readonly kind: 'failed'; readonly reason: string }

// What the worker does: go on (current), reload after remembering the folder version (reload), or go on and report
// that a reload for this folder version already ran and left this code running (reloaded-before), or that the folder
// manifest could not be read (unreadable). Only reload changes anything.
export type FolderVersionDecision =
  | { readonly kind: 'current' }
  | { readonly kind: 'reload'; readonly remember: string }
  | { readonly kind: 'reloaded-before'; readonly folderVersion: string }
  | { readonly kind: 'unreadable'; readonly reason: string }

// compiledVersion is the version built into the worker, and reloadedFor the folder version it last reloaded for, or
// null when it never did.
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
