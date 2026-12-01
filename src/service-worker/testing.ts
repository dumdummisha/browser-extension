import { readFileSync } from 'node:fs'
import type { TestContext } from 'node:test'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { openReloadRecord, RELOAD_RECORD_DATABASE, RELOAD_RECORD_ID, RELOAD_RECORD_STORE } from './reload-record.js'

// Spec helpers: the fake Chrome events a service worker listens on, the extension's folder its start reads, the host's
// hello, callers' deadlines, and waits for the promises that can move on.

type Listener = (...args: unknown[]) => unknown

// A Chrome event: the listeners the service worker added, which the fake Chrome calls as Chrome would.
export interface IChromeEvent {
  readonly listeners: Listener[]
  readonly addListener: (listener: Listener) => void
}

// The host's end of its hello, and the hello itself.
export const HOST_END = { role: 'host', protocolRevision: PROTOCOL_REVISION, componentVersion: '9.8.7' }
export const HOST_HELLO = { type: 'hello', ...HOST_END, browserApp: null }

// A caller's deadline that has not passed (2100-01-01) and one that has (2000-01-01).
export const LATER = 4_102_444_800_000
export const EARLIER = 946_684_800_000

export const chromeEvent = (): IChromeEvent => {
  const listeners: Listener[] = []

  return {
    listeners,
    addListener: (listener) => {
      listeners.push(listener)
    },
  }
}

export const emit = (event: IChromeEvent, ...args: unknown[]): void => {
  for (const listener of event.listeners) {
    listener(...args)
  }
}

// The chrome.webRequest events the service worker listens on.
export const fakeWebRequest = (): object => ({
  onBeforeRequest: chromeEvent(),
  onBeforeSendHeaders: chromeEvent(),
  onSendHeaders: chromeEvent(),
  onBeforeRedirect: chromeEvent(),
  onCompleted: chromeEvent(),
  onErrorOccurred: chromeEvent(),
})

// The built extension's manifest, which the worker a spec loads was built with.
export const BUILT_MANIFEST = readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8')

// The extension's folder as the service worker's start reads it (service-worker.ts checkFolderVersion): getURL answers
// the folder's manifest.json as a data URL, which fetch reads with no network, and reload counts the worker's reloads.
// The folder version it reloaded for goes to the IndexedDB the spec gives the worker (reload-record.ts).
export interface IFakeFolder {
  readonly getURL: (path: string) => string
  readonly reload: () => void
  readonly reloads: () => number
}

export const fakeFolder = (manifest = BUILT_MANIFEST): IFakeFolder => {
  let reloads = 0

  return {
    getURL: (path) => {
      if (path !== 'manifest.json') {
        throw new Error(`The test's folder holds no ${path}`)
      }

      return `data:application/json,${encodeURIComponent(manifest)}`
    },
    reload: () => {
      reloads += 1
    },
    reloads: () => reloads,
  }
}

const finished = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error ?? new Error('The transaction aborted'))
  })

// The reload record's one record as it is stored, or null when there is none.
export const storedReloadRecord = async (factory: IDBFactory): Promise<unknown> => {
  const database = await openReloadRecord(factory, new AbortController().signal)
  const transaction = database.transaction(RELOAD_RECORD_STORE, 'readonly')
  const reading = transaction.objectStore(RELOAD_RECORD_STORE).get(RELOAD_RECORD_ID)
  await finished(transaction)
  database.close()
  const record: unknown = reading.result

  return record ?? null
}

// Puts record into the reload record's store as it is, readable or not.
export const seedReloadRecord = async (factory: IDBFactory, record: unknown): Promise<void> => {
  const database = await openReloadRecord(factory, new AbortController().signal)
  const transaction = database.transaction(RELOAD_RECORD_STORE, 'readwrite')
  transaction.objectStore(RELOAD_RECORD_STORE).put(record)
  await finished(transaction)
  database.close()
}

// An IndexedDB that opens every database in inner, except the reload record's: that open stays pending until the test
// lets it succeed or blocks it, and the connection it then hands over counts its closes.
export interface IStalledOpen {
  readonly factory: IDBFactory
  readonly opens: () => number
  readonly succeed: () => void
  readonly block: () => void
  readonly closes: () => number
}

export const stalledOpenFactory = (inner: IDBFactory): IStalledOpen => {
  let opens = 0
  let closes = 0
  const request: Partial<Record<'onsuccess' | 'onblocked' | 'onerror' | 'onupgradeneeded', () => void>> & {
    result: { close: () => void }
  } = {
    result: {
      close: () => {
        closes += 1
      },
    },
  }

  const factory = {
    open: (name: string, version?: number) => {
      if (name !== RELOAD_RECORD_DATABASE) {
        return inner.open(name, version)
      }

      opens += 1

      return request
    },
  } as unknown as IDBFactory

  return {
    factory,
    opens: () => opens,
    succeed: () => request.onsuccess?.(),
    block: () => request.onblocked?.(),
    closes: () => closes,
  }
}

