import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import {
  isAnsweredBySlack,
  isNothingSent,
  runSlackPageCommand,
  type SlackPageCommand,
  type SlackPageResult,
  SlackPageResultSchema,
} from './slack-page.js'
import { EARLIER, LATER } from './testing.js'

const ACCOUNT = { teamId: 'T0EXAMPLE1', userId: 'U0EXAMPLE1' }
const TOKEN = 'xoxc-0000-example'

// The query the service worker sends for the workspace's API, as the page's observer kept it (borrowed-query.ts
// borrowedQueryString).
const CLIENT_QUERY =
  '_x_id=0f1e2d3c-1794900000.100&_x_csid=example-csid&slack_route=T0EXAMPLE1&_x_version_ts=1794800000&_x_gantry=true&fp=7a&_x_num_retries=0'

const CALL: Extract<SlackPageCommand, { kind: 'call' }> = {
  kind: 'call',
  account: ACCOUNT,
  method: 'auth.test',
  params: {},
  queries: { 'https://example.slack.com': CLIENT_QUERY },
  deadline: LATER,
}

// A file's download and a one-chunk upload, which Slack's client sends without _x_csid.
const DOWNLOAD: Extract<SlackPageCommand, { kind: 'download' }> = {
  kind: 'download',
  account: ACCOUNT,
  url: 'https://files.slack.com/files-pri/T0EXAMPLE1-F0EXAMPLE1/a.txt',
  deadline: LATER,
}

const SMALL_UPLOAD: Extract<SlackPageCommand, { kind: 'upload' }> = {
  kind: 'upload',
  account: ACCOUNT,
  uploadUrl: 'https://files.slack.com/upload/v1/example-grant',
  filename: 'a.txt',
  chunks: [Buffer.from('made-up').toString('base64')],
  deadline: LATER,
}

const savedConfig = (url: string, team: Readonly<Record<string, string>> = {}): string =>
  JSON.stringify({ teams: { T0EXAMPLE1: { user_id: 'U0EXAMPLE1', name: 'Example', token: TOKEN, url, ...team } } })

// The Slack page the command runs in: the workspace's client, with what savedState answers as its saved client state,
// and the page's other localStorage entries in the map it answers. setItem writes into that map, so a case sees any
// call of it, and the storage object is frozen, so a write by property assignment throws.
const openSlackPage = (
  context: TestContext,
  savedState: () => string | null,
  pathname = '/client/T0EXAMPLE1/C0EXAMPLE1'
): Map<string, string> => {
  const stored = new Map<string, string>()

  const page = {
    location: { pathname },
    localStorage: Object.freeze({
      getItem: (key: string) => (key === 'localConfig_v2' ? savedState() : (stored.get(key) ?? null)),
      setItem: (key: string, value: string) => {
        stored.set(key, value)
      },
    }),
  }

  const saved = Object.keys(page).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)

  for (const [name, value] of Object.entries(page)) {
    Object.defineProperty(globalThis, name, { value, configurable: true })
  }

  context.after(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) {
        Reflect.deleteProperty(globalThis, name)
      } else {
        Object.defineProperty(globalThis, name, descriptor)
      }
    }
  })

  return stored
}

