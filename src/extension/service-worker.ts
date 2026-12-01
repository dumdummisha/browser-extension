/// <reference types="chrome" />
import { z } from 'zod'
import { incompatibilityMessage } from '../protocol/handshake.js'
import { type BridgeIncompatible, type ExtensionFrame, type HostFrame, NATIVE_HOST_NAME } from '../protocol/messages.js'
import {
  type CaptureHealth,
  chunkCount,
  chunkRange,
  type DownloadResult,
  FILE_DOWNLOAD_MAX_BYTES,
  NO_SLACK_TAB_ERROR,
  type PreparedUpload,
  SLACK_BRIDGE_METHODS,
  type SlackAccount,
  slackAccountId,
  type SlackAnswer,
  type SlackBridgeMethod,
  type SlackBridgeResult,
  type SlackIdentity,
  SlackIdentitySchema,
  type SlackMessageFrame,
  type SlackMethod,
  type SlackUploadMethod,
} from '../protocol/slack.js'
import type { BridgeStatus } from '../protocol/status.js'
import { borrowedQueryString, freshRequestId } from '../service-worker/borrowed-query.js'
import { answerRequest, type IAbandonment, type IPartChannel, PartCredit } from '../service-worker/bridge-requests.js'
import {
  FOLDER_CHECK_TIMEOUT_MS,
  type FolderManifestRead,
  folderManifestRead,
  type FolderVersionDecision,
  folderVersionDecision,
} from '../service-worker/folder-version.js'
import { Forwarder } from '../service-worker/forwarder.js'
import { HostHandshake } from '../service-worker/host-handshake.js'
import {
  captureHealthOf,
  type ClientQueries,
  ObservedMessageSchema,
  RelayClientQuerySchema,
} from '../service-worker/observed-message.js'
import { openPendingQueue, PendingQueueWriter } from '../service-worker/pending-queue-writer.js'
import { attachRelay, type IRelayScripting, probeRelay, RelayProbeSchema } from '../service-worker/relay-attachment.js'
import { decideInRecord, openReloadRecord } from '../service-worker/reload-record.js'
import { type PacedSend, paceGapMs, RequestPace } from '../service-worker/request-pace.js'
import { serially } from '../service-worker/serially.js'
import { type ISlackPage, SlackClientObserver } from '../service-worker/slack-client-observer.js'
import {
  fetchSlackFile,
  type SlackDownloadFailure,
  type SlackDownloadResult,
} from '../service-worker/slack-download.js'
import { slackEventOf } from '../service-worker/slack-frame.js'
import {
  isAnsweredBySlack,
  isNothingSent,
  runSlackPageCommand,
  type SlackPageCommand,
  type SlackPageFailure,
  type SlackPageResult,
  SlackPageResultSchema,
} from '../service-worker/slack-page.js'
import {
  CAPTURE_QUERY,
  CLIENT_QUERY,
  RECONNECT_ALARM,
  RECONNECT_PERIOD_MINUTES,
  RELAY_RUNNING_KEY,
  RELAY_SCRIPT,
  SLACK_ORIGIN,
  SLACK_REQUEST_URLS,
  SLACK_TAB_URL,
} from './config.js'
import { startTabTracking, TAB_HANDLERS } from './tab-commands.js'

// The service worker: the native port to the host, the pending queue and its forwarding, the status, the Slack bridge
// methods, each run for the account it names only while a Slack tab is signed in as it, at a person's pace
// (request-pace.ts): a Web API call and an upload in that tab, a private file's download from the worker itself; and the
// tab commands of the browser tools (tab-commands.ts). What the page reports is data: it becomes events and status,
// never a native command, and the client query its relay holds only shapes the envelope of a Web API call the Misha
// app asked for (callSlack).

// zod compiles its parsers with new Function unless told not to, and an extension's CSP refuses that.
z.config({ jitless: true })

// The extension's version, which the build compiles in from the version it writes into the manifest
// (scripts/build-extension.js).
declare const EXTENSION_VERSION: string

type Handlers = {
  [TMethod in SlackBridgeMethod]: (
    params: unknown,
    abandonment: IAbandonment,
    parts: IPartChannel
  ) => SlackBridgeResult<TMethod> | Promise<SlackBridgeResult<TMethod>>
}

type IdentifiedTab = chrome.tabs.Tab & { id: number }

let port: chrome.runtime.Port | null = null

// Whether the version check of this start let the worker go on to the bridge (checkFolderVersion).
let isFolderChecked = false

// One native port and its handshake. Normal frames go out on a link only while its handshake is ready, which it stops
// being for good once the port turns incompatible or disconnects.
interface INativeLink {
  readonly port: chrome.runtime.Port
  readonly handshake: HostHandshake
}

// The link a listener attached on, whose events and status the forwarder and the status pushes send; null while no
// listener is attached on a ready link.
let listenerLink: INativeLink | null = null

// A request of a link while it runs: the controller a cancel from the relay aborts, and the credit its part acks grant.
interface IRunningRequest {
  readonly controller: AbortController
  readonly credit: PartCredit
}

const isReady = (link: INativeLink): boolean => link.handshake.state === 'ready'

// Sends a normal frame on the link, and nothing once its handshake is no longer ready.
const postOn = (link: INativeLink, frame: ExtensionFrame): void => {
  if (isReady(link)) {
    link.port.postMessage(frame)
  }
}

// An upload's pushed chunks, by the id of its transfer, until it is prepared. A service worker restart drops them, and
// the app starts over.
const uploads = new Map<string, Map<number, string>>()

