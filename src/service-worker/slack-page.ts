import { z } from 'zod'
import { type SlackAccount, SlackAnswerSchema } from '../protocol/slack.js'

// What the service worker asks of a Slack tab. Each command runs in the page's own world (MAIN), where Slack's client
// keeps its state, through chrome.scripting. Every command but identity names the account it acts as, and acts only
// when the tab is signed in as that account at that moment, and makes one request to Slack, which it sends only before
// its deadline: when the caller stops waiting, in milliseconds since the epoch.
export type SlackPageCommand =
  | { readonly kind: 'identity' }
  | {
      readonly kind: 'call'
      readonly account: SlackAccount
      readonly method: string
      readonly params: Readonly<Record<string, string>>
      // The query the call goes out with, by the origin of the workspace API it belongs to: the borrowed fields of the
      // page client's latest call to that API, as the page's observer kept them (client-query-keeper.ts), with the
      // call's own request id. The page sends it with the page's own active activity session in _x_csid, or with no
      // _x_csid while none is active (callSlack).
      readonly queries: Readonly<Record<string, string>>
      readonly deadline: number
    }
  | { readonly kind: 'download'; readonly account: SlackAccount; readonly url: string; readonly deadline: number }
  | {
      readonly kind: 'upload'
      readonly account: SlackAccount
      readonly uploadUrl: string
      readonly filename: string
      readonly chunks: readonly string[]
      readonly deadline: number
    }

// Why a command did not complete, as a fixed code. The page words no error itself, so no text the page or a response
// holds becomes one: the service worker words each code (background.ts).
// - client-state-unreadable: Slack's saved client state is not JSON
// - no-api-session, no-api-address: the saved state keeps no token, or no https address on a workspace's Slack host
// - no-client-query: the page's observer has seen no Web API call of its client to the workspace's API since the page
//   loaded, or the query it holds has no workspace route (slack_route)
// - activity-session-unreadable: Slack's client itself would throw on the workspace's stored activity sessions while
//   reading the session to send
// - deadline-passed: the caller's deadline passed before the request went out, so nothing was sent
// - api-unreachable, api-refused, api-no-answer: a Web API call got no response, an HTTP status other than 2xx, or no
//   JSON object with a boolean ok
// - file-unreachable, file-refused, file-bytes-lost: a private file gave the page no response (none came, or the
//   browser kept it from the page, as it does a cross-origin response that does not allow the page's origin), a status
//   other than 2xx, or its bytes did not arrive. A rejected fetch gives the page no reason, so the page cannot tell
//   which network or browser-policy failure kept the response.
// - upload-unreachable: the upload URL got no response, or answered a redirect, which is refused
// - uncaught: any other error
const SLACK_PAGE_FAILURES = [
  'client-state-unreadable',
  'no-api-session',
  'no-api-address',
  'no-client-query',
  'activity-session-unreadable',
  'deadline-passed',
  'api-unreachable',
  'api-refused',
  'api-no-answer',
  'file-unreachable',
  'file-refused',
  'file-bytes-lost',
  'upload-unreachable',
  'uncaught',
] as const

export type SlackPageFailure = (typeof SLACK_PAGE_FAILURES)[number]

// The HTTP status of a response that was not 2xx: a number, never text.
const HttpStatusSchema = z.number().int().min(100).max(599)

// Where a response came from, as a URL's scheme and host (with its port, if any): never its path or query, which can
// carry a signature. Checked by parsing: the text must be exactly the scheme and host the URL parser serializes, with a
// host, so no userinfo, path, query, fragment or malformed host passes.
const isSchemeAndHost = (text: string): boolean => {
  const parsed = URL.parse(text)

  return parsed !== null && parsed.host !== '' && text === `${parsed.protocol}//${parsed.host}`
}

const ResponseHostSchema = z.string().refine(isSchemeAndHost)

