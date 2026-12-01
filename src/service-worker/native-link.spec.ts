import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import type { BridgeEvent } from '../protocol/events.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { slackEventKey } from '../protocol/slack.js'
import { FOLDER_CHECK_TIMEOUT_MS } from './folder-version.js'
import { openPendingQueue, PendingQueueWriter } from './pending-queue-writer.js'
import {
  BUILT_MANIFEST,
  chromeEvent,
  controlledRecordFactory,
  countedOpenFactory,
  emit,
  fakeFolder,
  fakeWebRequest,
  HOST_HELLO,
  type IChromeEvent,
  type IControlledRecord,
  type IFakeFolder,
  type IStalledOpen,
  seedReloadRecord,
  settled,
  stalledOpenFactory,
  storedReloadRecord,
  unhandledFailures,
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

// What the worker reports when its version check runs past the bound.
const CHECK_TIMED_OUT = `The service worker's version check did not finish within ${FOLDER_CHECK_TIMEOUT_MS} ms, so it went on without it`

const messageOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure))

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

// How a test sets a worker's IndexedDB up: what it puts there first, and the factory the worker opens it through.
interface IWorkerStorage {
  readonly arrange?: (factory: IDBFactory) => Promise<void>
  readonly opened?: (factory: IDBFactory) => IDBFactory
}