describe('[service-worker] Slack page - where the token goes', () => {
  it("should post the token to the workspace's API on its Slack host, with cookies and no redirect", async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))

    const fetched = context.mock.method(globalThis, 'fetch', () =>
      Promise.resolve(Response.json({ ok: true, user_id: 'U0EXAMPLE1' }))
    )

    // Act
    const result = await runSlackPageCommand(CALL)

    // Assert
    assert.deepEqual(result, { kind: 'answer', answer: { ok: true, user_id: 'U0EXAMPLE1' } })

    const [url, init] = fetched.mock.calls[0]?.arguments ?? []
    const body = init?.body instanceof FormData ? init.body : new FormData()

    assert.deepEqual(
      [String(url).split('?')[0], init?.credentials, init?.redirect, body.get('token')],
      ['https://example.slack.com/api/auth.test', 'include', 'error', TOKEN]
    )
  })

  it("should call as Slack's client does: with the query borrowed for the workspace's API, and a multipart body", async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))
    const queries = { 'https://other.slack.com': 'slack_route=T0OTHER001', ...CALL.queries }

    // Act
    await runSlackPageCommand({ ...CALL, method: 'conversations.info', params: { channel: 'D0EXAMPLE1' }, queries })

    // Assert
    const [url, init] = fetched.mock.calls[0]?.arguments ?? []

    assert.equal(
      String(url),
      `https://example.slack.com/api/conversations.info?${CLIENT_QUERY.replace('_x_csid=example-csid&', '')}`
    )

    assert.ok(init?.body instanceof FormData)
    assert.deepEqual(Object.fromEntries(init.body.entries()), {
      channel: 'D0EXAMPLE1',
      token: TOKEN,
      _x_mode: 'online',
      _x_sonic: 'true',
      _x_app_name: 'client',
    })
  })

  it("should answer a failure code, sending nothing, when no query was borrowed for the workspace's API", async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    const result = await runSlackPageCommand({ ...CALL, queries: { 'https://other.slack.com': CLIENT_QUERY } })

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'no-client-query', status: null })
    assert.equal(fetched.mock.callCount(), 0)
  })

  it('should refuse a saved API address that is not plain https on a Slack host, sending nothing', async (context) => {
    // Arrange
    const addresses = [
      'https://attacker.example/',
      'https://example.slack.com.attacker.example/',
      'http://example.slack.com/',
      'https://user:secret@example.slack.com/',
      'https://example.slack.com:8443/',
      'not an address',
    ]

    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    const results: SlackPageResult[] = []

    for (const address of addresses) {
      openSlackPage(context, () => savedConfig(address))
      results.push(await runSlackPageCommand(CALL))
    }

    // Assert
    assert.deepEqual(
      results,
      addresses.map(() => ({ kind: 'failed', failure: 'no-api-address', status: null }))
    )

    assert.equal(fetched.mock.callCount(), 0)
  })
})

// Chrome (from 140, the manifest's minimum) decodes base64 with Uint8Array.fromBase64, which Node 24 lacks; the page
// gets it for the test, from Buffer.
const decodeBase64InPage = (context: TestContext): void => {
  Object.defineProperty(Uint8Array, 'fromBase64', {
    value: (text: string) => new Uint8Array(Buffer.from(text, 'base64')),
    configurable: true,
  })

  context.after(() => Reflect.deleteProperty(Uint8Array, 'fromBase64'))
}

// The time the activity-session cases run at (2026-11-17), and the localStorage key of the workspace's sessions.
const NOW = 1_794_900_000_000
const SESSIONS_KEY = 'activitySession_T0EXAMPLE1'
// Slack's client's limit: a session is active for 60 s after its last activity.
const ACTIVE_MS = 60_000

// A session as Slack's client stores it.
const storedSession = (
  id: string,
  startTime: number,
  lastActivity: number,
  fields: Record<string, unknown> = {}
): Record<string, unknown> & { readonly id: string } => ({
  id,
  startTime,
  lastActivity,
  lastLogged: null,
  definitionVersion: 1,
  ...fields,
})

const queryOf = (fetched: { mock: { calls: { arguments: unknown[] }[] } }): string =>
  new URL(String(fetched.mock.calls[0]?.arguments[0])).search.slice(1)

const sessionIdsOf = (fetched: { mock: { calls: { arguments: unknown[] }[] } }): (string | null)[] =>
  fetched.mock.calls.map((call) => new URL(String(call.arguments[0])).searchParams.get('_x_csid'))

