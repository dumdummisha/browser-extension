import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import type { BridgeEvent } from '../protocol/events.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { slackEventKey } from '../protocol/slack.js'
import { openPendingQueue, PendingQueueWriter } from './pending-queue-writer.js'
import {
  openReloadRecord,
  readReloadedFor,
  RELOAD_RECORD_ID,
  RELOAD_RECORD_STORE,
  writeReloadedFor,
} from './reload-record.js'
import {
  BUILT_MANIFEST,
  chromeEvent,
  emit,
  fakeFolder,
  fakeWebRequest,
  HOST_HELLO,
  type IChromeEvent,
  type IFakeFolder,
  settled,
  unhandledRejection,
} from './testing.js'

// The service worker's native link: the version check its start makes before it opens one, and the races of its
// asynchronous status work, where the status snapshot a listener waits for is held by the test, and the link turns
// incompatible or is replaced while it waits.

// One native port the worker opened: what the host sends it, and every frame the worker posted on it.
interface IFakePort {
  readonly onMessage: IChromeEvent
  readonly onDisconnect: IChromeEvent
  readonly posted: unknown[]
}

// The fake Chrome of one worker: its ports in the order it opened them, its reconnect alarm, the answer of tabs.query,
// which the status snapshot waits for, the extension's folder its start reads, and its IndexedDB.
interface IFakeChrome {
  readonly ports: IFakePort[]
  readonly onAlarm: IChromeEvent
  readonly folder: IFakeFolder
  readonly factory: IDBFactory
  tabsAnswer: () => Promise<unknown[]>
}

const ACCOUNT = { teamId: 'T0EXAMPLE1', userId: 'U0EXAMPLE1' }
const FRAME = { type: 'message', channel: 'D0EXAMPLE1', ts: '1700000001.000100', text: 'hello' } as const
const EVENT: BridgeEvent = { type: 'event', id: slackEventKey(ACCOUNT, FRAME), account: ACCOUNT, frame: FRAME }
const EXTENSION_VERSION = '1.2.3'

const EXTENSION_HELLO = {
  type: 'hello',
  role: 'extension',
  protocolRevision: PROTOCOL_REVISION,
  componentVersion: EXTENSION_VERSION,
}

// The built manifest with another version, as in a folder an update replaced while the worker was stored.
const OTHER_VERSION = '99.0.0'
const OTHER_MANIFEST = JSON.stringify({ ...JSON.parse(BUILT_MANIFEST), version: OTHER_VERSION })

let workers = 0

// Waits for the condition, and fails with message when it never holds.
const until = async (condition: () => boolean, message: string): Promise<void> => {
  for (let step = 0; step < 50 && !condition(); step += 1) {
    await settled()
  }

  assert.ok(condition(), message)
}

// Waits for the port to have posted at least count frames, and fails with what it posted when it never does.
const untilPosted = async (port: IFakePort, count: number): Promise<void> => {
  for (let step = 0; step < 50 && port.posted.length < count; step += 1) {
    await settled()
  }

  assert.ok(port.posted.length >= count, `The port posted ${JSON.stringify(port.posted)}`)
}

// A listener's link gets the extension's hello, its status, then the pending event; a status push the queue's health
// changes may follow, and nothing else.
const assertListenedOn = (port: IFakePort): void => {
  const [hello, status, event, ...later] = typesOf(port)
  assert.deepEqual([hello, status, event], ['hello', 'status', 'event'])
  assert.deepEqual(port.posted[2], EVENT)

  assert.ok(
    later.every((type) => type === 'status'),
    `The port posted ${JSON.stringify(port.posted)}`
  )
}