// Every request the transport sends Slack, at a person's pace.
const pace = new RequestPace(() => paceGapMs(Math.random))

// What Slack's client sends from its own pages, beside the requests the transport sends there.
const clientObserver = new SlackClientObserver(SLACK_ORIGIN, () => {
  void pushStatus()
})

const SLACK_REQUESTS: chrome.webRequest.RequestFilter = { urls: SLACK_REQUEST_URLS, types: ['xmlhttprequest'] }

// Where a request the observer may have taken can end: anywhere, since Chrome matches a filter against the request's
// address at each event, and a redirect can carry a request of Slack's page off Slack's hosts, where SLACK_REQUESTS
// would never report its end. The extension's host access covers every address (manifest.json host_permissions).
const REQUEST_ENDINGS: chrome.webRequest.RequestFilter = { urls: ['<all_urls>'], types: ['xmlhttprequest'] }

const slackTabs = async (): Promise<IdentifiedTab[]> =>
  (await chrome.tabs.query({ url: SLACK_TAB_URL })).filter((tab): tab is IdentifiedTab => tab.id !== undefined)

// What the command answered in the target's page, unchecked (undefined when it answered nothing), and the document it
// ran in.
const injected = async (
  target: chrome.scripting.InjectionTarget,
  command: SlackPageCommand
): Promise<{ readonly documentId: string; readonly answered: unknown }> => {
  const [injection] = await chrome.scripting.executeScript({
    target,
    world: 'MAIN',
    func: runSlackPageCommand,
    args: [command],
  })

  if (injection === undefined) {
    throw new Error(`The Slack page in tab ${target.tabId} ran nothing`)
  }

  return { documentId: injection.documentId, answered: injection.result }
}

// What each failure code of a Slack page says (slack-page.ts SLACK_PAGE_FAILURES). Worded here, so no error quotes the
// page or a response.
const PAGE_FAILURE_TEXT: Readonly<Record<SlackPageFailure, string>> = {
  'client-state-unreadable': "Slack's saved client state does not read",
  'no-api-session': "Slack's client keeps no API session for the workspace",
  'no-api-address': "Slack's client keeps no Slack API address for the workspace",
  'no-client-query':
    "Misha hasn't seen Slack in this tab make a request to this workspace yet. Wait for Slack to finish loading, then try again.",
  'activity-session-unreadable':
    "Slack's own client would fail on its saved activity sessions for the workspace, so nothing was sent",
  'deadline-passed': "The caller's deadline passed before the request went out, so nothing was sent",
  'api-unreachable': "Slack's Web API could not be reached",
  'api-refused': "Slack's Web API refused the call",
  'api-no-answer': "Slack's Web API answered no JSON object with a boolean ok",
  'upload-unreachable': 'The upload URL could not be reached or answered a redirect',
  'uncaught': 'The command failed in the page',
}

// What the command answered, read, a failure included. Every error here is worded by the service worker: an answer
// that does not read gets a fixed message, since zod's would quote the keys the answer holds.
const readPageResult = (tabId: number, answered: unknown): SlackPageResult => {
  if (answered === undefined) {
    throw new Error(`The Slack page in tab ${tabId} answered nothing`)
  }

  const result = SlackPageResultSchema.safeParse(answered)
  if (!result.success) {
    throw new Error(`The Slack page in tab ${tabId} answered what does not read`)
  }

  return result.data
}

// The result, unless it is a failure, which becomes an error worded from its code and status.
const unlessFailed = (tabId: number, command: SlackPageCommand, result: SlackPageResult): SlackPageResult => {
  const failedCommand = `The Slack page in tab ${tabId} failed ${command.kind}`

  if (result.kind === 'failed') {
    const { failure, status } = result
    const refusal = status === null ? '' : ` (HTTP ${status})`
    throw new Error(`${failedCommand}: ${PAGE_FAILURE_TEXT[failure]}${refusal}`)
  }

  return result
}

const unexpected = (result: SlackPageResult): Error => new Error(`The Slack page answered ${result.kind}`)

// Who the target's page is signed in as, from Slack's client state, and the document that was read in: only the ids
// and the workspace's name leave the page. A page the extension cannot script (discarded, still loading, an error page,
// a document that is gone) shows no account; an answer that does not read is an error.
const identityRead = async (
  target: chrome.scripting.InjectionTarget
): Promise<{ readonly page: ISlackPage; readonly identity: SlackIdentity | null } | null> => {
  const command: SlackPageCommand = { kind: 'identity' }
  const injection = await injected(target, command).catch(() => null)
  if (injection === null) {
    return null
  }

  const result = unlessFailed(target.tabId, command, readPageResult(target.tabId, injection.answered))
  if (result.kind !== 'identity') {
    throw unexpected(result)
  }

  const identity =
    result.identity === null ? null : SlackIdentitySchema.parse({ ...result.identity, tabId: target.tabId })

  return { page: { tabId: target.tabId, documentId: injection.documentId }, identity }
}

const identityOf = async (target: chrome.scripting.InjectionTarget): Promise<SlackIdentity | null> =>
  (await identityRead(target))?.identity ?? null

// A tab with no relay to answer is detached: one whose page loaded before the extension did, or one this worker has not
// given a new relay yet since the extension reloaded (attachRelays).
const captureOf = (tabId: number): Promise<CaptureHealth> =>
  chrome.tabs.sendMessage(tabId, CAPTURE_QUERY).then(
    (answer: unknown) => captureHealthOf(tabId, answer),
    (): CaptureHealth => ({ tabId, state: 'detached' })
  )