describe('[service-worker] Slack page - activity session', () => {
  it("should send the client's active session id in place of the borrowed _x_csid, leaving the stored entry as it was", async (context) => {
    // Arrange
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const active = storedSession('Sactive0001', NOW - 300_000, NOW - ACTIVE_MS + 1)
    const entry = JSON.stringify({ [active.id]: active })
    stored.set(SESSIONS_KEY, entry)
    const writes = context.mock.method(stored, 'set')
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    await runSlackPageCommand(CALL)

    // Assert
    assert.equal(queryOf(fetched), CLIENT_QUERY.replace('example-csid', 'Sactive0001'))
    assert.deepEqual([stored.get(SESSIONS_KEY), writes.mock.callCount()], [entry, 0])
  })

  it('should send no _x_csid, borrowed or its own, and write nothing, while no session is active', async (context) => {
    // Arrange - none stored, then only sessions that expired, ended or are days old
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const expired = storedSession('Sexpired001', NOW - 600_000, NOW - ACTIVE_MS, { lastLogged: NOW - 120_000 })
    const ended = storedSession('Sended00001', NOW - 30_000, NOW - 1_000, { ended: true })
    const stale = storedSession('Sstale00001', 1, 1)
    const entry = JSON.stringify(Object.fromEntries([expired, ended, stale].map((session) => [session.id, session])))
    const writes = context.mock.method(stored, 'set')
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    await runSlackPageCommand(CALL)
    const keysWithNone = [...stored.keys()]
    stored.set(SESSIONS_KEY, entry)
    const writesBefore = writes.mock.callCount()
    await runSlackPageCommand(CALL)

    // Assert
    const withoutSession = `https://example.slack.com/api/auth.test?${CLIENT_QUERY.replace('_x_csid=example-csid&', '')}`

    assert.deepEqual(
      fetched.mock.calls.map((call) => String(call.arguments[0])),
      [withoutSession, withoutSession]
    )

    assert.deepEqual([keysWithNone, stored.get(SESSIONS_KEY), writes.mock.callCount() - writesBefore], [[], entry, 0])
  })

  it("should write _x_csid right before slack_route, where Slack's client writes it, when the borrowed query has none", async (context) => {
    // Arrange
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const active = storedSession('Sactive0001', NOW - 20_000, NOW - 1_000)
    stored.set(SESSIONS_KEY, JSON.stringify({ [active.id]: active }))
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))
    const query = '_x_id=0f1e2d3c-1794900000.100&_x_gantry=true&slack_route=T0EXAMPLE1&_x_version_ts=1794800000'

    // Act
    await runSlackPageCommand({ ...CALL, queries: { 'https://example.slack.com': query } })

    // Assert
    assert.equal(
      queryOf(fetched),
      '_x_id=0f1e2d3c-1794900000.100&_x_gantry=true&_x_csid=Sactive0001&slack_route=T0EXAMPLE1&_x_version_ts=1794800000'
    )
  })

  it('should send the active session that started first when several are active', async (context) => {
    // Arrange
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const later = storedSession('Slater00001', NOW - 10_000, NOW - 1_000)
    const earlier = storedSession('Searlier001', NOW - 20_000, NOW - 2_000)
    const entry = JSON.stringify({ [later.id]: later, [earlier.id]: earlier })
    stored.set(SESSIONS_KEY, entry)
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    await runSlackPageCommand(CALL)

    // Assert
    assert.deepEqual(
      [queryOf(fetched), stored.get(SESSIONS_KEY)],
      [CLIENT_QUERY.replace('example-csid', 'Searlier001'), entry]
    )
  })

  it("should read an Enterprise Grid workspace's sessions under its enterprise id, from the saved team or the path", async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))
    const active = storedSession('Sgrid000001', NOW - 20_000, NOW - 1_000)
    const other = storedSession('Steam000001', NOW - 20_000, NOW - 1_000)

    const enterpriseConfig = JSON.stringify({
      teams: {
        E0EXAMPLE1: { user_id: 'U0EXAMPLE1', name: 'Example', token: TOKEN, url: 'https://example.slack.com/' },
      },
    })

    // Act
    const fromTeam = openSlackPage(context, () =>
      savedConfig('https://example.slack.com/', { enterprise_id: 'E0EXAMPLE1' })
    )

    fromTeam.set('activitySession_E0EXAMPLE1', JSON.stringify({ [active.id]: active }))
    fromTeam.set(SESSIONS_KEY, JSON.stringify({ [other.id]: other }))
    await runSlackPageCommand(CALL)

    const fromPath = openSlackPage(context, () => enterpriseConfig, '/client/E0EXAMPLE1/C0EXAMPLE1')
    fromPath.set('activitySession_E0EXAMPLE1', JSON.stringify({ [active.id]: active }))
    await runSlackPageCommand({ ...CALL, account: { teamId: 'E0EXAMPLE1', userId: 'U0EXAMPLE1' } })

    // Assert
    assert.deepEqual(sessionIdsOf(fetched), [active.id, active.id])
  })

  it('should take stored sessions that do not parse as none, as the client does', async (context) => {
    // Arrange
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    stored.set(SESSIONS_KEY, '{"Sbroken0001":')
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    const result = await runSlackPageCommand(CALL)

    // Assert
    assert.deepEqual(result, { kind: 'answer', answer: { ok: true } })
    assert.deepEqual([sessionIdsOf(fetched), stored.get(SESSIONS_KEY)], [[null], '{"Sbroken0001":'])
  })

  it("should answer a failure code, sending nothing and changing nothing, where Slack's client throws while reading", async (context) => {
    // Arrange
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))
    const odd = { toString: 1, valueOf: 1 }

    // A null entry, a last activity + cannot convert, and active sessions' start times sortBy cannot compare.
    const values = [
      '{"Sother00001":null}',
      JSON.stringify({ Sodd0000001: { lastActivity: odd } }),
      JSON.stringify({
        Sodd0000001: { id: 'Sodd0000001', startTime: odd, lastActivity: NOW - 1_000 },
        Sodd0000002: { id: 'Sodd0000002', startTime: odd, lastActivity: NOW - 1_000 },
      }),
    ]

    // Act
    const outcomes: [SlackPageResult, string | undefined][] = []

    for (const value of values) {
      stored.set(SESSIONS_KEY, value)
      outcomes.push([await runSlackPageCommand(CALL), stored.get(SESSIONS_KEY)])
    }

    // Assert
    assert.deepEqual(
      outcomes,
      values.map((value) => [{ kind: 'failed', failure: 'activity-session-unreadable', status: null }, value])
    )
    assert.equal(fetched.mock.callCount(), 0)
  })

  it("should read whatever JSON the entry holds as Slack's client reads it, sending the id the active entry holds", async (context) => {
    // Arrange - an array element, an entry stored under another name than its id, primitives with no sessions, and an
    // active entry with no id
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))
    const active = storedSession('Sactive0001', NOW - 20_000, NOW - 1_000)
    const target = storedSession('Sother00001', NOW - 600_000, NOW - 300_000)

    const values = [
      JSON.stringify([storedSession('0', NOW - 20_000, NOW - 1_000)]),
      JSON.stringify({ [target.id]: target, Salias00001: { ...active, id: target.id } }),
      '7',
      '"text"',
      'true',
      JSON.stringify({ Snoid000001: { startTime: active.startTime, lastActivity: active.lastActivity } }),
    ]

    // Act
    const left: (string | undefined)[] = []

    for (const value of values) {
      stored.set(SESSIONS_KEY, value)
      await runSlackPageCommand(CALL)
      left.push(stored.get(SESSIONS_KEY))
    }

    // Assert
    assert.deepEqual(sessionIdsOf(fetched), ['0', target.id, null, null, null, null])
    assert.deepEqual(left, values)
  })

  it('should send a sole active session with no start, and one whose last activity is a numeric string', async (context) => {
    // Arrange - + joins a string last activity with 60000, so '17949000' reads as 1794900060000, after NOW, where
    // adding the number would read 18009000
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))
    const noStart = { id: 'Snostart001', lastActivity: NOW - 500 }
    const coerced = { id: 'Scoerce0001', startTime: NOW - 20_000, lastActivity: '17949000' }

    // Act
    for (const session of [noStart, coerced]) {
      stored.set(SESSIONS_KEY, JSON.stringify({ [session.id]: session }))
      await runSlackPageCommand(CALL)
    }

    // Assert
    assert.deepEqual(sessionIdsOf(fetched), [noStart.id, coerced.id])
  })

  it("should order active sessions' start times as lodash's sortBy does: by coercion, with null after the rest", async (context) => {
    // Arrange
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const nullStart = { id: 'Snullstart1', startTime: null, lastActivity: NOW - 1_000 }
    const stringStart = { id: 'Sstrstart01', startTime: '5', lastActivity: NOW - 1_000 }
    const numberStart = storedSession('Snumstart01', NOW - 10_000, NOW - 1_000)

    stored.set(
      SESSIONS_KEY,
      JSON.stringify(Object.fromEntries([nullStart, numberStart, stringStart].map((session) => [session.id, session])))
    )

    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    await runSlackPageCommand(CALL)

    // Assert
    assert.equal(queryOf(fetched), CLIENT_QUERY.replace('example-csid', stringStart.id))
  })

  it('should send the active session beside entries it cannot read as sessions, leaving them as stored', async (context) => {
    // Arrange - no object, no last activity, or a last activity that reads as long past
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const active = storedSession('Sactive0001', NOW - 20_000, NOW - 1_000)

    const entry = JSON.stringify({
      Stext000001: 'text',
      Snumber0001: 5,
      Sarray00001: [],
      Snolast0001: { id: 'Snolast0001', startTime: NOW - 20_000 },
      Sstring0001: { id: 'Sstring0001', startTime: 1, lastActivity: '1' },
      Snull000001: { id: 'Snull000001', startTime: 1, lastActivity: null },
      [active.id]: active,
    })

    stored.set(SESSIONS_KEY, entry)
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    await runSlackPageCommand(CALL)

    // Assert
    assert.deepEqual(
      [queryOf(fetched), stored.get(SESSIONS_KEY)],
      [CLIENT_QUERY.replace('example-csid', 'Sactive0001'), entry]
    )
  })

  it("should send no _x_csid for an active session whose id is empty, as Slack's client writes none", async (context) => {
    // Arrange
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const active = storedSession('', NOW - 20_000, NOW - 1_000)
    stored.set(SESSIONS_KEY, JSON.stringify({ '': active }))
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    await runSlackPageCommand(CALL)

    // Assert
    assert.equal(queryOf(fetched), CLIENT_QUERY.replace('_x_csid=example-csid&', ''))
  })

  it("should send the call when the page's storage refuses every write, since it writes nothing", async (context) => {
    // Arrange
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.timers.enable({ apis: ['Date'], now: NOW })
    const active = storedSession('Sactive0001', NOW - 20_000, NOW - 1_000)
    stored.set(SESSIONS_KEY, JSON.stringify({ [active.id]: active }))

    context.mock.method(stored, 'set', () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    })

    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    // Act
    const result = await runSlackPageCommand(CALL)

    // Assert
    assert.deepEqual([result, sessionIdsOf(fetched)], [{ kind: 'answer', answer: { ok: true } }, [active.id]])
  })

  it("should read no session for a file's download or upload, which Slack's client sends without _x_csid", async (context) => {
    // Arrange
    const stored = openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    decodeBase64InPage(context)
    context.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('OK')))
    const reads = context.mock.method(stored, 'get')

    // Act
    await runSlackPageCommand(DOWNLOAD)
    await runSlackPageCommand(SMALL_UPLOAD)

    // Assert
    assert.deepEqual([[...stored.keys()], reads.mock.callCount()], [[], 0])
  })
})

