import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { folderVersionDecision } from './folder-version.js'
import { decideInRecord, openReloadRecord } from './reload-record.js'
import {
  controlledRecordFactory,
  seedReloadRecord,
  settled,
  stalledOpenFactory,
  storedReloadRecord,
} from './testing.js'

const COMPILED = '0.2.0'
const FOLDER = { kind: 'read', version: '0.3.0' } as const

// The decision the service worker asks the record for: its compiled version against the folder's.
const decideFolder = (reloadedFor: string | null): ReturnType<typeof folderVersionDecision> =>
  folderVersionDecision(COMPILED, FOLDER, reloadedFor)

const unaborted = (): AbortSignal => new AbortController().signal

describe('[service-worker] Reload record - claim', () => {
  it('should store the folder version of a reload decision in the transaction that asked', async () => {
    // Arrange
    const factory = new IDBFactory()
    const database = await openReloadRecord(factory, unaborted())

    // Act
    const decision = await decideInRecord(database, decideFolder, unaborted())
    database.close()

    // Assert
    assert.deepEqual(
      [decision, await storedReloadRecord(factory)],
      [
        { kind: 'reload', remember: '0.3.0' },
        { id: 'reloaded-for', folderVersion: '0.3.0' },
      ]
    )
  })

  it('should let only one of two overlapping starts claim the reload for a folder version', async () => {
    // Arrange - two connections, as two starts of the worker would hold
    const factory = new IDBFactory()
    const [first, second] = await Promise.all([
      openReloadRecord(factory, unaborted()),
      openReloadRecord(factory, unaborted()),
    ])

    // Act
    const decisions = await Promise.all([
      decideInRecord(first, decideFolder, unaborted()),
      decideInRecord(second, decideFolder, unaborted()),
    ])
    first.close()
    second.close()

    // Assert
    assert.deepEqual(decisions.map(({ kind }) => kind).toSorted(), ['reload', 'reloaded-before'])
  })

  it('should refuse a stored record whose version Chrome would refuse, and store nothing', async () => {
    for (const folderVersion of ['', 'not-a-version']) {
      // Arrange
      const factory = new IDBFactory()
      await seedReloadRecord(factory, { id: 'reloaded-for', folderVersion })
      const database = await openReloadRecord(factory, unaborted())

      // Act + Assert
      await assert.rejects(decideInRecord(database, decideFolder, unaborted()), { name: 'ZodError' })
      database.close()
      assert.deepEqual(await storedReloadRecord(factory), { id: 'reloaded-for', folderVersion })
    }
  })

  it('should store nothing for a claim whose signal was aborted', async () => {
    // Arrange
    const factory = new IDBFactory()
    const database = await openReloadRecord(factory, unaborted())
    const check = new AbortController()
    check.abort(new Error('The check was abandoned'))

    // Act + Assert
    await assert.rejects(decideInRecord(database, decideFolder, check.signal), { message: 'The check was abandoned' })
    database.close()
    assert.equal(await storedReloadRecord(factory), null)
  })
})

describe('[service-worker] Reload record - cancellation', () => {
  it('should abort a claim whose read is pending once, and reject with the abandonment', async () => {
    // Arrange
    const record = controlledRecordFactory(new IDBFactory())
    const database = await openReloadRecord(record.factory, unaborted())
    const check = new AbortController()
    const claim = decideInRecord(database, decideFolder, check.signal)
    await settled()

    // Act
    check.abort(new Error('The check was abandoned'))

    // Assert
    await assert.rejects(claim, { message: 'The check was abandoned' })
    assert.deepEqual([record.stage(), record.aborts()], ['finished', 1])
  })

  it('should reject with the abandonment when the commit under way completes after it', async () => {
    // Arrange - the claim read no record, decided to reload and is committing
    const record = controlledRecordFactory(new IDBFactory())
    const database = await openReloadRecord(record.factory, unaborted())
    const check = new AbortController()
    const claim = decideInRecord(database, decideFolder, check.signal)
    await settled()
    record.answerRead()
    await settled()
    assert.equal(record.stage(), 'committing')

    // Act - IndexedDB refuses the abort, then the commit completes
    check.abort(new Error('The check was abandoned'))
    record.commit()

    // Assert
    await assert.rejects(claim, { message: 'The check was abandoned' })
    assert.equal(record.aborts(), 1)
  })
})

describe('[service-worker] Reload record - open', () => {
  it('should give an open that never ends up once its signal aborts, and close the connection that comes late', async () => {
    // Arrange
    const stalled = stalledOpenFactory(new IDBFactory())
    const check = new AbortController()
    const opening = openReloadRecord(stalled.factory, check.signal)

    // Act
    check.abort(new Error('The check was abandoned'))
    await assert.rejects(opening, { message: 'The check was abandoned' })
    stalled.succeed()

    // Assert
    assert.equal(stalled.closes(), 1)
  })

  it('should give a blocked open up, and close the connection that comes late', async () => {
    // Arrange
    const stalled = stalledOpenFactory(new IDBFactory())
    const opening = openReloadRecord(stalled.factory, unaborted())

    // Act
    stalled.block()
    await assert.rejects(opening, { message: /^Opening the reload record is blocked/u })
    stalled.succeed()

    // Assert
    assert.equal(stalled.closes(), 1)
  })
})