// The relay's injection, bound to the top document the probe ran in (relay-attachment.ts). A tab whose page the
// extension cannot script (still loading, an error page, a document that is gone) holds no document to probe, as for
// identityOf.
const relayScripting: IRelayScripting = {
  probe: async (tabId) => {
    const injections = await chrome.scripting
      .executeScript({ target: { tabId }, world: 'ISOLATED', func: probeRelay, args: [RELAY_RUNNING_KEY] })
      .catch(() => null)

    const [injection] = injections ?? []
    if (injection === undefined) {
      return null
    }

    return { documentId: injection.documentId, probe: RelayProbeSchema.parse(injection.result) }
  },
  inject: async (tabId, documentId, file) => {
    await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, files: [file] })
  },
}

// Chrome puts the manifest's content scripts only into documents that load after the extension did, and cuts the relay
// of every open tab off from the extension once it reloads, updates or is turned off and on, which starts a new worker.
// The observer a tab loaded with keeps watching Slack's socket and keeping the client's query, so each open Slack page
// with no relay of this load of the extension gets a new one, which asks the observer for a channel of its own
// (capture-handshake.ts). A page that loaded before the extension did, or with an observer that answers only its first
// relay, gives the new relay no channel, and stays detached until it reloads. A discarded tab holds no page, and runs
// the manifest's scripts once it loads again. Every tab's attempt runs at once, and each failure is taken as that tab's
// outcome, so the answer comes once every attempt settled: the tabs whose attempt failed, each with its error.
const attachRelays = async (): Promise<readonly { readonly tabId: number; readonly error: unknown }[]> => {
  const tabs = (await slackTabs()).filter((tab) => !tab.discarded)

  const failures = await Promise.all(
    tabs.map(({ id }) =>
      attachRelay(relayScripting, id, SLACK_ORIGIN, RELAY_SCRIPT).then(
        () => null,
        (error: unknown) => ({ tabId: id, error })
      )
    )
  )

  return failures.filter((failure) => failure !== null)
}

// The client queries the page's relay holds for that document, by the origin of each workspace API; null when no relay
// of this load answers there (none was attached, or the tab navigated since its identity was read), when its relay has
// none to give (relay.ts), or when it answered what does not read. The relay answers at once, or once its observer's
// greeting, already queued on its port, is read. A worker Chrome stopped and started again finds the relays of its load
// still running, so its startup pass attaches none and settles at once.
const relayQueries = async (page: ISlackPage): Promise<ClientQueries | null> => {
  await Promise.allSettled([relaysAttached])

  const answer: unknown = await chrome.tabs
    .sendMessage(page.tabId, CLIENT_QUERY, { documentId: page.documentId })
    .catch(() => null)

  const read = RelayClientQuerySchema.safeParse(answer)

  return read.success ? read.data.queries : null
}

// The pages signed in as the account, each in the document its identity was read in.
const signedInPages = async (account: SlackAccount): Promise<ISlackPage[]> => {
  const reads = await Promise.all((await slackTabs()).map(({ id }) => identityRead({ tabId: id })))

  return reads.flatMap((read) =>
    read?.identity?.teamId === account.teamId && read.identity.userId === account.userId ? [read.page] : []
  )
}

// A command for a page, and what its request is known by while it runs (slack-request-shape.ts requestKeyOf).
interface IPageRequest {
  readonly key: string
  readonly command: SlackPageCommand
}

// Runs the request's command in the page's document and in no other: one the tab has navigated to since fails the
// injection. While it runs, the observer takes the request it sends as Misha's, never as one of the client's, and checks
// it once the command settled.
// The command is handed to the page with nothing asynchronous before it, so the pace's check that its caller still
// waits comes right before the hand-off, from which the pace counts the request as sent (request-pace.ts). unsent: tells
// the pace that the page's result, read, shows nothing went out to Slack. A page that held no client query for the
// workspace answers its no-client-query failure as the result, as one signed in as another account answers
// other-account, so inSlackTab can try the next page; every other failure is thrown.
const requestInPage = async (
  page: ISlackPage,
  { key, command }: IPageRequest,
  unsent: () => void
): Promise<SlackPageResult> => {
  // Only a Web API call's key, its fresh request id, is this request's alone; an upload's is the address it posts to.
  const release = clientObserver.exclude(page, key, command.kind === 'call')
  let isAnswered = false

  try {
    const { answered } = await injected({ tabId: page.tabId, documentIds: [page.documentId] }, command)
    const result = readPageResult(page.tabId, answered)
    if (isNothingSent(result)) {
      unsent()
    }

    isAnswered = isAnsweredBySlack(result)

    return isUnqueried(result) ? result : unlessFailed(page.tabId, command, result)
  } finally {
    release(isAnswered)
  }
}

const isUnqueried = (result: SlackPageResult): boolean =>
  result.kind === 'failed' && result.failure === 'no-client-query'

// What a page needs before its turn to send: the function that builds its request inside send, or null when the page
// cannot send it, which skips the page without handing it anything.
type PageRequestPreparation = (page: ISlackPage) => Promise<(() => IPageRequest) | null>

// No page answered a request: the tabs skipped as needing a reload, and those whose page held no client query for the
// workspace.
interface IUnanswered {
  readonly kind: 'unanswered'
  readonly reloadTabs: readonly number[]
  readonly unqueriedTabs: readonly number[]
}

type SlackTabOutcome =
  | { readonly kind: 'answered'; readonly page: ISlackPage; readonly result: SlackPageResult }
  | IUnanswered