describe('[service-worker] Slack page - uploads', () => {
  const UPLOAD_URL = 'https://files.slack.com/upload/v1/example-grant'

  const UPLOAD: SlackPageCommand = {
    kind: 'upload',
    account: ACCOUNT,
    uploadUrl: UPLOAD_URL,
    filename: 'notes.txt',
    chunks: [Buffer.from('made-up ').toString('base64'), Buffer.from('notes').toString('base64')],
    deadline: LATER,
  }

  it('should post the bytes to the upload URL it is given, as one multipart file, without cookies or redirects', async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    decodeBase64InPage(context)
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('OK')))

    // Act
    const result = await runSlackPageCommand(UPLOAD)

    // Assert
    assert.deepEqual(result, { kind: 'uploaded' })

    const [url, init] = fetched.mock.calls[0]?.arguments ?? []
    const file = init?.body instanceof FormData ? init.body.get('filename') : null

    assert.deepEqual([url, init?.method, init?.credentials, init?.redirect], [UPLOAD_URL, 'POST', undefined, 'error'])
    assert.ok(file instanceof File)
    assert.deepEqual([file.name, await file.text()], ['notes.txt', 'made-up notes'])
  })

  it('should answer the status of an upload URL that refused the bytes', async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    decodeBase64InPage(context)
    context.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('', { status: 413 })))

    // Act
    const result = await runSlackPageCommand(UPLOAD)

    // Assert
    assert.deepEqual(result, { kind: 'upload-refused', status: 413 })
  })

  it('should answer a failure code when the upload URL redirects, which fetch refuses', async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    decodeBase64InPage(context)
    context.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('Failed to fetch')))

    // Act
    const result = await runSlackPageCommand(UPLOAD)

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'upload-unreachable', status: null })
  })
})