const fakeChrome = (state: IFakeChrome): object => ({
  runtime: {
    connectNative: () => {
      const port: IFakePort = { onMessage: chromeEvent(), onDisconnect: chromeEvent(), posted: [] }
      state.ports.push(port)

      return {
        onMessage: port.onMessage,
        onDisconnect: port.onDisconnect,
        postMessage: (frame: unknown) => port.posted.push(frame),
      }
    },
    onMessage: chromeEvent(),
    getManifest: () => ({ name: 'Misha Browser', version: EXTENSION_VERSION }),
    getURL: state.folder.getURL,
    reload: state.folder.reload,
  },
  action: { setBadgeText: () => Promise.resolve(), setTitle: () => Promise.resolve() },
  tabs: {
    query: () => state.tabsAnswer(),
    sendMessage: () => Promise.reject(new Error('No tab in this test has a relay')),
    onRemoved: chromeEvent(),
    onUpdated: chromeEvent(),
  },
  scripting: { executeScript: () => Promise.reject(new Error('No tab in this test runs a script')) },
  webRequest: fakeWebRequest(),
  alarms: { create: () => Promise.resolve(), onAlarm: state.onAlarm },
})

// A worker of the test's own on folder, whose pending queue already holds EVENT, and whose IndexedDB holds what
// arrange puts there. The worker is left with no listener attached when the test ends, so no redelivery timer outlives
// it.
const loadWorker = async (
  context: TestContext,
  folder: IFakeFolder,
  arrange: (factory: IDBFactory) => Promise<void> = () => Promise.resolve()
): Promise<IFakeChrome> => {
  const factory = new IDBFactory()
  await arrange(factory)

  const seeding = new PendingQueueWriter(() => openPendingQueue(factory), {
    onRestored: () => undefined,
    onHealthChange: () => undefined,
  })

  await seeding.recover()
  assert.equal(await seeding.admit(EVENT), 'stored')

  const state: IFakeChrome = {
    ports: [],
    onAlarm: chromeEvent(),
    folder,
    factory,
    tabsAnswer: () => Promise.resolve([]),
  }
  Object.defineProperty(globalThis, 'indexedDB', { value: factory, configurable: true })
  Object.defineProperty(globalThis, 'chrome', { value: fakeChrome(state), configurable: true })
  workers += 1
  await import(`../extension/service-worker.js?native-link=${workers}`)

  context.after(() => {
    for (const port of state.ports) {
      emit(port.onDisconnect)
    }
  })

  return state
}

// A worker of the test's own on the built extension's folder, with its first native port open.
const startWorker = async (context: TestContext): Promise<IFakeChrome> => {
  const state = await loadWorker(context, fakeFolder())
  await until(() => state.ports.length > 0, 'The worker opened no native port')

  return state
}

const portAt = (state: IFakeChrome, index: number): IFakePort => {
  const port = state.ports[index]
  assert.ok(port !== undefined, `The worker opened no port ${index + 1}`)

  return port
}

const typesOf = (port: IFakePort): unknown[] =>
  port.posted.map((frame) => (typeof frame === 'object' && frame !== null && 'type' in frame ? frame.type : frame))

// Holds the answer of tabs.query, and so the status snapshot: queried resolves once the snapshot waits on it, and
// release lets it go on.
const holdSnapshot = (state: IFakeChrome): { readonly queried: Promise<void>; readonly release: () => void } => {
  const held = Promise.withResolvers<unknown[]>()
  const queried = Promise.withResolvers<undefined>()

  state.tabsAnswer = () => {
    queried.resolve(undefined)

    return held.promise
  }

  return {
    queried: queried.promise,
    release: () => {
      held.resolve([])
    },
  }
}