// Runs a request in a page signed in as the account and in no other, and answers the page with what it answered. Pages
// are tried one at a time, so a write goes out at most once: a page its preparation skips is handed nothing, and a
// page whose user changed since its identity was read (other-account) or that holds no client query for the workspace
// (no-client-query) sends nothing, so the next one is tried, while a page that fails during the command fails the
// call, since the command may have reached Slack. Each request goes out through send, at the pace of its turn, and is
// handed to the page only while its caller still waits; the page checks the deadline once more right before its fetch.
// The request is built as it goes, so its id is fresh, while a call's client query is the one its page's relay held
// when the call was prepared, before the pace's gap.
const inSlackTab = async (
  account: SlackAccount,
  send: PacedSend,
  prepare: PageRequestPreparation
): Promise<SlackTabOutcome> => {
  const reloadTabs: number[] = []
  const unqueriedTabs: number[] = []

  for (const page of await signedInPages(account)) {
    const requestFor = await prepare(page)
    if (requestFor === null) {
      reloadTabs.push(page.tabId)
      continue
    }

    const result = await send((unsent) => requestInPage(page, requestFor(), unsent))
    if (isUnqueried(result)) {
      unqueriedTabs.push(page.tabId)
    } else if (result.kind !== 'other-account') {
      return { kind: 'answered', page, result }
    }
  }

  return { kind: 'unanswered', reloadTabs, unqueriedTabs }
}

// A Web API call in a page: prepared with the client queries the page's relay holds, and skipped when it has none to
// give; then built inside send, with a fresh request id and, for each workspace API, the query its client called it
// with.
const callPreparation =
  (
    account: SlackAccount,
    method: SlackMethod | SlackUploadMethod,
    params: Readonly<Record<string, string>>,
    deadline: number
  ): PageRequestPreparation =>
  async (page) => {
    const clientQueries = await relayQueries(page)
    if (clientQueries === null) {
      return null
    }

    return () => {
      const requestId = freshRequestId()

      const queries = Object.fromEntries(
        Object.entries(clientQueries).map(([origin, query]): [string, string] => [
          origin,
          borrowedQueryString(query, requestId),
        ])
      )

      return { key: requestId, command: { kind: 'call', account, method, params, queries, deadline } }
    }
  }

// A Web API call no page answered: the failure of a page that held no client query for the workspace, whose observer
// works and only waits for Slack's client to call it; else the tabs to reload; else Slack's answer that no tab is
// signed in as the account.
const unansweredCall = (
  account: SlackAccount,
  { reloadTabs, unqueriedTabs }: IUnanswered
): { readonly ok: false; readonly error: typeof NO_SLACK_TAB_ERROR } => {
  const [unqueriedTab] = unqueriedTabs
  if (unqueriedTab !== undefined) {
    throw new Error(`The Slack page in tab ${unqueriedTab} failed call: ${PAGE_FAILURE_TEXT['no-client-query']}`)
  }

  if (reloadTabs.length > 0) {
    throw new Error(
      `No Slack tab signed in as ${slackAccountId(account)} can send Misha's calls until it is reloaded (tab ${reloadTabs.join(', tab ')}). Reload the Slack tab, then try again.`
    )
  }

  return { ok: false, error: NO_SLACK_TAB_ERROR }
}

const answerOf = (result: SlackPageResult): SlackAnswer => {
  if (result.kind !== 'answer') {
    throw unexpected(result)
  }

  return result.answer
}

const callSlack = (
  account: SlackAccount,
  method: SlackMethod | SlackUploadMethod,
  params: Readonly<Record<string, string>>,
  abandonment: IAbandonment
): Promise<SlackAnswer> =>
  pace.turn(account.teamId, abandonment, async (send) => {
    const outcome = await inSlackTab(account, send, callPreparation(account, method, params, abandonment.deadline))

    return outcome.kind === 'answered' ? answerOf(outcome.result) : unansweredCall(account, outcome)
  })

// The pushed chunks of an upload in order, or null when they do not add up to byteLength bytes.
const uploadParts = (chunks: ReadonlyMap<number, string> | undefined, byteLength: number): string[] | null => {
  if (chunks?.size !== chunkCount(byteLength)) {
    return null
  }

  const parts: string[] = []

  for (let index = 0; index < chunks.size; index += 1) {
    const part = chunks.get(index)
    const { start, end } = chunkRange(index, byteLength)
    if (part === undefined || Uint8Array.fromBase64(part).byteLength !== end - start) {
      return null
    }

    parts.push(part)
  }

  return parts
}

// The upload URL and the file's id files.getUploadURLExternal answered, or the error it refused the upload with.
const uploadTicketOf = (
  answer: SlackAnswer
): { readonly uploadUrl: URL; readonly fileId: string } | { readonly error: string } => {
  if (!answer.ok && typeof answer.error === 'string') {
    return { error: answer.error }
  }

  const { upload_url: uploadUrl, file_id: fileId } = answer
  const parsed = typeof uploadUrl === 'string' ? URL.parse(uploadUrl) : null
  if (!answer.ok || parsed === null || typeof fileId !== 'string') {
    throw new Error('files.getUploadURLExternal answered neither an upload URL with a file id nor an error')
  }

  return { uploadUrl: parsed, fileId }
}

const preparedUploadOf = (uploaded: SlackPageResult, fileId: string): PreparedUpload => {
  if (uploaded.kind === 'upload-refused') {
    return { ok: false, error: `The upload URL answered HTTP ${uploaded.status}` }
  }

  if (uploaded.kind === 'other-account') {
    return { ok: false, error: NO_SLACK_TAB_ERROR }
  }

  if (uploaded.kind !== 'uploaded') {
    throw unexpected(uploaded)
  }

  return { ok: true, fileId }
}