describe('[service-worker] Slack page - downloads', () => {
  const FILE_BYTES = 'made-up notes'
  const FILE_RESULT = { kind: 'file', data: Buffer.from(FILE_BYTES).toString('base64') }
  const ASKED = [DOWNLOAD.url, { credentials: 'include', redirect: 'follow' }]

  // What the page read of each response beyond its address, in order: ok and status, and its body (arrayBuffer).
  const reads = new WeakMap<Response, string[]>()
  const readOf = (response: Response): readonly string[] | undefined => reads.get(response)

  // What fetch answers for the file: the response the browser read last, at the address it followed redirects to,
  // recording what the page reads of it.
  const answeredFrom = (url: string, init: ResponseInit = {}): Response => {
    const response = new Response(FILE_BYTES, init)
    const read: string[] = []
    const { ok, status } = response
    const body = response.arrayBuffer.bind(response)

    Object.defineProperties(response, {
      url: { value: url },
      redirected: { value: url !== DOWNLOAD.url },
      ok: {
        get: () => {
          read.push('ok')

          return ok
        },
      },
      status: {
        get: () => {
          read.push('status')

          return status
        },
      },
      arrayBuffer: {
        value: () => {
          read.push('arrayBuffer')

          return body()
        },
      },
    })

    reads.set(response, read)

    return response
  }

  // The Slack page, with Chrome's Uint8Array.prototype.toBase64, which this Node lacks, and a fetch that answers each
  // download with the next of answers. It answers the requests fetch saw.
  const openFilePage = (context: TestContext, answers: readonly Response[]): (() => unknown[][]) => {
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))

    const encoder = {
      toBase64(this: Uint8Array): string {
        return Buffer.from(this).toString('base64')
      },
    }

    // oxlint-disable-next-line no-extend-native
    Object.defineProperty(Uint8Array.prototype, 'toBase64', { value: encoder.toBase64, configurable: true })

    context.after(() => Reflect.deleteProperty(Uint8Array.prototype, 'toBase64'))

    const queue = [...answers]

    const fetched = context.mock.method(globalThis, 'fetch', () => {
      const answer = queue.shift()

      return answer === undefined ? Promise.reject(new Error('No answer is left')) : Promise.resolve(answer)
    })

    return () => fetched.mock.calls.map(({ arguments: request }) => request)
  }

  it('should take the bytes of a file files.slack.com answers itself, calling fetch once with cookies and no token', async (context) => {
    // Arrange
    const answer = answeredFrom(DOWNLOAD.url)
    const requests = openFilePage(context, [answer])

    // Act
    const result = await runSlackPageCommand(DOWNLOAD)

    // Assert
    assert.deepEqual([result, requests(), readOf(answer)], [FILE_RESULT, [ASKED], ['ok', 'arrayBuffer']])
  })

  it('should take the bytes of a file files.slack.com redirects to another of its own addresses', async (context) => {
    // Arrange
    const requests = openFilePage(context, [
      answeredFrom('https://files.slack.com/files-pri/T0EXAMPLE1-F0EXAMPLE1/download/a.txt?origin_team=T0EXAMPLE1'),
    ])

    // Act
    const result = await runSlackPageCommand(DOWNLOAD)

    // Assert
    assert.deepEqual([result, requests()], [FILE_RESULT, [ASKED]])
  })

  it('should refuse the bytes of a file that came from anywhere but https on files.slack.com, naming only its scheme and host', async (context) => {
    // Arrange - where the response came from, and the scheme and host the page answers for it
    const elsewhere: readonly (readonly [string, string | null])[] = [
      ['https://files.example.com/a.txt?sig=made-up-signature&expires=1794900000', 'https://files.example.com'],
      ['https://example.slack.com/?redir=%2Ffiles-pri%2FT0EXAMPLE1-F0EXAMPLE1%2Fa.txt', 'https://example.slack.com'],
      ['https://files.slack.com.example.org/a.txt', 'https://files.slack.com.example.org'],
      ['http://files.slack.com/files-pri/T0EXAMPLE1-F0EXAMPLE1/a.txt', 'http://files.slack.com'],
      ['https://files.slack.com:8443/files-pri/T0EXAMPLE1-F0EXAMPLE1/a.txt', 'https://files.slack.com:8443'],
      ['https://user:secret@files.example.com/a.txt#part', 'https://files.example.com'],
      ['https://files_edge.example/a.txt', 'https://files_edge.example'],
      ['https://[2001:DB8::1]:8443/a.txt', 'https://[2001:db8::1]:8443'],
      ['HTTPS://BÜCHER.Example/a.txt', 'https://xn--bcher-kva.example'],
      ['', null],
      ['not a URL', null],
    ]

    const answers = elsewhere.map(([url]) => answeredFrom(url))
    const requests = openFilePage(context, answers)

    // Act
    const results: SlackPageResult[] = []

    while (results.length < elsewhere.length) {
      results.push(await runSlackPageCommand(DOWNLOAD))
    }

    // Assert
    assert.deepEqual(
      [results, requests(), answers.map(readOf)],
      [
        elsewhere.map(([, endedAt]) => ({ kind: 'file-redirected', endedAt })),
        elsewhere.map(() => ASKED),
        elsewhere.map(() => []),
      ]
    )

    assert.deepEqual(
      results.map((result) => SlackPageResultSchema.safeParse(result).success),
      results.map(() => true)
    )
  })

  // The fake fetch sees only the call the page makes; the browser's redirect hops, their cookies and its CORS checks are
  // not modelled here.
  it('should call fetch once, for the address it is given, carrying no token', async (context) => {
    // Arrange
    const requests = openFilePage(context, [answeredFrom('https://files.example.com/a.txt')])

    // Act
    await runSlackPageCommand(DOWNLOAD)

    // Assert
    assert.deepEqual(
      requests().map(([url]) => url),
      [DOWNLOAD.url]
    )

    assert.ok(!JSON.stringify(requests()).includes(TOKEN))
  })

  it('should answer the status of a refusal on files.slack.com, and where the response came from for one from elsewhere', async (context) => {
    // Arrange
    const answers = [
      answeredFrom(DOWNLOAD.url, { status: 404 }),
      answeredFrom('https://files.example.com/a.txt', { status: 404 }),
    ]

    openFilePage(context, answers)

    // Act
    const results = [await runSlackPageCommand(DOWNLOAD), await runSlackPageCommand(DOWNLOAD)]

    // Assert - the refusal elsewhere is not read at all: not its status, nor its body
    assert.deepEqual(
      [results, answers.map(readOf)],
      [
        [
          { kind: 'failed', failure: 'file-refused', status: 404 },
          { kind: 'file-redirected', endedAt: 'https://files.example.com' },
        ],
        [['ok', 'status'], []],
      ]
    )
  })

  it('should answer a failure code when fetch rejects, as a network or browser-policy failure makes it', async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('Failed to fetch')))

    // Act
    const result = await runSlackPageCommand(DOWNLOAD)

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'file-unreachable', status: null })
  })
})

