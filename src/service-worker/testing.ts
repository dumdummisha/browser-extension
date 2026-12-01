import { readFileSync } from 'node:fs'
import type { TestContext } from 'node:test'
import { PROTOCOL_REVISION } from '../protocol/messages.js'

// Spec helpers: the fake Chrome events a service worker listens on, the extension's folder and storage its start reads,
// the host's hello, callers' deadlines, and waits for the promises that can move on.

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

// The extension's folder and storage as the service worker's start reads them (service-worker.ts checkFolderVersion):
// getURL answers the folder's manifest.json as a data URL, which fetch reads with no network, reload counts the
// worker's reloads, and storage.local keeps what the worker stores.
export interface IFakeFolder {
  readonly getURL: (path: string) => string
  readonly reload: () => void
  readonly storage: { readonly local: object }
  readonly stored: Record<string, unknown>
  readonly reloads: () => number
}

export const fakeFolder = (manifest = BUILT_MANIFEST, stored: Record<string, unknown> = {}): IFakeFolder => {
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
    storage: {
      local: {
        get: (key: string) => Promise.resolve(key in stored ? { [key]: stored[key] } : {}),
        set: (items: Record<string, unknown>) => {
          Object.assign(stored, items)

          return Promise.resolve()
        },
      },
    },
    stored,
    reloads: () => reloads,
  }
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