// An upload's two stages in one turn of the pace: the upload URL, then, a gap later, the bytes, from the page that took
// the ticket; a page whose user changed since sends nothing.
const uploadToSlack = (
  account: SlackAccount,
  params: { readonly filename: string; readonly length: string },
  chunks: readonly string[],
  abandonment: IAbandonment
): Promise<PreparedUpload> =>
  pace.turn(account.teamId, abandonment, async (send) => {
    const { deadline } = abandonment
    const ticketRequest = callPreparation(account, 'files.getUploadURLExternal', params, deadline)
    const answered = await inSlackTab(account, send, ticketRequest)
    if (answered.kind === 'unanswered') {
      return unansweredCall(account, answered)
    }

    const ticket = uploadTicketOf(answerOf(answered.result))
    if ('error' in ticket) {
      return { ok: false, error: ticket.error }
    }

    const { href } = ticket.uploadUrl
    const { filename } = params

    const bytesRequest: IPageRequest = {
      key: href,
      command: { kind: 'upload', account, uploadUrl: href, filename, chunks, deadline },
    }

    const uploaded = await send((unsent) => requestInPage(answered.page, bytesRequest, unsent))

    return preparedUploadOf(uploaded, ticket.fileId)
  })

// What each failure code of a download says, with the bytes that had arrived (slack-download.ts SlackDownloadFailure).
// Worded here, so no error quotes a response.
const DOWNLOAD_FAILURE_TEXT: Readonly<Record<SlackDownloadFailure, (receivedBytes: number) => string>> = {
  'deadline-passed': () => PAGE_FAILURE_TEXT['deadline-passed'],
  'caller-gone': () => "The caller gave up before the file's request went out, so nothing was sent",
  'file-unreachable': () =>
    'Slack could not be reached for the file: no response came, as a network failure or a request the browser blocked causes (a connection error, for example)',
  'file-refused': () => 'Slack refused the file',
  'file-bytes-lost': (receivedBytes) =>
    `The file's bytes stopped arriving after ${receivedBytes} bytes, so no complete file was returned`,
  'part-undelivered': (receivedBytes) =>
    `A part of the file could not be passed to the native host after ${receivedBytes} bytes had arrived, so the download was stopped`,
  'transfer-deadline-passed': (receivedBytes) =>
    `The caller's deadline passed after ${receivedBytes} bytes of the file had arrived, so the download was stopped and no complete file was returned`,
  'transfer-abandoned': (receivedBytes) =>
    `The caller gave up after ${receivedBytes} bytes of the file had arrived, so the download was stopped`,
}

// The download's answer: the file's length, or the refusal of a file that passed the limit. Any other end becomes an
// error worded from its code, bytes and status, or from the scheme and host a response from elsewhere came from, or
// that the browser gave no address that reads.
const downloadResultOf = (result: SlackDownloadResult): DownloadResult => {
  if (result.kind === 'file') {
    return { ok: true, byteLength: result.byteLength }
  }

  if (result.kind === 'too-large') {
    return {
      ok: false,
      failure: 'file-too-large',
      limitBytes: FILE_DOWNLOAD_MAX_BYTES,
      receivedBytes: result.receivedBytes,
    }
  }

  if (result.kind === 'failed') {
    const refusal = result.status === null ? '' : ` (HTTP ${result.status})`
    throw new Error(`${DOWNLOAD_FAILURE_TEXT[result.failure](result.receivedBytes)}${refusal}`)
  }

  throw new Error(
    result.endedAt === null
      ? 'The response for the file came from an address that does not read as a URL with a host, so its bytes were not taken'
      : `Slack redirected the file to ${result.endedAt}, away from https://files.slack.com, so its bytes were not taken`
  )
}

// A download whose request never went out, which leaves its workspace no gap.
const isUnsent = (result: SlackDownloadResult): boolean =>
  result.kind === 'failed' && (result.failure === 'deadline-passed' || result.failure === 'caller-gone')

const noSlackTab = (account: SlackAccount): Error =>
  new Error(`${NO_SLACK_TAB_ERROR}: no open Slack tab is signed in as ${slackAccountId(account)}`)

// What the target's page answered the account's eligibility check; null for a page the extension cannot script, which
// shows no account, as for identityRead.
const eligibilityIn = async (
  target: chrome.scripting.InjectionTarget,
  account: SlackAccount
): Promise<SlackPageResult | null> => {
  const injection = await injected(target, { kind: 'eligibility', account }).catch(() => null)

  return injection === null ? null : readPageResult(target.tabId, injection.answered)
}

// Throws unless an open Slack tab is signed in as the account with the API session the page's calls need (its saved
// token, and an address on a workspace's Slack host), which the page checks so that neither leaves it. Every tab is
// asked at once, and one eligible page admits the download. Otherwise the first page that answered for the account
// refuses it with that page's reason; with none, no tab is signed in as the account.
const assertEligible = async (account: SlackAccount): Promise<void> => {
  const answers = await Promise.all(
    (await slackTabs()).map(async ({ id }) => ({ tabId: id, result: await eligibilityIn({ tabId: id }, account) }))
  )
  if (answers.some(({ result }) => result?.kind === 'eligible')) {
    return
  }

  const [refusal] = answers.flatMap(({ tabId, result }) =>
    result === null || result.kind === 'other-account' ? [] : [{ tabId, result }]
  )
  if (refusal === undefined) {
    throw noSlackTab(account)
  }

  const { tabId, result } = refusal
  if (result.kind !== 'failed') {
    throw unexpected(result)
  }

  throw new Error(`The Slack page in tab ${tabId} refused the download: ${PAGE_FAILURE_TEXT[result.failure]}`)
}