describe('[service-worker] Slack page - deadlines', () => {
  it("should send nothing of a command that runs once its deadline passed, for a call, a download and an upload's bytes", async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    decodeBase64InPage(context)
    const fetched = context.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ok: true })))

    const commands: SlackPageCommand[] = [
      { ...CALL, deadline: EARLIER },
      { ...DOWNLOAD, deadline: EARLIER },
      { ...SMALL_UPLOAD, deadline: EARLIER },
    ]

    // Act
    const results = []

    for (const command of commands) {
      results.push(await runSlackPageCommand(command))
    }

    // Assert
    assert.deepEqual(
      results,
      commands.map(() => ({ kind: 'failed', failure: 'deadline-passed', status: null }))
    )

    assert.equal(fetched.mock.callCount(), 0)
  })
})

describe('[service-worker] Slack page - failures', () => {
  it('should answer a failure code, quoting nothing, when the saved client state does not parse', async (context) => {
    // Arrange
    openSlackPage(context, () => `{"teams":{"T0EXAMPLE1":{"token":"${TOKEN}",`)

    // Act
    const result = await runSlackPageCommand({ kind: 'identity' })

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'client-state-unreadable', status: null })
  })

  it('should answer a failure code, quoting nothing, when what Slack answered does not parse', async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(`not json ${TOKEN}`)))

    // Act
    const result = await runSlackPageCommand(CALL)

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'api-no-answer', status: null })
  })

  it('should answer a refused call with its code and HTTP status, quoting nothing of the response', async (context) => {
    // Arrange
    openSlackPage(context, () => savedConfig('https://example.slack.com/'))
    context.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(`denied ${TOKEN}`, { status: 503 })))

    // Act
    const result = await runSlackPageCommand(CALL)

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'api-refused', status: 503 })
  })

  it('should answer any other error as uncaught', async (context) => {
    // Arrange
    openSlackPage(context, () => {
      throw new Error(`The storage failed near ${TOKEN}`)
    })

    // Act
    const result = await runSlackPageCommand({ kind: 'identity' })

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'uncaught', status: null })
  })

  it('should refuse a failure that carries text, a code it does not know, a status that is no HTTP status or more of an address than its scheme and host', () => {
    // Arrange
    const answers = [
      { kind: 'failed', error: TOKEN },
      { kind: 'failed', failure: TOKEN, status: null },
      { kind: 'failed', failure: 'api-refused', status: TOKEN },
      { kind: 'failed', failure: 'api-refused', status: 503.5 },
      { kind: 'upload-refused', status: TOKEN },
      { kind: 'file-redirected', endedAt: 'https://files.example.com/a.txt' },
      { kind: 'file-redirected', endedAt: 'https://files.example.com?sig=made-up-signature' },
      { kind: 'file-redirected', endedAt: TOKEN },
      { kind: 'file-redirected', endedAt: 'https://::::' },
      { kind: 'file-redirected', endedAt: 'https://Files.example.com' },
      { kind: 'file-redirected', endedAt: 'https://user@files.example.com' },
      { kind: 'file-redirected', endedAt: 'https://files.example.com#part' },
      { kind: 'file-redirected', endedAt: 'https://files.example.com/' },
      { kind: 'file-redirected', endedAt: 'https://' },
      { kind: 'file-redirected' },
    ]

    // Act
    const results = answers.map((answer) => SlackPageResultSchema.safeParse(answer).success)

    // Assert
    assert.deepEqual(
      results,
      answers.map(() => false)
    )
  })
})

describe('[service-worker] Slack page - what a result shows', () => {
  it('should tell a result that shows nothing went out to Slack, and one Slack answered', () => {
    // Arrange
    const results: SlackPageResult[] = [
      { kind: 'answer', answer: { ok: false, error: 'ratelimited' } },
      { kind: 'upload-refused', status: 413 },
      { kind: 'other-account' },
      { kind: 'failed', failure: 'no-client-query', status: null },
      { kind: 'failed', failure: 'activity-session-unreadable', status: null },
      { kind: 'failed', failure: 'deadline-passed', status: null },
      { kind: 'failed', failure: 'api-unreachable', status: null },
      { kind: 'failed', failure: 'api-refused', status: 429 },
      { kind: 'file-redirected', endedAt: 'https://files.example.com' },
      { kind: 'failed', failure: 'uncaught', status: null },
    ]

    // Act
    const shown = results.map((result) => [isNothingSent(result), isAnsweredBySlack(result)])

    // Assert
    assert.deepEqual(shown, [
      [false, true],
      [false, true],
      [true, false],
      [true, false],
      [true, false],
      [true, false],
      [false, false],
      [false, true],
      [false, true],
      [false, false],
    ])
  })
})