// What a command answers, checked when it comes back, since the page's own scripts run in the same world. A command
// that did not complete answers failed with its code, and with the HTTP status of the refusal for api-refused and
// file-refused. uploaded: the upload URL took the bytes; upload-refused: it answered a status other than 2xx, so Slack
// holds no bytes. file-redirected: a private file's response came from somewhere other than a Slack file origin, after
// a redirect, so its bytes were not taken; endedAt is the scheme and host it came from, null for an address that does
// not read as a URL with a host.
export const SlackPageResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('identity'),
    identity: z.strictObject({ teamId: z.string(), userId: z.string(), teamName: z.string() }).nullable(),
  }),
  z.strictObject({ kind: z.literal('other-account') }),
  z.strictObject({ kind: z.literal('answer'), answer: SlackAnswerSchema }),
  z.strictObject({ kind: z.literal('file'), data: z.string() }),
  z.strictObject({ kind: z.literal('uploaded') }),
  z.strictObject({ kind: z.literal('upload-refused'), status: HttpStatusSchema }),
  z.strictObject({ kind: z.literal('file-redirected'), endedAt: ResponseHostSchema.nullable() }),
  z.strictObject({
    kind: z.literal('failed'),
    failure: z.enum(SLACK_PAGE_FAILURES),
    status: HttpStatusSchema.nullable(),
  }),
])

export type SlackPageResult = z.infer<typeof SlackPageResultSchema>

const isSlackAnswer = ({ kind }: SlackPageResult): boolean =>
  kind === 'answer' || kind === 'file' || kind === 'uploaded' || kind === 'upload-refused' || kind === 'file-redirected'

// The failures that come before the command's fetch call, so nothing went out to Slack, and those that come after
// Slack answered it, with a status or a body that did not read.
const UNSENT_FAILURES: ReadonlySet<SlackPageFailure> = new Set([
  'client-state-unreadable',
  'no-api-session',
  'no-api-address',
  'no-client-query',
  'activity-session-unreadable',
  'deadline-passed',
])

const ANSWERED_FAILURES: ReadonlySet<SlackPageFailure> = new Set([
  'api-refused',
  'api-no-answer',
  'file-refused',
  'file-bytes-lost',
])

// Whether a command's result shows that nothing went out to Slack: the page was signed in as another account, or the
// command failed before its fetch call. Any other result, a failure the page could not name (uncaught) included, may
// follow a request that reached Slack.
export const isNothingSent = (result: SlackPageResult): boolean =>
  result.kind === 'other-account' || (result.kind === 'failed' && UNSENT_FAILURES.has(result.failure))

// Whether a command's result proves Slack answered its request: with its answer, a file's bytes, the upload URL's
// status, a status or body that did not read, or a redirect away from Slack's file host.
export const isAnsweredBySlack = (result: SlackPageResult): boolean =>
  result.kind === 'failed' ? ANSWERED_FAILURES.has(result.failure) : isSlackAnswer(result)