// A private file, fetched by the service worker in a turn of the workspace's pace, and only for an account eligible
// for it (assertEligible): when the turn starts, so a download no tab would make waits no gap, and again right before
// the fetch, after the gap, where the page that ran a download used to check its account and session. A download for
// an account no longer eligible, or whose caller gave up or whose deadline passed before the fetch, sends nothing. The
// turn lasts until the download helper settles, the last part's acknowledgement and the read that finds
// the body's end included. The fetch, the body's read and the wait for credit stop at the deadline; the
// eligibility checks before them are not interrupted by it.
const downloadFromSlack = (
  account: SlackAccount,
  url: string,
  abandonment: IAbandonment,
  parts: IPartChannel
): Promise<DownloadResult> =>
  pace.turn(account.teamId, abandonment, async (send) => {
    await assertEligible(account)

    const result = await send(async (unsent) => {
      try {
        await assertEligible(account)
      } catch (error) {
        unsent()
        throw error
      }

      const fetched = await fetchSlackFile(url, abandonment, parts)
      if (isUnsent(fetched)) {
        unsent()
      }

      return fetched
    })

    return downloadResultOf(result)
  })

const slackHandlers: Handlers = {
  slackCall: (raw, abandonment) => {
    const { account, method, params } = SLACK_BRIDGE_METHODS.slackCall.params.parse(raw)

    return callSlack(account, method, params, abandonment)
  },
  slackDownload: (raw, abandonment, parts) => {
    const { account, url } = SLACK_BRIDGE_METHODS.slackDownload.params.parse(raw)

    return downloadFromSlack(account, url, abandonment, parts)
  },
  slackUploadChunk: (raw) => {
    const { uploadId, index, data } = SLACK_BRIDGE_METHODS.slackUploadChunk.params.parse(raw)
    const chunks = uploads.get(uploadId) ?? new Map<number, string>()
    chunks.set(index, data)
    uploads.set(uploadId, chunks)

    return {}
  },
  slackUploadPrepare: async (raw, abandonment) => {
    const { account, uploadId, filename, byteLength } = SLACK_BRIDGE_METHODS.slackUploadPrepare.params.parse(raw)
    const parts = uploadParts(uploads.get(uploadId), byteLength)
    uploads.delete(uploadId)

    if (parts === null) {
      return { ok: false, error: `The chunks pushed for upload ${uploadId} do not add up to ${byteLength} bytes` }
    }

    return uploadToSlack(account, { filename, length: String(byteLength) }, parts, abandonment)
  },
  slackUploadFinish: (raw, abandonment) => {
    const { account, fileId, title, channel, threadTs, initialComment } =
      SLACK_BRIDGE_METHODS.slackUploadFinish.params.parse(raw)

    return callSlack(
      account,
      'files.completeUploadExternal',
      {
        files: JSON.stringify([{ id: fileId, title }]),
        channel_id: channel,
        ...(threadTs === null ? {} : { thread_ts: threadTs }),
        ...(initialComment === null ? {} : { initial_comment: initialComment }),
      },
      abandonment
    )
  },
}

const handlers = { ...slackHandlers, ...TAB_HANDLERS }

const writer = new PendingQueueWriter(() => openPendingQueue(indexedDB), {
  onRestored: (events) => {
    for (const event of events) {
      forwarder.forward(event)
    }
  },
  onHealthChange: () => {
    void pushStatus()
  },
})

// The forwarder runs only between a listener attaching on a ready link and that link's end (stopPortTraffic).
const forwarder = new Forwarder(
  (event) => {
    if (listenerLink !== null) {
      postOn(listenerLink, event)
    }
  },
  (id) => writer.isPending(id)
)

const statusQueue = serially()
const intake = serially()

const statusSnapshot = async (): Promise<BridgeStatus> => {
  await writer.settled()
  const tabs = await slackTabs()

  const [identities, captures] = await Promise.all([
    Promise.all(tabs.map(({ id }) => identityOf({ tabId: id }))),
    Promise.all(tabs.map(({ id }) => captureOf(id))),
  ])

  return {
    type: 'status',
    identities: identities.filter((identity) => identity !== null),
    captures,
    queue: writer.health(),
    parity: clientObserver.parity(),
  }
}

// Status goes only to a listener; snapshots go out in the order they were taken, each on the link it was taken for, and
// only while that link still has the listener and is ready.
const pushStatus = (): Promise<void> =>
  statusQueue(async () => {
    const link = listenerLink
    if (link === null) {
      return
    }

    const snapshot = await statusSnapshot()

    if (listenerLink === link) {
      postOn(link, snapshot)
    }
  })

// A listener attached on link: it gets the status, then every event still waiting for its ack. The events go out even
// when the status could not be taken, so nothing a tab reports can keep them from the app. The snapshot takes time,
// during which the link may turn incompatible or disconnect; the status is then not sent and the forwarder not attached,
// so the pending events wait for a listener on a ready link.
const attachListener = (link: INativeLink): Promise<void> =>
  statusQueue(async () => {
    if (!isReady(link)) {
      return
    }

    try {
      postOn(link, await statusSnapshot())
    } finally {
      if (isReady(link)) {
        listenerLink = link
        forwarder.attach(writer.pending())
      }
    }
  })

