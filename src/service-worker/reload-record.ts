import { z } from 'zod'

// The folder version the service worker last reloaded the extension for (folder-version.ts), kept in IndexedDB in the
// extension's origin so it outlasts the reload and later browser starts. It has a database of its own, so the pending
// queue's schema and version (protocol pending-queue.ts) stay as they are. The worker reloads right after the write, so
// the write is one readwrite transaction with durability strict, and resolves only once it committed to disk.
//
// The database is RELOAD_RECORD_DATABASE at RELOAD_RECORD_DATABASE_VERSION, created with one store,
// RELOAD_RECORD_STORE, keyPath RELOAD_RECORD_KEY_PATH, which holds at most one record, ReloadRecordSchema under
// RELOAD_RECORD_ID, absent until the first reload.

export const RELOAD_RECORD_DATABASE = 'misha-reload-record'
export const RELOAD_RECORD_DATABASE_VERSION = 1
export const RELOAD_RECORD_STORE = 'reload-record'
export const RELOAD_RECORD_KEY_PATH = 'id'
export const RELOAD_RECORD_ID = 'reloaded-for'

const ReloadRecordSchema = z.strictObject({ id: z.literal(RELOAD_RECORD_ID), folderVersion: z.string() })

export const openReloadRecord = (factory: IDBFactory): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const opening = factory.open(RELOAD_RECORD_DATABASE, RELOAD_RECORD_DATABASE_VERSION)

    opening.onupgradeneeded = () => {
      opening.result.createObjectStore(RELOAD_RECORD_STORE, { keyPath: RELOAD_RECORD_KEY_PATH })
    }

    opening.onsuccess = () => resolve(opening.result)
    opening.onerror = () => reject(opening.error ?? new Error('The reload record did not open'))
  })

// Resolves once the transaction committed, and rejects when it aborted.
const committed = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error ?? new Error('A transaction of the reload record aborted'))
  })

// The folder version the worker last reloaded for, or null when it never did. A stored record that names none is an
// error: taking it for no reload could reload again for a version the worker already reloaded for.
export const readReloadedFor = async (factory: IDBFactory): Promise<string | null> => {
  const database = await openReloadRecord(factory)

  try {
    const transaction = database.transaction(RELOAD_RECORD_STORE, 'readonly')
    const reading = transaction.objectStore(RELOAD_RECORD_STORE).get(RELOAD_RECORD_ID)
    await committed(transaction)
    const record: unknown = reading.result

    return record === undefined ? null : ReloadRecordSchema.parse(record).folderVersion
  } finally {
    database.close()
  }
}

export const writeReloadedFor = async (factory: IDBFactory, folderVersion: string): Promise<void> => {
  const database = await openReloadRecord(factory)

  try {
    const transaction = database.transaction(RELOAD_RECORD_STORE, 'readwrite', { durability: 'strict' })
    transaction.objectStore(RELOAD_RECORD_STORE).put({ id: RELOAD_RECORD_ID, folderVersion })
    await committed(transaction)
  } finally {
    database.close()
  }
}
