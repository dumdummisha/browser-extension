import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import {
  openReloadRecord,
  readReloadedFor,
  RELOAD_RECORD_ID,
  RELOAD_RECORD_STORE,
  writeReloadedFor,
} from './reload-record.js'

// Puts record into the reload record's store as it is, readable or not.
const seed = async (factory: IDBFactory, record: unknown): Promise<void> => {
  const database = await openReloadRecord(factory)
  const transaction = database.transaction(RELOAD_RECORD_STORE, 'readwrite')
  transaction.objectStore(RELOAD_RECORD_STORE).put(record)

  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error ?? new Error('The transaction aborted'))
  })
  database.close()
}

describe('[service-worker] Reload record', () => {
  it('should read no folder version before the worker reloaded for one', async () => {
    // Act
    const reloadedFor = await readReloadedFor(new IDBFactory())

    // Assert
    assert.equal(reloadedFor, null)
  })

  it('should read the folder version written last', async () => {
    // Arrange
    const factory = new IDBFactory()
    await writeReloadedFor(factory, '0.3.0')

    // Act
    await writeReloadedFor(factory, '0.4.0')
    const reloadedFor = await readReloadedFor(factory)

    // Assert
    assert.equal(reloadedFor, '0.4.0')
  })

  it('should refuse a stored record that names no folder version', async () => {
    // Arrange
    const factory = new IDBFactory()
    await seed(factory, { id: RELOAD_RECORD_ID, folderVersion: 3 })

    // Act + Assert
    await assert.rejects(readReloadedFor(factory), { name: 'ZodError' })
  })
})