// A new message a Slack tab's observer saw in the document source, while the tab showed the captured account. It
// becomes an event only while that same document is still signed in as that account (slackEventOf): a document that is
// gone, or that moved to another workspace or user since, would key the message by an account it did not come to, so
// the message is dropped instead.
const admitFrame = async (
  source: chrome.scripting.InjectionTarget,
  captured: SlackAccount,
  message: SlackMessageFrame
): Promise<void> => {
  const event = slackEventOf(captured, await identityOf(source), message)
  if (event === null) {
    return
  }

  const admission = await writer.admit(event)
  if (admission === 'stored' || admission === 'held') {
    forwarder.forward(event)
  }
}

// A reply and its parts go back only on the link its request came on, while its leg is ready. A newer port belongs to a
// new relay, which numbers its requests from 1 again, so a reply sent there could reach a caller that never asked. Each
// request of the port runs in running, whose controller a cancel from the relay aborts and whose credit an ack of the
// request's part grants on this link only.
const onHostFrame = (link: INativeLink, running: Map<number, IRunningRequest>, frame: HostFrame): void => {
  switch (frame.type) {
    case 'request': {
      const request: IRunningRequest = { controller: new AbortController(), credit: new PartCredit() }
      running.set(frame.id, request)

      const parts: IPartChannel = {
        send: (index, bytes) => postOn(link, { type: 'reply-part', id: frame.id, index, data: bytes.toBase64() }),
        credit: (index, signal) => request.credit.wait(index, signal),
      }

      void answerRequest(handlers, frame, request.controller.signal, parts).then((reply) => {
        running.delete(frame.id)
        postOn(link, reply)
      })

      return
    }
    case 'cancel':
      running.get(frame.id)?.controller.abort()
      return
    case 'part-ack':
      running.get(frame.id)?.credit.grant(frame.index)
      return
    case 'ack':
      // Redelivery stops once the event is no longer pending: a held one at once, a stored one once its deletion
      // commits, so a deletion that fails leaves the event forwarded again.
      void writer.ack(frame.id).then((isRemoved) => {
        if (isRemoved) {
          forwarder.settle(frame.id)
        }
      })

      return
    case 'listener':
      void attachListener(link)
  }
}

// The requests of a link whose callers can no longer take a reply are aborted, and a listener attached on it is gone.
const stopPortTraffic = (link: INativeLink, running: Map<number, IRunningRequest>): void => {
  for (const { controller } of running.values()) {
    controller.abort()
  }

  running.clear()

  if (listenerLink === link) {
    listenerLink = null
    forwarder.detach()
  }
}

// The extension's badge and title show the latest incompatibility of its native leg, kept through disconnects until a
// later handshake agrees, which clears them.
const showIncompatibility = (diagnostic: BridgeIncompatible | null): void => {
  const { name } = chrome.runtime.getManifest()
  void chrome.action.setBadgeText({ text: diagnostic === null ? '' : '!' })
  void chrome.action.setTitle({ title: diagnostic === null ? name : `${name}: ${incompatibilityMessage(diagnostic)}` })
}

// The version in the extension's folder, read from its manifest.json on disk: chrome.runtime.getManifest() answers the
// manifest the browser loaded the extension with, not the file. An abandoned check (signal) aborts the fetch.
const readFolderManifest = async (signal: AbortSignal): Promise<FolderManifestRead> => {
  try {
    const response = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store', signal })

    return folderManifestRead(await response.json())
  } catch (error) {
    signal.throwIfAborted()

    return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
}

// Acts on a decision: true once the worker reloads the extension, false when it goes on, and a rejection with the
// reason when the check could not decide. An abandoned check (signal) never reloads.
const actOn = (decision: FolderVersionDecision, signal: AbortSignal): boolean => {
  if (decision.kind === 'current') {
    return false
  }

  if (decision.kind === 'reload') {
    signal.throwIfAborted()
    chrome.runtime.reload()

    return true
  }

  throw new Error(
    decision.kind === 'unreadable'
      ? `The service worker could not read its folder's manifest.json, so it did not check its version: ${decision.reason}`
      : `The extension's folder holds version ${decision.folderVersion}, for which an automatic reload was already ` +
          `attempted, but its service worker still runs ${EXTENSION_VERSION}. Click Reload on the extension's card on ` +
          'the extensions page.'
  )
}

// Resolves whether the worker reloads the extension because its folder holds another version than the one built into
// it (folder-version.ts). The reload record is opened only when the versions differ, and asked in one transaction
// (reload-record.ts). A check that cannot decide rejects with the reason, and the worker goes on as it is.
const checkFolderVersion = async (signal: AbortSignal): Promise<boolean> => {
  const folder = await readFolderManifest(signal)
  // Without the record, a reload decision only says that the versions differ.
  const unrecorded = folderVersionDecision(EXTENSION_VERSION, folder, null)
  if (unrecorded.kind !== 'reload') {
    return actOn(unrecorded, signal)
  }

  const database = await openReloadRecord(indexedDB, signal)

  try {
    const decide = (reloadedFor: string | null): FolderVersionDecision =>
      folderVersionDecision(EXTENSION_VERSION, folder, reloadedFor)

    return actOn(await decideInRecord(database, decide, signal), signal)
  } finally {
    database.close()
  }
}

// Runs the start's version check within FOLDER_CHECK_TIMEOUT_MS: settles with the check, or rejects once the bound
// passes, abandoning the check through its signal so nothing of it acts afterwards.
const boundedFolderCheck = (): Promise<boolean> => {
  const abandonment = new AbortController()
  const timer = setTimeout(() => {
    abandonment.abort(
      new Error(
        `The service worker's version check did not finish within ${FOLDER_CHECK_TIMEOUT_MS} ms, so it went on ` +
          'without it'
      )
    )
  }, FOLDER_CHECK_TIMEOUT_MS)

  const abandoned = new Promise<never>((_resolve, reject) => {
    abandonment.signal.addEventListener('abort', () => reject(abandonment.signal.reason), { once: true })
  })

  return Promise.race([checkFolderVersion(abandonment.signal), abandoned]).finally(() => clearTimeout(timer))
}

// The bridge, once the version check let the worker go on: the alarm reconnects only from then.
const connectOnceChecked = (): void => {
  if (isFolderChecked) {
    connect()
  }
}

const startBridge = (): void => {
  isFolderChecked = true
  connect()
}

// An open native port keeps the service worker alive; once it drops, the alarm reconnects. A port whose leg is
// incompatible stays open, so the alarm leaves it be, until the host goes away or the extension reloads. The port's
// listeners go in before the extension's hello.
const connect = (): void => {
  if (port !== null) {
    return
  }

  const opened = chrome.runtime.connectNative(NATIVE_HOST_NAME)
  const running = new Map<number, IRunningRequest>()

  const link: INativeLink = {
    port: opened,
    handshake: new HostHandshake(
      { role: 'extension', componentVersion: chrome.runtime.getManifest().version },
      {
        send: (frame) => opened.postMessage(frame),
        onReady: () => showIncompatibility(null),
        onIncompatible: (diagnostic) => {
          stopPortTraffic(link, running)
          showIncompatibility(diagnostic)
        },
      }
    ),
  }

  opened.onMessage.addListener((message: unknown) => {
    const frame = link.handshake.receive(message)
    if (frame !== null) {
      onHostFrame(link, running, frame)
    }
  })

  // A port that dropped took its relay with it, and every caller of its requests lost the connection.
  opened.onDisconnect.addListener(() => {
    port = null
    link.handshake.close()
    stopPortTraffic(link, running)
  })

  port = opened
  link.handshake.start()
}

// Only the relay in a Slack tab's top frame sends messages here. A frame is answered once its admission ran, and only
// then does the relay tell the page's observer that the frame was taken (capture-handshake.ts); until then the observer
// holds it, so a frame this worker never took reaches the relay that replaces the tab's relay if the extension reloads.
chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  const tabId = sender.tab?.id
  const { documentId } = sender
  if (tabId === undefined || documentId === undefined || sender.origin !== SLACK_ORIGIN || sender.frameId !== 0) {
    throw new Error(`A message came from outside a Slack tab's relay (${sender.origin ?? 'no origin'})`)
  }

  const observed = ObservedMessageSchema.parse(message)
  if (observed.kind === 'capture') {
    void pushStatus()
    return false
  }

  void intake(() => admitFrame({ tabId, documentIds: [documentId] }, observed.account, observed.frame)).then(() => {
    sendResponse()
  })

  return true
})

