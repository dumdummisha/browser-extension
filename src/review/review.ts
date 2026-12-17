import { z } from 'zod'
import { BridgeClient, RECONNECT_DELAY_MS, REQUEST_TIMEOUT_MS, SOCKET_PATH } from '../client/index.js'
import type { BridgeEvent } from '../protocol/events.js'
import {
  parseSlackAccountId,
  type SlackAccount,
  slackAccountId,
  type SlackIdentity,
  type SlackMethod,
} from '../protocol/slack.js'

// A walk through the extension for a store reviewer, without the Misha app: it connects to the native host's socket as
// the app does (src/client), shows the Slack account the extension sees, makes read calls through the signed-in Slack
// tab, waits for a message the reviewer sends to themselves and answers it in a thread. It waits for the extension and
// for that message until the reviewer stops it with Ctrl+C, and each Slack call within the client's request timeout.
//
// It becomes the host's listener, so it is not run while the Misha app is running. It acknowledges only the message it
// waits for: the extension keeps every other event and forwards it again, so the app receives it once it listens again.

const USAGE =
  'Usage: pnpm run review [slack:<team id>:<user id>], the account to use when several Slack tabs are signed in'

const AuthTestSchema = z.looseObject({ user: z.string(), team: z.string(), url: z.string() })
const ConversationOpenSchema = z.looseObject({ channel: z.looseObject({ id: z.string() }) })
const HistorySchema = z.looseObject({ messages: z.array(z.looseObject({})) })
const PostedSchema = z.looseObject({ ts: z.string() })

// Rejects an event the walk does not take, which leaves it unacknowledged in the extension's queue.
class LeftForTheApp extends Error {}

const say = (line: string): void => {
  process.stdout.write(`${line}\n`)
}

// The account the reviewer named, or null to take the only one signed in.
const requestedAccountOf = (args: readonly string[]): SlackAccount | null => {
  const [argument, ...rest] = args
  if (rest.length > 0) {
    throw new Error(USAGE)
  }

  return argument === undefined ? null : parseSlackAccountId(argument)
}

// Slack's answer to an allowlisted call, read with the fields this walk prints; a refusal fails with Slack's error.
const slackCall = async <TSchema extends z.ZodType>(
  client: BridgeClient,
  account: SlackAccount,
  method: SlackMethod,
  params: Readonly<Record<string, string>>,
  schema: TSchema
): Promise<z.output<TSchema>> => {
  const answer = await client.call(account, method, params)
  if (!answer.ok) {
    throw new Error(`Slack refused ${method}: ${answer.error ?? 'no error given'}`)
  }

  return schema.parse(answer)
}

// The first status that shows a signed-in Slack tab, or the bridge's incompatibility, whichever comes first.
const signedInIdentities = (client: BridgeClient): Promise<readonly SlackIdentity[]> =>
  new Promise((resolve, reject) => {
    const stopStatus = client.onStatus((status) => {
      if (status !== undefined && status.identities.length > 0) {
        stopStatus()
        stopState()
        resolve(status.identities)
      }
    })

    const stopState = client.onBridgeState(({ incompatibility }) => {
      if (incompatibility !== null) {
        stopStatus()
        stopState()
        reject(new Error(`The extension and this checkout do not match: ${JSON.stringify(incompatibility)}`))
      }
    })
  })

const accountOf = (identities: readonly SlackIdentity[], requested: SlackAccount | null): SlackIdentity => {
  const signedIn = identities.map((identity) => `  ${slackAccountId(identity)} (${identity.teamName})`).join('\n')

  const candidates =
    requested === null
      ? identities
      : identities.filter(({ teamId, userId }) => teamId === requested.teamId && userId === requested.userId)
  const [identity, ...others] = candidates
  if (identity === undefined || others.length > 0) {
    throw new Error(`Name one of the signed-in accounts:\n${signedIn}\n${USAGE}`)
  }

  return identity
}

const run = async (client: BridgeClient, requested: SlackAccount | null): Promise<void> => {
  const startedAt = Date.now() / 1000
  let expected: { readonly account: SlackAccount; readonly channel: string } | null = null
  let onMessage: (event: BridgeEvent) => void = () => undefined

  const message = new Promise<BridgeEvent>((resolve) => {
    onMessage = resolve
  })

  // Only a new message the account sent itself in its own DM after the walk started is acknowledged and ends the wait;
  // every other event stays queued for the app.
  client.listen((event) => {
    const isExpected =
      expected !== null &&
      event.account.teamId === expected.account.teamId &&
      event.account.userId === expected.account.userId &&
      event.frame.channel === expected.channel &&
      event.frame.user === expected.account.userId &&
      event.frame.subtype === undefined &&
      Number(event.frame.ts) > startedAt
    if (!isExpected) {
      return Promise.reject(new LeftForTheApp())
    }

    onMessage(event)

    return Promise.resolve()
  })

  say(
    `Waiting for Misha Browser at ${SOCKET_PATH}: open Chrome or Brave with the extension and sign in to Slack in a tab.`
  )
  say('Press Ctrl+C to stop.\n')

  const { teamId, userId, teamName } = accountOf(await signedInIdentities(client), requested)
  const account: SlackAccount = { teamId, userId }
  say(`1. The extension is connected, and a Slack tab is signed in as ${slackAccountId(account)} (${teamName}).`)

  const auth = await slackCall(client, account, 'auth.test', {}, AuthTestSchema)
  say(`2. auth.test through the Slack tab: ${auth.user} in ${auth.team}, ${auth.url}`)

  const opened = await slackCall(
    client,
    account,
    'conversations.open',
    { users: account.userId },
    ConversationOpenSchema
  )
  const channel = opened.channel.id
  const history = await slackCall(client, account, 'conversations.history', { channel }, HistorySchema)
  say(`3. conversations.history of your own DM (${channel}): ${history.messages.length} messages read.`)

  expected = { account, channel }
  say("4. In Slack, send yourself a message: open your own DM (your name, marked 'you', under Direct messages).")

  const received = await message
  say(`5. The extension forwarded your message: "${received.frame.text}"`)

  const reply = await slackCall(
    client,
    account,
    'chat.postMessage',
    {
      channel,
      thread_ts: received.frame.ts,
      text: 'Misha Browser review: your message reached the native host, and this reply went out through your Slack tab.',
    },
    PostedSchema
  )
  say(`6. chat.postMessage answered in its thread (${reply.ts}). The walk is done.`)
}

const client = new BridgeClient({
  socketPath: SOCKET_PATH,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  reconnectDelayMs: RECONNECT_DELAY_MS,
  onHandlerError: (event, error) => {
    if (error instanceof LeftForTheApp) {
      return
    }

    process.stderr.write(`The event ${event.id} was not handled: ${String(error)}\n`)
  },
})

try {
  await run(client, requestedAccountOf(process.argv.slice(2)))
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  await client.close()
}
