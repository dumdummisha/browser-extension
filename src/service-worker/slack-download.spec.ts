import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { fetchSlackFile, type SlackDownloadResult } from './slack-download.js'
import { EARLIER, LATER } from './testing.js'

const FILE_URL = 'https://files.slack.com/files-pri/T0EXAMPLE1-F0EXAMPLE1/download/a.html'
const FILE_BYTES = '<!doctype html><p>made-up notes</p>'
const FILE_RESULT = { kind: 'file', bytes: new Uint8Array(Buffer.from(FILE_BYTES)) }
const ASKED = [FILE_URL, { credentials: 'include', redirect: 'follow' }]

// What the service worker read of each response beyond its address, in order: ok and status, and its body
// (arrayBuffer).
const reads = new WeakMap<Response, string[]>()
const readOf = (response: Response): readonly string[] | undefined => reads.get(response)

// What fetch answers for the file: the response the browser read last, at the address it followed redirects to,
// recording what the service worker reads of it.
const answeredFrom = (url: string, init: ResponseInit = {}): Response => {
  const response = new Response(FILE_BYTES, init)
  const read: string[] = []
  const { ok, status } = response
  const body = response.arrayBuffer.bind(response)

  Object.defineProperties(response, {
    url: { value: url },
    redirected: { value: url !== FILE_URL },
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

// A fetch that answers each download with the next of answers. It answers the requests fetch saw.
const mockFetch = (context: TestContext, answers: readonly Response[]): (() => unknown[][]) => {
  const queue = [...answers]

  const fetched = context.mock.method(globalThis, 'fetch', () => {
    const answer = queue.shift()

    return answer === undefined ? Promise.reject(new Error('No answer is left')) : Promise.resolve(answer)
  })

  return () => fetched.mock.calls.map(({ arguments: request }) => request)
}

// The fake fetch sees only the call the service worker makes; the browser's redirect hops and their cookies are not
// modelled here.
describe('[service-worker] Slack download', () => {
  it('should take the whole file Slack answers with no CORS headers and a force-download type, calling fetch once with cookies and redirects followed', async (context) => {
    // Arrange - the response Slack sent for the file a page could not read: 200, its bytes, no Access-Control-* header
    const answer = answeredFrom(FILE_URL, {
      headers: {
        'Content-Type': 'application/force-download',
        'Content-Disposition': 'attachment; filename=a.html',
        'Content-Length': String(Buffer.byteLength(FILE_BYTES)),
        'Cross-Origin-Resource-Policy': 'cross-origin',
      },
    })

    const requests = mockFetch(context, [answer])

    // Act
    const result = await fetchSlackFile(FILE_URL, LATER)

    // Assert
    assert.deepEqual([result, requests(), readOf(answer)], [FILE_RESULT, [ASKED], ['ok', 'arrayBuffer']])
  })

  it('should take the bytes of a file files.slack.com redirects to another of its own addresses', async (context) => {
    // Arrange
    const requests = mockFetch(context, [
      answeredFrom('https://files.slack.com/files-pri/T0EXAMPLE1-F0EXAMPLE1/download/a.html?origin_team=T0EXAMPLE1'),
    ])

    // Act
    const result = await fetchSlackFile(FILE_URL, LATER)

    // Assert
    assert.deepEqual([result, requests()], [FILE_RESULT, [ASKED]])
  })

  it('should refuse the bytes of a file that came from anywhere but https on files.slack.com, naming only its scheme and host', async (context) => {
    // Arrange - where the response came from, and the scheme and host the download answers for it
    const elsewhere: readonly (readonly [string, string | null])[] = [
      ['https://files.example.com/a.html?sig=made-up-signature&expires=1794900000', 'https://files.example.com'],
      ['https://example.slack.com/?redir=%2Ffiles-pri%2FT0EXAMPLE1-F0EXAMPLE1%2Fa.html', 'https://example.slack.com'],
      ['https://files.slack.com.example.org/a.html', 'https://files.slack.com.example.org'],
      ['http://files.slack.com/files-pri/T0EXAMPLE1-F0EXAMPLE1/a.html', 'http://files.slack.com'],
      ['https://files.slack.com:8443/files-pri/T0EXAMPLE1-F0EXAMPLE1/a.html', 'https://files.slack.com:8443'],
      ['https://user:secret@files.example.com/a.html#part', 'https://files.example.com'],
      ['https://files_edge.example/a.html', 'https://files_edge.example'],
      ['https://[2001:DB8::1]:8443/a.html', 'https://[2001:db8::1]:8443'],
      ['HTTPS://BÜCHER.Example/a.html', 'https://xn--bcher-kva.example'],
      ['', null],
      ['not a URL', null],
    ]

    const answers = elsewhere.map(([url]) => answeredFrom(url))
    const requests = mockFetch(context, answers)

    // Act
    const results: SlackDownloadResult[] = []

    while (results.length < elsewhere.length) {
      results.push(await fetchSlackFile(FILE_URL, LATER))
    }

    // Assert - a response from elsewhere is not read at all: not its status, nor its body
    assert.deepEqual(
      [results, requests(), answers.map(readOf)],
      [
        elsewhere.map(([, endedAt]) => ({ kind: 'file-redirected', endedAt })),
        elsewhere.map(() => ASKED),
        elsewhere.map(() => []),
      ]
    )
  })

  it('should answer the status of a refusal on files.slack.com, reading no body', async (context) => {
    // Arrange
    const answer = answeredFrom(FILE_URL, { status: 404 })
    mockFetch(context, [answer])

    // Act
    const result = await fetchSlackFile(FILE_URL, LATER)

    // Assert
    assert.deepEqual(
      [result, readOf(answer)],
      [{ kind: 'failed', failure: 'file-refused', status: 404 }, ['ok', 'status']]
    )
  })

  it('should answer a failure code when fetch rejects', async (context) => {
    // Arrange
    context.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('Failed to fetch')))

    // Act
    const result = await fetchSlackFile(FILE_URL, LATER)

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'file-unreachable', status: null })
  })

  it("should answer a failure code when the file's bytes do not arrive", async (context) => {
    // Arrange
    const answer = Object.defineProperties(new Response(FILE_BYTES), {
      url: { value: FILE_URL },
      arrayBuffer: { value: () => Promise.reject(new TypeError('network error')) },
    })

    mockFetch(context, [answer])

    // Act
    const result = await fetchSlackFile(FILE_URL, LATER)

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'file-bytes-lost', status: null })
  })

  it('should send nothing once its deadline passed', async (context) => {
    // Arrange
    const requests = mockFetch(context, [answeredFrom(FILE_URL)])

    // Act
    const result = await fetchSlackFile(FILE_URL, EARLIER)

    // Assert
    assert.deepEqual([result, requests()], [{ kind: 'failed', failure: 'deadline-passed', status: null }, []])
  })
})