// chrome.scripting serializes this function into the page, so it uses nothing from the module's scope. The signed-in
// account is the workspace the tab shows (/client/<team>) and that workspace's user in the client's saved state. The
// token is read here for the request the command makes and never leaves: the function answers only ids, Slack's
// answers, file bytes, the scheme and host a file came from when that was not Slack's, and whether an upload took. It
// posts the token, with the browser's cookies, only to the workspace's https address on Slack's own domain, and follows
// no redirect with it, since the saved state is the page's to change. It writes nothing in the page. An error could quote what the page holds (a JSON parser quotes the text it
// failed on), so none leaves the function: a command that fails answers failed with a fixed code (SLACK_PAGE_FAILURES).
export const runSlackPageCommand = async (command: SlackPageCommand): Promise<SlackPageResult> => {
  // A failure the function names itself; any other error becomes uncaught.
  class PageFailure extends Error {
    constructor(
      public readonly failure: SlackPageFailure,
      public readonly status: number | null = null
    ) {
      super(failure)
    }
  }

  // A workspace's own host on Slack's domain: example.slack.com, or example.enterprise.slack.com in an Enterprise Grid.
  const SLACK_API_HOSTNAME = /^[a-z0-9][a-z0-9-]*(?:\.enterprise)?\.slack\.com$/u

  // Where a private file's bytes are taken from: files.slack.com, the host of url_private and url_private_download in
  // Slack's file object (docs.slack.dev/messaging/working-with-files), and the only host the protocol accepts a file's
  // address on (protocol slack.ts FILE_URL_HOSTNAME), written out since this function cannot import.
  const SLACK_FILE_ORIGINS: ReadonlySet<string> = new Set(['https://files.slack.com'])

  // Slack's activity sessions, as its client bundle keeps them (module "837d"): each the page's own constant there.
  // - ENTERPRISE_ID: an Enterprise Grid's id (looksLikeEnterpriseTeamId).
  // - ACTIVITY_SESSION_PREFIX: the localStorage key of a workspace's sessions, before its session key (getSessions).
  // - SESSION_ACTIVE_MS: a session is active while not ended and less than this since its last activity
  //   (isSessionActive, 6e4).
  const ENTERPRISE_ID = /^E[A-Z0-9]{8,}$/u
  const ACTIVITY_SESSION_PREFIX = 'activitySession_'
  const SESSION_ACTIVE_MS = 60_000
  // The query field generateQueryString writes the active session's id in, and the field it writes it right before.
  const SESSION_FIELD = '_x_csid'
  const ROUTE_FIELD = 'slack_route'

  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

  // Runs step, and fails with failure in place of whatever error it threw.
  const guarded = async <TResult>(
    failure: SlackPageFailure,
    step: () => TResult | Promise<TResult>
  ): Promise<TResult> => {
    try {
      return await step()
    } catch {
      throw new PageFailure(failure)
    }
  }

  // Slack's client handles its stored activity sessions with JavaScript's own semantics and lodash, whatever the stored
  // JSON holds, so the command takes the same steps on the same values instead of predicting their outcome. The
  // helpers below are JavaScript's operations on a value parsed from JSON, which holds no function or symbol:
  // - propertyOf: reading value[name], which throws on null and undefined and reads a primitive's wrapper
  // - primitiveOf: the primitive an operator converts a value to; for an object or array parsed from JSON both the
  //   number and the string hint reach its toString (its valueOf returns itself), which String calls, and which throws
  //   where the operator throws (an own toString and valueOf that cannot be called)
  // - isLess: a < b (IsLessThan): two strings compare as strings, anything else as numbers
  // - plusOf: value + addend, which joins as strings when the value converts to a string
  const propertyOf = (value: unknown, name: string): unknown => {
    if (value === null || value === undefined) {
      throw new TypeError('A property was read from null or undefined')
    }

    const property: unknown = Reflect.get(Object(value), name)

    return property
  }

  const primitiveOf = (value: unknown): unknown => (isRecord(value) ? String(value) : value)

  const isLess = (left: unknown, right: unknown): boolean => {
    const leftPrimitive = primitiveOf(left)
    const rightPrimitive = primitiveOf(right)
    if (typeof leftPrimitive === 'string' && typeof rightPrimitive === 'string') {
      return leftPrimitive < rightPrimitive
    }

    return Number(leftPrimitive) < Number(rightPrimitive)
  }

  const plusOf = (value: unknown, addend: number): number | string => {
    const primitive = primitiveOf(value)

    return typeof primitive === 'string' ? `${primitive}${addend}` : Number(primitive) + addend
  }

  // getSessions: no stored text, or text that does not parse, is no sessions; otherwise JSON.parse(t) || {}.
  const storedSessions = (saved: string | null): unknown => {
    if (saved === null || saved === '') {
      return {}
    }

    let parsed: unknown

    try {
      parsed = JSON.parse(saved)
    } catch {
      return {}
    }

    const isTruthy = Boolean(parsed)

    return isTruthy ? parsed : {}
  }

  // The values lodash's filter and map visit (arrayFilter, baseEach, keys): an array-like value, one whose length is a
  // safe integer from 0 (an array, a string, an object with such a length), by index; anything else by Object.keys.
  // lodash's baseKeys leaves out constructor only for a prototype object, which no parsed value is.
  const collectionValues = (collection: unknown): unknown[] => {
    if (collection === null || collection === undefined) {
      return []
    }

    const length = propertyOf(collection, 'length')
    const isArrayLike = typeof length === 'number' && Number.isSafeInteger(length) && length > -1
    const names = isArrayLike ? Array.from({ length }, (_, index) => String(index)) : Object.keys(collection)

    return names.map((name) => propertyOf(collection, name))
  }

  // isSessionActive: !e.ended && t < e.lastActivity + 6e4, with JavaScript's coercions.
  const isSessionActive = (session: unknown, now: number): boolean => {
    const hasEnded = Boolean(propertyOf(session, 'ended'))

    return !hasEnded && isLess(now, plusOf(propertyOf(session, 'lastActivity'), SESSION_ACTIVE_MS))
  }

  // lodash's compareAscending (module "bXh3"), which orders sortBy's criteria: undefined after everything else, null
  // after every defined value but NaN, NaN last of all, and anything else by < and >. Parsed JSON holds no symbol, so
  // its symbol clauses never apply.
  const compareAscending = (value: unknown, other: unknown): number => {
    if (value === other) {
      return 0
    }

    const isValueDefined = value !== undefined
    const isValueNull = value === null
    const isValueReflexive = !Number.isNaN(value)
    const isOtherDefined = other !== undefined
    const isOtherNull = other === null
    const isOtherReflexive = !Number.isNaN(other)
    if (
      (!isOtherNull && isLess(other, value)) ||
      (isValueNull && isOtherDefined && isOtherReflexive) ||
      (!isValueDefined && isOtherReflexive) ||
      !isValueReflexive
    ) {
      return 1
    }

    // The block above answered for a NaN value, so lodash's checks that the value is not NaN hold here.
    if (
      (!isValueNull && isLess(value, other)) ||
      (isOtherNull && isValueDefined) ||
      !isOtherDefined ||
      !isOtherReflexive
    ) {
      return -1
    }

    return 0
  }

  // getActiveSessionFromSessionObject: head(sortBy(filter(sessions, isSessionActive), e => e.startTime)), where sortBy
  // sorts each value's criterion with compareAscending and then its position (baseOrderBy, compareMultiple).
  const activeSessionOf = (sessions: unknown, now: number): unknown =>
    collectionValues(sessions)
      .filter((session) => isSessionActive(session, now))
      .map((value, index) => ({ criterion: propertyOf(value, 'startTime'), index, value }))
      .toSorted((first, second) => {
        const order = compareAscending(first.criterion, second.criterion)

        return order === 0 ? first.index - second.index : order
      })[0]?.value

  // The key a workspace's sessions are stored under (getActivitySessionKey): its enterprise id when it belongs to an
  // Enterprise Grid, else its team id. The client takes the enterprise id from the path when the path names an
  // enterprise, else from the saved team's enterprise_id (getGantryBootId).
  const activitySessionKeyOf = (teamId: string, savedEnterpriseId: unknown): string => {
    const enterpriseId = ENTERPRISE_ID.test(teamId) ? teamId : savedEnterpriseId

    return typeof enterpriseId === 'string' && enterpriseId !== '' ? enterpriseId : teamId
  }

  const run = async (): Promise<SlackPageResult> => {
    // The path and the key the observer reads too (config.ts SLACK_CLIENT_PATH and SLACK_CLIENT_STATE_KEY), written out
    // since this function cannot import.
    const teamId = /^\/client\/(?<teamId>[TE][A-Z0-9]+)/u.exec(location.pathname)?.groups?.teamId
    const saved = localStorage.getItem('localConfig_v2')

    const config: unknown =
      saved === null ? null : await guarded('client-state-unreadable', (): unknown => JSON.parse(saved))

    const team: unknown =
      teamId !== undefined && isRecord(config) && isRecord(config.teams) ? config.teams[teamId] : null
    if (teamId === undefined || !isRecord(team) || typeof team.user_id !== 'string' || typeof team.name !== 'string') {
      return command.kind === 'identity' ? { kind: 'identity', identity: null } : { kind: 'other-account' }
    }

    if (command.kind === 'identity') {
      return { kind: 'identity', identity: { teamId, userId: team.user_id, teamName: team.name } }
    }

    if (command.account.teamId !== teamId || command.account.userId !== team.user_id) {
      return { kind: 'other-account' }
    }

    if (typeof team.token !== 'string' || typeof team.url !== 'string') {
      throw new PageFailure('no-api-session')
    }

    const { token } = team

    // The guard runs on the page's own URL and RegExp, which a page script could replace. Page scripts are out of scope
    // (docs/security.md), so it keeps the token from a saved address that is not Slack's and is not hardened against
    // such a script.
    const base = URL.parse(team.url)

    const isSlackApiBase =
      base?.protocol === 'https:' &&
      base.username === '' &&
      base.password === '' &&
      base.port === '' &&
      SLACK_API_HOSTNAME.test(base.hostname)
    if (!isSlackApiBase) {
      throw new PageFailure('no-api-address')
    }

    const apiUrl = new URL('/api/', base.origin)
    const { deadline } = command

    // Sends the command's request only while its caller still waits: the deadline is checked right before the fetch
    // call, the last point before the request leaves.
    const sent = async (failure: SlackPageFailure, send: () => Promise<Response>): Promise<Response> => {
      if (Date.now() >= deadline) {
        throw new PageFailure('deadline-passed')
      }

      return guarded(failure, send)
    }

    // Slack's client sends a Web API call with _x_csid, the id of the page's active activity session, only while one is
    // active (generateQueryString, given getActiveSession's session), and starts or extends a session only on a user's
    // input while its window has focus (listenForUserEvents). So right before each call the command reads the session
    // to send as the client's API path does, and answers its _x_csid value as generateQueryString writes it
    // (encodeURIComponent): null when that session's id is falsy, or when no session is active, for which it writes
    // none. A read the client itself would throw on fails the command with activity-session-unreadable.
    const activeSessionId = (): string | null => {
      const storageKey = `${ACTIVITY_SESSION_PREFIX}${activitySessionKeyOf(teamId, team.enterprise_id)}`

      try {
        const session = activeSessionOf(storedSessions(localStorage.getItem(storageKey)), Date.now())
        const id = session === undefined ? undefined : propertyOf(session, 'id')
        const isIdWritten = Boolean(id)

        return isIdWritten ? encodeURIComponent(String(id)) : null
      } catch {
        throw new PageFailure('activity-session-unreadable')
      }
    }

    // Slack's client calls the Web API with a query of its own (_x_id, _x_csid, slack_route, _x_version_ts and the rest),
    // and Slack answers a call with cookies with credentialed CORS (the page's origin, allow-credentials) only when it
    // carries that query; without it the answer is "*", which a call with cookies cannot read. So a call goes out with
    // the query this page's observer kept from its client's latest call to the workspace's API, with the session the
    // client's read gives in _x_csid (none for no session or a falsy id), right before slack_route where
    // generateQueryString writes it. A borrowed _x_csid, the session the client had when it made the
    // call the query came from, gives way to it. The borrowed fields were serialized by URLSearchParams
    // (borrowed-query.ts borrowedQueryString), so serializing them again keeps them as they were.
    // Slack answers 200 with ok false for its own errors; anything else (another status, no JSON, no ok) is no answer.
    const callSlack = async (
      method: string,
      params: Readonly<Record<string, string>>,
      queries: Readonly<Record<string, string>>
    ): Promise<{ readonly ok: boolean; readonly [field: string]: unknown }> => {
      const query = Object.hasOwn(queries, apiUrl.origin) ? queries[apiUrl.origin] : undefined
      if (query === undefined) {
        throw new PageFailure('no-client-query')
      }

      const fields = [...new URLSearchParams(query)].filter(([name]) => name !== SESSION_FIELD)
      const routeAt = fields.findIndex(([name]) => name === ROUTE_FIELD)
      if (routeAt === -1) {
        throw new PageFailure('no-client-query')
      }

      const sessionId = activeSessionId()
      const url = new URL(method, apiUrl)

      url.search = [
        new URLSearchParams(fields.slice(0, routeAt)).toString(),
        ...(sessionId === null ? [] : [`${SESSION_FIELD}=${sessionId}`]),
        new URLSearchParams(fields.slice(routeAt)).toString(),
      ]
        .filter((part) => part !== '')
        .join('&')

      // A multipart body, as the client posts: the call's parameters, the token and the client's own fields.
      const body = new FormData()

      for (const [name, value] of Object.entries({
        ...params,
        token,
        _x_mode: 'online',
        _x_sonic: 'true',
        _x_app_name: 'client',
      })) {
        body.append(name, value)
      }

      const response = await sent('api-unreachable', () =>
        fetch(url, { method: 'POST', body, credentials: 'include', redirect: 'error' })
      )
      if (!response.ok) {
        throw new PageFailure('api-refused', response.status)
      }

      const answer: unknown = await guarded('api-no-answer', (): Promise<unknown> => response.json())
      if (!isRecord(answer) || typeof answer.ok !== 'boolean') {
        throw new PageFailure('api-no-answer')
      }

      return { ...answer, ok: answer.ok }
    }

    // A private file, fetched with the browser's cookies and no token. Slack may answer a file's address with a redirect,
    // and the browser shows the page where a redirect leads only once it followed it, so the fetch follows redirects and
    // the bytes are taken only from a response that came from a Slack file origin: one from anywhere else answers
    // file-redirected with the scheme and host it came from. The browser sends Slack's cookies, whose domain is
    // slack.com, to no other domain.
    const download = async (url: string): Promise<SlackPageResult> => {
      const response = await sent('file-unreachable', () => fetch(url, { credentials: 'include', redirect: 'follow' }))
      const endedAt = URL.parse(response.url)
      if (endedAt === null || !SLACK_FILE_ORIGINS.has(endedAt.origin)) {
        const isHostRead = endedAt !== null && endedAt.host !== ''

        return { kind: 'file-redirected', endedAt: isHostRead ? `${endedAt.protocol}//${endedAt.host}` : null }
      }

      if (!response.ok) {
        throw new PageFailure('file-refused', response.status)
      }

      const bytes = await guarded('file-bytes-lost', () => response.arrayBuffer())

      return { kind: 'file', data: new Uint8Array(bytes).toBase64() }
    }

    // The bytes of Slack's external upload, to the upload URL files.getUploadURLExternal answered. Nothing is shared yet.
    // A multipart body needs no preflight, and the upload URL itself grants the upload, so no cookies go with it. A
    // redirect is refused, so the bytes go out in this one request and to this one address.
    const upload = async (uploadUrl: string, filename: string, chunks: readonly string[]): Promise<SlackPageResult> => {
      const body = new FormData()
      body.append('filename', new Blob(chunks.map((chunk) => Uint8Array.fromBase64(chunk))), filename)

      const posted = await sent('upload-unreachable', () =>
        fetch(uploadUrl, { method: 'POST', body, redirect: 'error' })
      )

      return posted.ok ? { kind: 'uploaded' } : { kind: 'upload-refused', status: posted.status }
    }

    switch (command.kind) {
      case 'call':
        return { kind: 'answer', answer: await callSlack(command.method, command.params, command.queries) }
      case 'download':
        return download(command.url)
      case 'upload':
        return upload(command.uploadUrl, command.filename, command.chunks)
    }
  }

  try {
    return await run()
  } catch (error) {
    return error instanceof PageFailure
      ? { kind: 'failed', failure: error.failure, status: error.status }
      : { kind: 'failed', failure: 'uncaught', status: null }
  }
}
