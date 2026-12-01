import { z } from 'zod'
import { chromeVersionProblem } from '../protocol/chrome-version.js'
import type { FolderVersionDecision } from './folder-version.js'

// The last folder version for which the service worker attempted an automatic reload (folder-version.ts), kept in
// IndexedDB in the extension's origin, so the same attempt is not repeated across starts. It has a database of its own,
// so the pending queue's schema and version (protocol pending-queue.ts) stay as they are. The record is read, the
// decision asked and the attempted version written in one readwrite transaction with durability strict, so two
// overlapping starts cannot both claim one attempt, and the reload that follows only once the transaction committed
// finds the record on disk. A check the worker abandoned (its signal aborted) acts no further: an open that succeeds
// late closes its connection, and a transaction still running aborts.
//
// The database is RELOAD_RECORD_DATABASE at RELOAD_RECORD_DATABASE_VERSION, created with one store,
// RELOAD_RECORD_STORE, keyPath RELOAD_RECORD_KEY_PATH, which holds at most one record, ReloadRecordSchema under
// RELOAD_RECORD_ID, absent until the first attempt.

export const RELOAD_RECORD_DATABASE = 'misha-reload-record'
export const RELOAD_RECORD_DATABASE_VERSION = 1
export const RELOAD_RECORD_STORE = 'reload-record'
export const RELOAD_RECORD_KEY_PATH = 'id'
export const RELOAD_RECORD_ID = 'reloaded-for'

// A stored version Chrome would refuse is an error, never the absent record: taking it for no attempt could repeat one.
const ReloadRecordSchema = z.strictObject({
  id: z.literal(RELOAD_RECORD_ID),
  folderVersion: z.string().superRefine((version, context) => {
    const problem = chromeVersionProblem(version)
    if (problem !== null) {
      context.addIssue({ code: 'custom', message: `The reload record's version ${problem}` })
    }
  }),
})

// Opens the database, or rejects when the open fails, is blocked by another connection, or signal aborts first. A
// connection that arrives after that is closed at once.
export const openReloadRecord = (factory: IDBFactory, signal: AbortSignal): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const opening = factory.open(RELOAD_RECORD_DATABASE, RELOAD_RECORD_DATABASE_VERSION)
    const state = { isSettled: false }

    const settle = (finish: () => void): void => {
      if (!state.isSettled) {
        state.isSettled = true
        signal.removeEventListener('abort', onAbort)
        finish()
      }
    }

    const onAbort = (): void => settle(() => reject(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })

    opening.onupgradeneeded = () => {
      opening.result.createObjectStore(RELOAD_RECORD_STORE, { keyPath: RELOAD_RECORD_KEY_PATH })
    }

    opening.onsuccess = () => {
      if (state.isSettled) {
        opening.result.close()
        return
      }

      settle(() => resolve(opening.result))
    }

    opening.onerror = () => settle(() => reject(opening.error ?? new Error('The reload record did not open')))
    opening.onblocked = () =>
      settle(() => reject(new Error('Opening the reload record is blocked by another connection to it')))
  })

// A read of the claim's transaction. A failed read leaves the transaction for the claim to abort.
const read = <TResult>(operation: IDBRequest<TResult>): Promise<TResult> =>
  new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result)

    operation.onerror = (event) => {
      event.preventDefault()
      reject(operation.error ?? new Error('A read of the reload record failed'))
    }
  })

// Asks decide about the last attempted folder version (null when none was) and records the version a reload decision
// names, in one readwrite transaction. It resolves with the decision once the transaction committed; a stored record
// Chrome's version rule refuses aborts the transaction and rejects with that error. An abort of signal aborts the
// transaction once and rejects with the signal's reason, also when the commit was already under way and completes; it
// always waits for the transaction to finish, so nothing of it is left to fail unseen.
export const decideInRecord = async (
  database: IDBDatabase,
  decide: (reloadedFor: string | null) => FolderVersionDecision,
  signal: AbortSignal
): Promise<FolderVersionDecision> => {
  signal.throwIfAborted()
  const transaction = database.transaction(RELOAD_RECORD_STORE, 'readwrite', { durability: 'strict' })
  const state = { isFinished: false, isAbortRequested: false }

  const completion = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => {
      state.isFinished = true
      resolve()
    }

    transaction.onabort = () => {
      state.isFinished = true
      reject(transaction.error ?? new Error('The reload record transaction aborted'))
    }
  })

  // IndexedDB refuses to abort a transaction that is committing or finished with InvalidStateError: such a transaction
  // ends by itself, and its completion says how.
  const abortOnce = (): void => {
    if (state.isFinished || state.isAbortRequested) {
      return
    }

    state.isAbortRequested = true

    try {
      transaction.abort()
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'InvalidStateError')) {
        throw error
      }
    }
  }

  signal.addEventListener('abort', abortOnce, { once: true })

  try {
    const store = transaction.objectStore(RELOAD_RECORD_STORE)
    const stored: unknown = await read(store.get(RELOAD_RECORD_ID))
    const decision = decide(stored === undefined ? null : ReloadRecordSchema.parse(stored).folderVersion)

    if (decision.kind === 'reload') {
      store.put({ id: RELOAD_RECORD_ID, folderVersion: decision.remember })
    }

    await completion
    signal.throwIfAborted()

    return decision
  } catch (error) {
    abortOnce()
    // The claim's own error, or the abandonment, says why; the abort that follows adds nothing.
    await completion.catch(() => undefined)
    throw signal.aborted ? signal.reason : error
  } finally {
    signal.removeEventListener('abort', abortOnce)
  }
}