// The listeners register when the service worker starts, as Chrome needs them to wake the worker. Chrome hands each
// request's body and headers (the token and the cookie among them) to the listeners, which keep only what the
// observer's rules keep (slack-request-shape.ts). extraHeaders adds the headers the browser sets itself.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    clientObserver.requestStarted(details)
  },
  SLACK_REQUESTS,
  ['requestBody']
)

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    clientObserver.headersSent(details)
  },
  SLACK_REQUESTS,
  ['requestHeaders', 'extraHeaders']
)

// Chrome's webRequest reference guarantees onCompleted or onErrorOccurred as a request's last event, except for a
// request redirected to a data: URL, whose last event is onBeforeRedirect, so that redirect ends it too.
chrome.webRequest.onCompleted.addListener(({ requestId }) => {
  clientObserver.requestEnded(requestId)
}, REQUEST_ENDINGS)

chrome.webRequest.onErrorOccurred.addListener(({ requestId }) => {
  clientObserver.requestEnded(requestId)
}, REQUEST_ENDINGS)

chrome.webRequest.onBeforeRedirect.addListener(({ requestId, redirectUrl }) => {
  if (redirectUrl.startsWith('data:')) {
    clientObserver.requestEnded(requestId)
  }
}, REQUEST_ENDINGS)

chrome.tabs.onRemoved.addListener(() => {
  void pushStatus()
})

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if ((change.url !== undefined || change.status === 'complete') && tab.url?.startsWith(`${SLACK_ORIGIN}/`) === true) {
    void pushStatus()
  }
})

startTabTracking()
void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: RECONNECT_PERIOD_MINUTES })
chrome.alarms.onAlarm.addListener(connectOnceChecked)
void writer.recover()

// The pass of attachRelays the service worker makes when it starts, which a Web API call waits for before it asks any
// relay (relayQueries). It settles only once every tab's attempt has, so a tab whose attempt fails early cannot let a
// call ask another tab whose new relay is still going in, and take that tab for one to reload. A tab whose attempt
// failed has no relay of this load to answer, and a call skips it as one to reload; the failure is thrown on its own,
// so Chrome lists it with the extension's errors.
const relaysAttached = attachRelays()

void relaysAttached.then((failures) => {
  if (failures.length > 0) {
    const tabs = failures.map(({ tabId }) => tabId).join(', tab ')
    throw new AggregateError(
      failures.map(({ error }) => error),
      `No relay could be attached in Slack tab ${tabs}`
    )
  }
})

// Before anything that needs the bridge, the worker checks that it runs the version in its folder. A check that could
// not decide changes nothing: the worker opens the bridge and throws the reason on its own, so Chrome lists it with
// the extension's errors.
boundedFolderCheck().then(
  (isReloading) => {
    if (!isReloading) {
      startBridge()
    }
  },
  (error: unknown) => {
    startBridge()
    throw error
  }
)
