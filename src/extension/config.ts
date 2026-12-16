// Chrome's minimum alarm period. An open native port keeps the service worker alive, so the alarm only matters while
// the host is not installed yet or has stopped.
export const RECONNECT_ALARM = 'reconnect'
export const RECONNECT_PERIOD_MINUTES = 0.5

export const SLACK_ORIGIN = 'https://app.slack.com'
export const SLACK_TAB_URL = `${SLACK_ORIGIN}/*`

// Slack's real-time socket (wss-primary.slack.com, opened by the page's own scripts on the main thread).
export const SLACK_SOCKET_HOSTNAME = /^wss-[a-z]+\.slack\.com$/u

// The workspace a Slack tab shows: the team in its /client/<team> path.
export const SLACK_CLIENT_PATH = /^\/client\/(?<teamId>[TE][A-Z0-9]+)/u

// Slack's saved client state in the page's localStorage: each workspace under teams, with its signed-in user_id.
export const SLACK_CLIENT_STATE_KEY = 'localConfig_v2'

// The messages the service worker sends a tab's relay: to learn its observer's socket state, and the client queries
// its observer keeps, which a Web API call goes out with (service-worker.ts callSlack).
export const CAPTURE_QUERY = 'misha-capture-query'
export const CLIENT_QUERY = 'misha-client-query'

// The relay's bundle, as the manifest names it, which the service worker injects into an open Slack tab whose relay it
// cannot reach (service-worker.ts), and the mark a relay leaves in its isolated world so a second copy there leaves.
export const RELAY_SCRIPT = 'relay.js'
export const RELAY_RUNNING_KEY = 'mishaRelayRunning'