describe('[service-worker] Native link - version check at start', () => {
  it('should open its native port without reloading when its folder holds the built manifest', async (context) => {
    // Act - the built worker reads the built manifest: the version built into it is the manifest's
    const state = await loadWorker(context, fakeFolder())
    await until(() => state.ports.length > 0, 'The worker opened no native port')

    // Assert
    assert.deepEqual([state.folder.reloads(), await readReloadedFor(state.factory)], [0, null])
  })

  it('should reload once, remembering the folder version, and open no port when its folder holds another version', async (context) => {
    // Act
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST))
    await until(() => state.folder.reloads() > 0, 'The worker never reloaded')
    emit(state.onAlarm)
    await settled()

    // Assert
    assert.deepEqual(
      [state.folder.reloads(), await readReloadedFor(state.factory), state.ports.length],
      [1, OTHER_VERSION, 0]
    )
  })

  it('should open its native port without reloading again for a folder version it reloaded for, and report it', async (context) => {
    // Arrange - a reload for the folder's version already ran and left this worker running
    const reported = unhandledRejection(context)

    // Act
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST), (factory) =>
      writeReloadedFor(factory, OTHER_VERSION)
    )
    const failure = await reported

    // Assert
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    assert.equal(state.folder.reloads(), 0)
    assert.ok(failure instanceof Error)
    assert.match(failure.message, /^The extension's folder holds version 99\.0\.0, but its service worker still runs /u)
  })

  it('should open its native port without reloading when its folder manifest cannot be read, and report it', async (context) => {
    // Arrange
    const reported = unhandledRejection(context)

    // Act
    const state = await loadWorker(context, fakeFolder('not a manifest'))
    const failure = await reported

    // Assert
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    assert.equal(state.folder.reloads(), 0)
    assert.ok(failure instanceof Error)
    assert.match(failure.message, /^The service worker could not read its folder's manifest\.json/u)
  })

  it('should open its native port without reloading when its reload record cannot be read, and report it', async (context) => {
    // Arrange - the folder holds another version, and the stored record names none
    const reported = unhandledRejection(context)

    // Act
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST), async (factory) => {
      const database = await openReloadRecord(factory)
      const transaction = database.transaction(RELOAD_RECORD_STORE, 'readwrite')
      transaction.objectStore(RELOAD_RECORD_STORE).put({ id: RELOAD_RECORD_ID, folderVersion: 3 })
      await new Promise((resolve) => {
        transaction.oncomplete = resolve
      })
      database.close()
    })
    const failure = await reported

    // Assert
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    assert.equal(state.folder.reloads(), 0)
    assert.ok(failure instanceof Error)
    assert.equal(failure.name, 'ZodError')
  })
})

describe('[service-worker] Native link - listener races', () => {
  it('should send no status or event on a link that turns incompatible while its snapshot is taken, and keep the event', async (context) => {
    // Arrange - a ready link whose listener waits for its status snapshot
    const state = await startWorker(context)
    const first = portAt(state, 0)
    emit(first.onMessage, HOST_HELLO)
    const snapshot = holdSnapshot(state)
    emit(first.onMessage, { type: 'listener' })
    await snapshot.queried

    // Act - the host says hello again, then the snapshot comes
    emit(first.onMessage, HOST_HELLO)
    snapshot.release()
    await settled()
    await settled()

    // Assert - only the handshake frames went out; a fresh compatible link gets the status and the stored event
    assert.deepEqual(first.posted[0], EXTENSION_HELLO)
    assert.deepEqual(typesOf(first), ['hello', 'bridge-incompatible'])

    emit(first.onDisconnect)
    emit(state.onAlarm)
    const second = portAt(state, 1)
    emit(second.onMessage, HOST_HELLO)
    emit(second.onMessage, { type: 'listener' })
    await untilPosted(second, 3)

    assertListenedOn(second)
  })

  it('should send nothing on a new link before its hello when the old link went while its snapshot was taken', async (context) => {
    // Arrange - a ready link whose listener waits for its status snapshot
    const state = await startWorker(context)
    const first = portAt(state, 0)
    emit(first.onMessage, HOST_HELLO)
    const snapshot = holdSnapshot(state)
    emit(first.onMessage, { type: 'listener' })
    await snapshot.queried

    // Act - the port drops, the alarm opens a new one, then the snapshot comes before the new host's hello
    emit(first.onDisconnect)
    emit(state.onAlarm)
    const second = portAt(state, 1)
    snapshot.release()
    await settled()
    await settled()
    const beforeHello = typesOf(second)
    emit(second.onMessage, HOST_HELLO)
    await settled()
    const afterHello = typesOf(second)
    emit(second.onMessage, { type: 'listener' })
    await untilPosted(second, 3)

    // Assert - nothing went out on the old link after its listener, and the new one forwards only once it listens
    assert.deepEqual(typesOf(first), ['hello'])
    assert.deepEqual([beforeHello, afterHello], [['hello'], ['hello']])
    assertListenedOn(second)
  })
})
