// A private Slack file, fetched by the service worker itself rather than by a Slack page. A page's fetch of
// files.slack.com is a cross-origin read from app.slack.com, which the browser lets the page see only when Slack's
// response allows the page's origin, and Slack sends that for some files and not for others. The extension's own
// context reads any response from a host its host access covers (manifest.json host_permissions), so the read does not
// depend on which files Slack allows. The request goes with the browser's cookies and no token: the browser sends each
// cookie only to the hosts its domain covers, so Slack's cookies, whose domain is slack.com, go to no other domain, a
// host a redirect leads to included.

// Where a private file's bytes are taken from: files.slack.com, the host of url_private and url_private_download in
// Slack's file object (docs.slack.dev/messaging/working-with-files), and the only host the protocol accepts a file's
// address on (protocol slack.ts FILE_URL_HOSTNAME).
const SLACK_FILE_ORIGINS: ReadonlySet<string> = new Set(['https://files.slack.com'])

// Why a download did not complete, as a fixed code, which the caller words (background.ts):
// - deadline-passed: the caller's deadline passed before the request went out, so nothing was sent
// - file-unreachable: fetch rejected, so no response came (a network failure, or a request the browser blocked)
// - file-refused: the response came from a Slack file origin with a status other than 2xx
// - file-bytes-lost: the response's bytes did not arrive
export type SlackDownloadFailure = 'deadline-passed' | 'file-unreachable' | 'file-refused' | 'file-bytes-lost'

// What a download answers. file-redirected: the response came from somewhere other than a Slack file origin, after a
// redirect, so its bytes were not taken; endedAt is the scheme and host it came from, never its path or query, which
// can carry a signature, and null for an address that does not read as a URL with a host.
export type SlackDownloadResult =
  | { readonly kind: 'file'; readonly bytes: Uint8Array }
  | { readonly kind: 'file-redirected'; readonly endedAt: string | null }
  | { readonly kind: 'failed'; readonly failure: SlackDownloadFailure; readonly status: number | null }

const failed = (failure: SlackDownloadFailure, status: number | null = null): SlackDownloadResult => ({
  kind: 'failed',
  failure,
  status,
})

// Fetches the file at url, only while its caller still waits: the deadline is checked right before the fetch call, the
// last point before the request leaves. Slack may answer a file's address with a redirect, which the fetch follows, so
// the bytes are taken only from a response that came from a Slack file origin.
export const fetchSlackFile = async (url: string, deadline: number): Promise<SlackDownloadResult> => {
  if (Date.now() >= deadline) {
    return failed('deadline-passed')
  }

  let response: Response

  try {
    response = await fetch(url, { credentials: 'include', redirect: 'follow' })
  } catch {
    return failed('file-unreachable')
  }

  const endedAt = URL.parse(response.url)
  if (endedAt === null || !SLACK_FILE_ORIGINS.has(endedAt.origin)) {
    const isHostRead = endedAt !== null && endedAt.host !== ''

    return { kind: 'file-redirected', endedAt: isHostRead ? `${endedAt.protocol}//${endedAt.host}` : null }
  }

  if (!response.ok) {
    return failed('file-refused', response.status)
  }

  try {
    return { kind: 'file', bytes: new Uint8Array(await response.arrayBuffer()) }
  } catch {
    return failed('file-bytes-lost')
  }
}