// An IndexedDB that opens every database in inner and counts the opens of the reload record's.
export const countedOpenFactory = (inner: IDBFactory): { factory: IDBFactory; opens: () => number } => {
  let opens = 0

  const factory = {
    open: (name: string, version?: number) => {
      if (name === RELOAD_RECORD_DATABASE) {
        opens += 1
      }

      return inner.open(name, version)
    },
  } as unknown as IDBFactory

  return { factory, opens: () => opens }
}

// An IndexedDB that opens every database in inner, except the reload record's, which opens at once to a database whose
// one transaction the test controls, as a claim (reload-record.ts decideInRecord) uses it: the record's read waits for
// answerRead, a put leaves the transaction committing until commit, and abort follows IndexedDB. An abort while a
// request is pending finishes the transaction at once, fails the request, then aborts the transaction, each in a later
// task; an abort of a transaction that is committing or finished throws InvalidStateError.
export interface IControlledRecord {
  readonly factory: IDBFactory
  readonly stage: () => 'none' | 'reading' | 'committing' | 'finished'
  readonly answerRead: () => void
  readonly commit: () => void
  readonly aborts: () => number
  readonly closes: () => number
}

type Handler = ((event?: { preventDefault: () => void }) => void) | null

export const controlledRecordFactory = (inner: IDBFactory): IControlledRecord => {
  const counts = { aborts: 0, closes: 0 }
  const state: { stage: 'none' | 'reading' | 'committing' | 'finished' } = { stage: 'none' }
  const read: { onsuccess: Handler; onerror: Handler; result: unknown; error: unknown } = {
    onsuccess: null,
    onerror: null,
    result: undefined,
    error: null,
  }
  const transaction: { oncomplete: Handler; onabort: Handler; error: unknown; [key: string]: unknown } = {
    oncomplete: null,
    onabort: null,
    error: null,
    objectStore: () => ({
      get: () => {
        state.stage = 'reading'

        return read
      },
      put: () => {
        state.stage = 'committing'
      },
    }),
    abort: () => {
      counts.aborts += 1
      if (state.stage === 'committing' || state.stage === 'finished') {
        throw new DOMException('The transaction is committing or finished', 'InvalidStateError')
      }

      state.stage = 'finished'
      const aborted = new DOMException('The transaction was aborted', 'AbortError')
      setImmediate(() => {
        read.error = aborted
        read.onerror?.({ preventDefault: () => undefined })
        setImmediate(() => {
          transaction.error = aborted
          transaction.onabort?.()
        })
      })
    },
  }
  const database = {
    transaction: () => transaction,
    close: () => {
      counts.closes += 1
    },
  }

  const factory = {
    open: (name: string, version?: number) => {
      if (name !== RELOAD_RECORD_DATABASE) {
        return inner.open(name, version)
      }

      const opening: { result: unknown; onsuccess: Handler } = { result: database, onsuccess: null }
      setImmediate(() => opening.onsuccess?.())

      return opening
    },
  } as unknown as IDBFactory

  return {
    factory,
    stage: () => state.stage,
    answerRead: () => read.onsuccess?.(),
    commit: () => {
      state.stage = 'finished'
      transaction.oncomplete?.()
    },
    aborts: () => counts.aborts,
    closes: () => counts.closes,
  }
}

// Takes the test runner's unhandled rejection and uncaught exception listeners off for the test, and collects every
// failure no handler took, in order, so a test can assert that nothing beyond what it expects escaped.
export const unhandledFailures = (context: TestContext): unknown[] => {
  const failures: unknown[] = []
  const collect = (failure: unknown): void => {
    failures.push(failure)
  }
  const rejections = process.listeners('unhandledRejection')
  const exceptions = process.listeners('uncaughtException')
  process.removeAllListeners('unhandledRejection')
  process.removeAllListeners('uncaughtException')
  process.on('unhandledRejection', collect)
  process.on('uncaughtException', collect)

  context.after(() => {
    process.removeAllListeners('unhandledRejection')
    process.removeAllListeners('uncaughtException')
    for (const listener of rejections) {
      process.on('unhandledRejection', listener)
    }

    for (const listener of exceptions) {
      process.on('uncaughtException', listener)
    }
  })

  return failures
}

// Takes the test runner's unhandled rejection listeners off for the test, and answers the first rejection no handler
// took: the worker throws what Chrome should list with the extension's errors that way, such as the tabs whose relay
// could not be attached at its start.
export const unhandledRejection = (context: TestContext): Promise<unknown> => {
  const runner = process.listeners('unhandledRejection')
  const { promise, resolve } = Promise.withResolvers<unknown>()
  process.removeAllListeners('unhandledRejection')
  process.on('unhandledRejection', resolve)

  context.after(() => {
    process.removeAllListeners('unhandledRejection')
    for (const listener of runner) {
      process.on('unhandledRejection', listener)
    }
  })

  return promise
}

// Lets the promises that can move on do so; setImmediate is not one of the mocked timers.
export const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// Moves the mocked clock on by ms, then lets the promises that can move on do so.
export const tick = async (context: TestContext, ms: number): Promise<void> => {
  context.mock.timers.tick(ms)
  await settled()
}