// A worker of the test's own on folder, whose pending queue already holds EVENT, and whose IndexedDB the test sets up.
// The worker is left with no listener attached when the test ends, so no redelivery timer outlives it.
const loadWorker = async (
  context: TestContext,
  folder: IFakeFolder,
  { arrange, opened }: IWorkerStorage = {}
): Promise<IFakeChrome> => {
  const factory = new IDBFactory()
  await arrange?.(factory)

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
  Object.defineProperty(globalThis, 'indexedDB', { value: opened?.(factory) ?? factory, configurable: true })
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
  it('should open its native port without reloading or opening its reload record when its folder holds the built manifest', async (context) => {
    // Arrange
    const watched: { record?: ReturnType<typeof countedOpenFactory> } = {}

    // Act - the built worker reads the built manifest: the version built into it is the manifest's
    const state = await loadWorker(context, fakeFolder(), {
      opened: (factory) => {
        watched.record = countedOpenFactory(factory)

        return watched.record.factory
      },
    })
    await until(() => state.ports.length > 0, 'The worker opened no native port')

    // Assert
    assert.deepEqual(
      [state.folder.reloads(), watched.record?.opens(), await storedReloadRecord(state.factory)],
      [0, 0, null]
    )
  })

  it('should reload once, remembering the folder version, and open no port when its folder holds another version', async (context) => {
    // Act
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST))
    await until(() => state.folder.reloads() > 0, 'The worker never reloaded')
    emit(state.onAlarm)
    await settled()

    // Assert
    assert.deepEqual(
      [state.folder.reloads(), await storedReloadRecord(state.factory), state.ports.length],
      [1, { id: 'reloaded-for', folderVersion: OTHER_VERSION }, 0]
    )
  })

  it('should open its native port without reloading again for a folder version a reload was attempted for, and report it', async (context) => {
    // Arrange - a reload for the folder's version was already attempted and left this worker running
    const reported = unhandledRejection(context)

    // Act
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST), {
      arrange: (factory) => seedReloadRecord(factory, { id: 'reloaded-for', folderVersion: OTHER_VERSION }),
    })
    const failure = await reported

    // Assert
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    assert.equal(state.folder.reloads(), 0)
    assert.ok(failure instanceof Error)
    assert.match(
      failure.message,
      /^The extension's folder holds version 99\.0\.0, for which an automatic reload was already attempted, but its service worker still runs 0\.2\.0\./u
    )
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
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST), {
      arrange: (factory) => seedReloadRecord(factory, { id: 'reloaded-for', folderVersion: 3 }),
    })
    const failure = await reported

    // Assert
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    assert.equal(state.folder.reloads(), 0)
    assert.ok(failure instanceof Error)
    assert.equal(failure.name, 'ZodError')
  })

  it('should abort a folder manifest fetch that never answers, open its native port at the bound and report it', async (context) => {
    // Arrange - fetch answers only with the abort of its signal
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const signals: AbortSignal[] = []
    context.mock.method(globalThis, 'fetch', (_input: unknown, init: RequestInit) => {
      const { signal } = init
      assert.ok(signal instanceof AbortSignal, 'The manifest fetch carries no signal')
      signals.push(signal)

      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason))
      })
    })
    const reported = unhandledRejection(context)
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST))
    await settled()
    const portsBefore = state.ports.length

    // Act
    context.mock.timers.tick(FOLDER_CHECK_TIMEOUT_MS)
    const failure = await reported

    // Assert
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    assert.deepEqual([portsBefore, signals.map(({ aborted }) => aborted), state.folder.reloads()], [0, [true], 0])
    assert.ok(failure instanceof Error)
    assert.match(failure.message, /^The service worker's version check did not finish within 10000 ms/u)
  })

  it('should open its native port at the bound when its reload record never opens, and close the late connection without reloading', async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const watched: { stalled?: IStalledOpen } = {}
    const reported = unhandledRejection(context)
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST), {
      opened: (factory) => {
        watched.stalled = stalledOpenFactory(factory)

        return watched.stalled.factory
      },
    })
    await until(() => watched.stalled?.opens() === 1, 'The worker never opened its reload record')

    // Act - the bound passes, then the open succeeds late
    context.mock.timers.tick(FOLDER_CHECK_TIMEOUT_MS)
    const failure = await reported
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    watched.stalled?.succeed()
    await settled()

    // Assert
    assert.deepEqual([state.folder.reloads(), watched.stalled?.closes()], [0, 1])
    assert.ok(failure instanceof Error)
    assert.match(failure.message, /^The service worker's version check did not finish within 10000 ms/u)
  })

  it('should open its native port when the open of its reload record is blocked, and close the late connection without reloading', async (context) => {
    // Arrange
    const watched: { stalled?: IStalledOpen } = {}
    const reported = unhandledRejection(context)
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST), {
      opened: (factory) => {
        watched.stalled = stalledOpenFactory(factory)

        return watched.stalled.factory
      },
    })
    await until(() => watched.stalled?.opens() === 1, 'The worker never opened its reload record')

    // Act - the open is blocked, then succeeds late
    watched.stalled?.block()
    const failure = await reported
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    watched.stalled?.succeed()
    await settled()

    // Assert
    assert.deepEqual([state.folder.reloads(), watched.stalled?.closes()], [0, 1])
    assert.ok(failure instanceof Error)
    assert.match(failure.message, /^Opening the reload record is blocked/u)
  })

  it('should abandon a claim whose record read is pending at the bound, open its native port and report only the timeout', async (context) => {
    // Arrange - the claim's read of the record never answers
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const failures = unhandledFailures(context)
    const watched: { record?: IControlledRecord } = {}
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST), {
      opened: (factory) => {
        watched.record = controlledRecordFactory(factory)

        return watched.record.factory
      },
    })
    await until(() => watched.record?.stage() === 'reading', 'The worker never read its reload record')

    // Act
    context.mock.timers.tick(FOLDER_CHECK_TIMEOUT_MS)
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    await until(() => watched.record?.closes() === 1, 'The worker never closed its reload record')
    await settled()
    await settled()
    await settled()

    // Assert - one abort, no reload, and the timeout is the only failure that escaped
    assert.deepEqual(
      [state.folder.reloads(), watched.record?.aborts(), failures.map(messageOf)],
      [0, 1, [CHECK_TIMED_OUT]]
    )
  })

  it('should abandon a claim whose commit completes after the bound, open its native port and report only the timeout', async (context) => {
    // Arrange - the claim read no record, decided to reload and is committing
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const failures = unhandledFailures(context)
    const watched: { record?: IControlledRecord } = {}
    const state = await loadWorker(context, fakeFolder(OTHER_MANIFEST), {
      opened: (factory) => {
        watched.record = controlledRecordFactory(factory)

        return watched.record.factory
      },
    })
    await until(() => watched.record?.stage() === 'reading', 'The worker never read its reload record')
    watched.record?.answerRead()
    await until(() => watched.record?.stage() === 'committing', 'The worker never recorded the folder version')

    // Act - the bound passes while the commit is pending, then the commit completes
    context.mock.timers.tick(FOLDER_CHECK_TIMEOUT_MS)
    await until(() => state.ports.length > 0, 'The worker opened no native port')
    watched.record?.commit()
    await until(() => watched.record?.closes() === 1, 'The worker never closed its reload record')
    await settled()
    await settled()

    // Assert - the late commit reloads nothing, and the timeout is the only failure that escaped
    assert.deepEqual([state.folder.reloads(), failures.map(messageOf)], [0, [CHECK_TIMED_OUT]])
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
