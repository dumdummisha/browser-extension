import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { TIMER_MAX_DELAY_MS } from '../protocol/deadline-timer.js'
import { FILE_CHUNK_BYTES, FILE_DOWNLOAD_MAX_BYTES, FILE_DOWNLOAD_MAX_PARTS } from '../protocol/slack.js'
import { type IPartChannel, PartCredit } from './bridge-requests.js'
import { fetchSlackFile, type SlackDownloadResult } from './slack-download.js'
import { settled } from './testing.js'

const FILE_URL = 'https://files.slack.com/files-pri/T0EXAMPLE1-F0EXAMPLE1/download/a.html'
const FILE_TEXT = '<!doctype html><p>made-up notes</p>'
const NOW = 1_794_900_000_000
const DEADLINE = NOW + 60_000
// One read of a whole part, which the tests hand out as often as a body needs: every read is the same bytes.
const FULL_READ = new Uint8Array(FILE_CHUNK_BYTES).fill(7)

// What a read of the body answers: bytes, its end, or a failure.
type Answer = Uint8Array | 'end' | Error

const bytesOf = (text: string): Uint8Array => new Uint8Array(Buffer.from(text))

// A response body whose reads the test answers: each read takes the next answer given, or waits for one. The fetch's
// signal aborting fails every waiting and later read, as a browser's fetch does to its body. It records its reads, its
// cancels and the releases of its reader's lock, and can make the cancel or the release throw.
class FakeBody {
  public reads = 0
  public cancels = 0
  public releases = 0
  public isCancelThrowing = false
  public isReleaseThrowing = false
  private readonly answers: Answer[]
  private readonly waiting: ((answer: Answer) => void)[] = []
  private abortReason: unknown = null

  constructor(answers: readonly Answer[] = []) {
    this.answers = [...answers]
  }

  public bindTo(signal: AbortSignal): void {
    signal.addEventListener('abort', () => {
      this.abortReason = new DOMException('The fetch was aborted', 'AbortError')

      for (const wait of this.waiting.splice(0)) {
        wait(new Error('aborted'))
      }
    })
  }

  public give(answer: Answer): void {
    const wait = this.waiting.shift()
    if (wait === undefined) {
      this.answers.push(answer)
    } else {
      wait(answer)
    }
  }

  public getReader(): object {
    return {
      read: () => this.read(),
      cancel: () => this.cancel(),
      releaseLock: () => {
        this.releases += 1
        if (this.isReleaseThrowing) {
          throw new TypeError('The reader holds no lock')
        }
      },
    }
  }

  public cancel(): Promise<void> {
    this.cancels += 1
    if (this.isCancelThrowing) {
      throw new TypeError('The body cannot be cancelled')
    }

    return Promise.resolve()
  }

  private read(): Promise<ReadableStreamReadResult<Uint8Array>> {
    this.reads += 1
    if (this.abortReason !== null) {
      return Promise.reject(this.abortReason)
    }

    const answer = this.answers.shift()
    if (answer !== undefined) {
      return resultOf(answer)
    }

    return new Promise((resolve, reject) => {
      this.waiting.push((given) => {
        resultOf(given).then(resolve, reject)
      })
    })
  }
}

const resultOf = (answer: Answer): Promise<ReadableStreamReadResult<Uint8Array>> => {
  if (answer instanceof Error) {
    return Promise.reject(answer)
  }

  return Promise.resolve(answer === 'end' ? { done: true, value: undefined } : { done: false, value: answer })
}

// A response at url with body (null for none) and status, recording which of its fields the download read, in order.
const responseOf = (url: string, body: FakeBody | null, status = 200): { response: Response; fields: string[] } => {
  const fields: string[] = []

  const response = {
    url,
    get ok() {
      fields.push('ok')

      return status >= 200 && status < 300
    },
    get status() {
      fields.push('status')

      return status
    },
    get body() {
      fields.push('body')

      return body
    },
    bodyUsed: false,
  }

  return { response: response as unknown as Response, fields }
}

// A fetch answered by respond, given the request's signal; it records each request it got.
const mockFetch = (
  context: TestContext,
  respond: (signal: AbortSignal) => Promise<Response>
): { readonly requests: unknown[][] } => {
  const requests: unknown[][] = []

  context.mock.method(globalThis, 'fetch', (url: string, init: RequestInit & { signal: AbortSignal }) => {
    requests.push([url, init])

    return respond(init.signal)
  })

  return { requests }
}

// A fetch whose one response is the body at the file's address, bound to the request's signal.
const answeredWith = (context: TestContext, body: FakeBody | null, status = 200): string[] => {
  const { response, fields } = responseOf(FILE_URL, body, status)

  mockFetch(context, (signal) => {
    body?.bindTo(signal)

    return Promise.resolve(response)
  })

  return fields
}

// A part the download sent: its index, its length and, for a short one, its text.
interface ISentPart {
  readonly index: number
  readonly byteLength: number
  readonly text: string | null
}

// The request's part channel over a real credit slot: each part it sends is recorded, and granted at once when
// isGranting, else when the test grants it.
const partsOf = (
  credit: PartCredit,
  isGranting: boolean
): { readonly channel: IPartChannel; readonly sent: ISentPart[]; readonly waits: number[] } => {
  const sent: ISentPart[] = []
  const waits: number[] = []

  const channel: IPartChannel = {
    send: (index, bytes) => {
      const text = bytes.length <= 64 ? Buffer.from(bytes).toString() : null
      sent.push({ index, byteLength: bytes.length, text })
    },
    credit: (index, signal) => {
      waits.push(index)
      const waited = credit.wait(index, signal)
      if (isGranting) {
        queueMicrotask(() => credit.grant(index))
      }

      return waited
    },
  }

  return { channel, sent, waits }
}

// The clock at NOW, with the deadline's timer the test's to run.
const atNow = (context: TestContext): void => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
}

const live = (): { readonly deadline: number; readonly signal: AbortSignal } => ({
  deadline: DEADLINE,
  signal: new AbortController().signal,
})

// Waits until the download has waited on condition, failing with what it saw when it never gets there.
const until = async (condition: () => boolean): Promise<void> => {
  for (let step = 0; step < 50 && !condition(); step += 1) {
    await settled()
  }

  assert.ok(condition(), 'The download never got there')
}

const fullParts = (count: number, from = 0): ISentPart[] =>
  Array.from({ length: count }, (_, offset) => ({ index: from + offset, byteLength: FILE_CHUNK_BYTES, text: null }))

describe('[service-worker] Slack download - the file', () => {
  it('should send a short file as one part, then answer its length once that part is acknowledged', async (context) => {
    // Arrange
    atNow(context)
    const credit = new PartCredit()
    const body = new FakeBody([bytesOf(FILE_TEXT), 'end'])
    const fields = answeredWith(context, body)
    const { channel, sent } = partsOf(credit, false)

    // Act
    const download = fetchSlackFile(FILE_URL, live(), channel)
    await until(() => sent.length === 1)
    const isEarly = await Promise.race([download.then(() => true), settled().then(() => false)])
    credit.grant(0)

    // Assert
    assert.deepEqual(await download, { kind: 'file', byteLength: FILE_TEXT.length })
    assert.deepEqual(sent, [{ index: 0, byteLength: FILE_TEXT.length, text: FILE_TEXT }])
    assert.equal(isEarly, false)
    assert.deepEqual(fields, ['ok', 'body'])
    assert.deepEqual([body.cancels, body.releases], [0, 1])
  })

  it('should fetch once, with cookies, redirects followed and its own abort signal', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody(['end'])
    const { response } = responseOf(FILE_URL, body)
    const { requests } = mockFetch(context, () => Promise.resolve(response))

    // Act
    await fetchSlackFile(FILE_URL, live(), partsOf(new PartCredit(), true).channel)

    // Assert
    assert.equal(requests.length, 1)
    const [url, init] = requests[0] ?? []
    assert.equal(url, FILE_URL)
    assert.ok(typeof init === 'object' && init !== null && 'signal' in init && init.signal instanceof AbortSignal)
    assert.deepEqual({ ...init, signal: null }, { credentials: 'include', redirect: 'follow', signal: null })
  })

  it('should answer zero bytes for a body that ends at once, and for no body at all, sending no part', async (context) => {
    // Arrange
    atNow(context)
    const empty = partsOf(new PartCredit(), true)
    const none = partsOf(new PartCredit(), true)

    // Act
    answeredWith(context, new FakeBody(['end']))
    const ended = await fetchSlackFile(FILE_URL, live(), empty.channel)
    context.mock.restoreAll()
    answeredWith(context, null)
    const absent = await fetchSlackFile(FILE_URL, live(), none.channel)

    // Assert
    assert.deepEqual(
      [ended, absent],
      [
        { kind: 'file', byteLength: 0 },
        { kind: 'file', byteLength: 0 },
      ]
    )
    assert.deepEqual([empty.sent, none.sent], [[], []])
  })

  it('should send a file of exactly the limit whole, every part full', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody([...Array.from({ length: FILE_DOWNLOAD_MAX_PARTS }, () => FULL_READ), 'end'])
    answeredWith(context, body)
    const { channel, sent } = partsOf(new PartCredit(), true)

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), channel)

    // Assert
    assert.deepEqual(result, { kind: 'file', byteLength: FILE_DOWNLOAD_MAX_BYTES })
    assert.equal(FILE_DOWNLOAD_MAX_BYTES % FILE_CHUNK_BYTES, 0, 'the limit is a whole number of parts')
    assert.deepEqual(sent, fullParts(FILE_DOWNLOAD_MAX_PARTS))
  })

  it('should stop at a read one byte past the limit, send nothing of it and report every byte that came', async (context) => {
    // Arrange
    atNow(context)
    const reads = [...Array.from({ length: FILE_DOWNLOAD_MAX_PARTS }, () => FULL_READ), new Uint8Array(1), 'end']
    const body = new FakeBody(reads as Answer[])
    answeredWith(context, body)
    const { channel, sent } = partsOf(new PartCredit(), true)

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), channel)

    // Assert
    assert.deepEqual(result, { kind: 'too-large', receivedBytes: FILE_DOWNLOAD_MAX_BYTES + 1 })
    assert.deepEqual(sent, fullParts(FILE_DOWNLOAD_MAX_PARTS))
    assert.deepEqual([body.cancels, body.releases], [1, 1])
  })

  it('should send nothing of a read that crosses the limit inside a part', async (context) => {
    // Arrange - the parts before the last are full, and the last read brings one byte more than the last part holds
    atNow(context)
    const crossing = new Uint8Array(FILE_CHUNK_BYTES + 1)
    const reads = [...Array.from({ length: FILE_DOWNLOAD_MAX_PARTS - 1 }, () => FULL_READ), crossing, 'end']
    answeredWith(context, new FakeBody(reads as Answer[]))
    const { channel, sent } = partsOf(new PartCredit(), true)

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), channel)

    // Assert
    assert.deepEqual(result, { kind: 'too-large', receivedBytes: FILE_DOWNLOAD_MAX_BYTES + 1 })
    assert.deepEqual(sent, fullParts(FILE_DOWNLOAD_MAX_PARTS - 1))
  })

  it('should split one read that spans several parts, counting its bytes once', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody([new Uint8Array(2 * FILE_CHUNK_BYTES + 10), 'end'])
    answeredWith(context, body)
    const { channel, sent } = partsOf(new PartCredit(), true)

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), channel)

    // Assert
    assert.deepEqual(result, { kind: 'file', byteLength: 2 * FILE_CHUNK_BYTES + 10 })
    assert.deepEqual(sent, [...fullParts(2), { index: 2, byteLength: 10, text: '\0'.repeat(10) }])
    assert.equal(body.reads, 2)
  })

  it('should send every byte where it belongs across parts filled from the rest of reads and from fresh ones', async (context) => {
    // Arrange - bytes that differ from their neighbours, read in pieces that split parts every way
    atNow(context)
    const sizes = [FILE_CHUNK_BYTES / 2 + 3, FILE_CHUNK_BYTES + 7, 100, FILE_CHUNK_BYTES - 50, 20]
    const total = sizes.reduce((sum, size) => sum + size, 0)
    const file = Uint8Array.from({ length: total }, (_, at) => (at * 7 + Math.floor(at / 251)) % 256)
    const offsets = sizes.map((_, at) => sizes.slice(0, at).reduce((sum, size) => sum + size, 0))
    const reads = sizes.map((size, at) => file.slice(offsets[at], (offsets[at] ?? 0) + size))
    answeredWith(context, new FakeBody([...reads, 'end']))
    const credit = new PartCredit()
    const copies: Buffer[] = []

    const channel: IPartChannel = {
      send: (_index, bytes) => {
        copies.push(Buffer.from(bytes))
      },
      credit: (index, signal) => {
        const waited = credit.wait(index, signal)
        queueMicrotask(() => credit.grant(index))

        return waited
      },
    }

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), channel)

    // Assert
    assert.deepEqual(result, { kind: 'file', byteLength: total })
    assert.deepEqual(
      copies.map(({ length }) => length),
      [FILE_CHUNK_BYTES, FILE_CHUNK_BYTES, total - 2 * FILE_CHUNK_BYTES]
    )
    assert.deepEqual(Buffer.concat(copies), Buffer.from(file))
  })

  it('should fill every part but the last from reads of any size', async (context) => {
    // Arrange - three reads of 300,000 bytes
    atNow(context)
    const read = new Uint8Array(300_000)
    answeredWith(context, new FakeBody([read, read, read, 'end']))
    const { channel, sent } = partsOf(new PartCredit(), true)

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), channel)

    // Assert
    assert.deepEqual(result, { kind: 'file', byteLength: 900_000 })
    assert.deepEqual(sent, [...fullParts(1), { index: 1, byteLength: 900_000 - FILE_CHUNK_BYTES, text: null }])
  })

  it('should answer a file of whole parts only after the read that finds its end, after the last ack', async (context) => {
    // Arrange
    atNow(context)
    const credit = new PartCredit()
    const body = new FakeBody([FULL_READ, FULL_READ])
    answeredWith(context, body)
    const { channel, sent } = partsOf(credit, false)

    // Act
    const download = fetchSlackFile(FILE_URL, live(), channel)
    await until(() => sent.length === 1)
    credit.grant(0)
    await until(() => sent.length === 2)
    const readsBeforeAck = body.reads
    credit.grant(1)
    await until(() => body.reads === 3)
    const isEarly = await Promise.race([download.then(() => true), settled().then(() => false)])
    body.give('end')

    // Assert
    assert.deepEqual(await download, { kind: 'file', byteLength: 2 * FILE_CHUNK_BYTES })
    assert.deepEqual([readsBeforeAck, isEarly], [2, false])
  })

  it("should send no second part before the first one's ack, reading nothing more meanwhile", async (context) => {
    // Arrange
    atNow(context)
    const credit = new PartCredit()
    const body = new FakeBody([FULL_READ, FULL_READ, FULL_READ, 'end'])
    answeredWith(context, body)
    const { channel, sent } = partsOf(credit, false)

    // Act
    const download = fetchSlackFile(FILE_URL, live(), channel)
    await until(() => sent.length === 1)
    await settled()
    const held = [sent.length, body.reads]
    credit.grant(1)
    await settled()
    const afterWrongAck = [sent.length, body.reads]
    credit.grant(0)
    await until(() => sent.length === 2)
    credit.grant(0)
    await settled()
    const afterRepeatedAck = sent.length
    credit.grant(1)
    await until(() => sent.length === 3)
    credit.grant(2)

    // Assert
    assert.deepEqual([held, afterWrongAck, afterRepeatedAck], [[1, 1], [1, 1], 2])
    assert.deepEqual(await download, { kind: 'file', byteLength: 3 * FILE_CHUNK_BYTES })
  })
})

describe('[service-worker] Slack download - refusals', () => {
  it('should refuse the bytes of a file that came from anywhere but https on files.slack.com, cancelling its body', async (context) => {
    // Arrange - where the response came from, and the scheme and host the download answers for it
    atNow(context)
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

    const answers = elsewhere.map(([url]) => ({ body: new FakeBody([bytesOf(FILE_TEXT)]), ...responseOf(url, null) }))
    const responses = answers.map(({ body, response }) => Object.defineProperty(response, 'body', { value: body }))
    const queue = [...responses]
    mockFetch(context, () => Promise.resolve(queue.shift() ?? assert.fail('No answer is left')))
    const { channel, sent } = partsOf(new PartCredit(), true)

    // Act
    const results: SlackDownloadResult[] = []

    while (results.length < elsewhere.length) {
      results.push(await fetchSlackFile(FILE_URL, live(), channel))
    }

    // Assert - a response from elsewhere has neither its status nor its body read, and its body is cancelled
    assert.deepEqual(
      results,
      elsewhere.map(([, endedAt]) => ({ kind: 'file-redirected', endedAt }))
    )

    assert.deepEqual(
      answers.map(({ body, fields }) => [body.reads, body.cancels, fields]),
      elsewhere.map(() => [0, 1, []])
    )

    assert.deepEqual(sent, [])
  })

  it('should take the bytes of a file files.slack.com redirects to another of its own addresses', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody([bytesOf(FILE_TEXT), 'end'])
    const { response } = responseOf(`${FILE_URL}?origin_team=T0EXAMPLE1`, body)
    mockFetch(context, () => Promise.resolve(response))

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), partsOf(new PartCredit(), true).channel)

    // Assert
    assert.deepEqual(result, { kind: 'file', byteLength: FILE_TEXT.length })
  })

  it('should answer the status of a refusal on files.slack.com, reading the status after ok and cancelling the body', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody([bytesOf('not found')])
    const fields = answeredWith(context, body, 404)

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), partsOf(new PartCredit(), true).channel)

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'file-refused', status: 404, receivedBytes: 0 })
    assert.deepEqual([fields.slice(0, 2), body.reads, body.cancels], [['ok', 'status'], 0, 1])
  })

  it('should answer unreachable when fetch rejects on its own', async (context) => {
    // Arrange
    atNow(context)
    mockFetch(context, () => Promise.reject(new TypeError('Failed to fetch')))

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), partsOf(new PartCredit(), true).channel)

    // Assert
    assert.deepEqual(result, { kind: 'failed', failure: 'file-unreachable', status: null, receivedBytes: 0 })
  })

  it('should answer the bytes that came when the body stops arriving after a part', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody([FULL_READ, new TypeError('network error')])
    answeredWith(context, body)

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), partsOf(new PartCredit(), true).channel)

    // Assert
    assert.deepEqual(result, {
      kind: 'failed',
      failure: 'file-bytes-lost',
      status: null,
      receivedBytes: FILE_CHUNK_BYTES,
    })

    assert.deepEqual([body.cancels, body.releases], [1, 1])
  })

  it('should stop with part-undelivered when a part cannot be posted, waiting for no credit', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody([FULL_READ, FULL_READ, 'end'])
    answeredWith(context, body)
    const waits: number[] = []

    const channel: IPartChannel = {
      send: () => {
        throw new Error('Attempting to use a disconnected port object')
      },
      credit: (index) => {
        waits.push(index)

        return Promise.resolve()
      },
    }

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), channel)

    // Assert
    assert.deepEqual(result, {
      kind: 'failed',
      failure: 'part-undelivered',
      status: null,
      receivedBytes: FILE_CHUNK_BYTES,
    })

    assert.deepEqual([waits, body.reads, body.cancels], [[], 1, 1])
  })

  it('should keep its outcome when cancelling the body or releasing its lock throws', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody([...Array.from({ length: FILE_DOWNLOAD_MAX_PARTS }, () => FULL_READ), FULL_READ])
    body.isCancelThrowing = true
    body.isReleaseThrowing = true
    answeredWith(context, body)

    // Act
    const result = await fetchSlackFile(FILE_URL, live(), partsOf(new PartCredit(), true).channel)

    // Assert
    assert.deepEqual(result, { kind: 'too-large', receivedBytes: FILE_DOWNLOAD_MAX_BYTES + FILE_CHUNK_BYTES })
    assert.deepEqual([body.cancels, body.releases], [1, 1])
  })
})

describe('[service-worker] Slack download - callers that gave up', () => {
  it('should send nothing once its caller gave up or its deadline passed', async (context) => {
    // Arrange
    atNow(context)
    const { requests } = mockFetch(context, () => Promise.reject(new Error('No fetch is expected')))
    const gone = new AbortController()
    gone.abort()
    const { channel } = partsOf(new PartCredit(), true)

    // Act
    const results = [
      await fetchSlackFile(FILE_URL, { deadline: DEADLINE, signal: gone.signal }, channel),
      await fetchSlackFile(FILE_URL, { deadline: NOW, signal: new AbortController().signal }, channel),
    ]

    // Assert
    assert.deepEqual(results, [
      { kind: 'failed', failure: 'caller-gone', status: null, receivedBytes: 0 },
      { kind: 'failed', failure: 'deadline-passed', status: null, receivedBytes: 0 },
    ])

    assert.deepEqual(requests, [])
  })

  it('should stop a fetch whose caller gives up before the headers came', async (context) => {
    // Arrange
    atNow(context)
    const caller = new AbortController()
    const fetched: { signal: AbortSignal | null } = { signal: null }

    mockFetch(context, (signal) => {
      fetched.signal = signal

      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('The fetch was aborted', 'AbortError')))
      })
    })

    // Act
    const download = fetchSlackFile(
      FILE_URL,
      { deadline: DEADLINE, signal: caller.signal },
      partsOf(new PartCredit(), true).channel
    )
    await until(() => fetched.signal !== null)
    caller.abort()

    // Assert
    assert.deepEqual(await download, { kind: 'failed', failure: 'transfer-abandoned', status: null, receivedBytes: 0 })
    assert.equal(fetched.signal?.aborted, true)
  })

  it('should stop a read that stalls once its caller gives up, cancelling the body', async (context) => {
    // Arrange
    atNow(context)
    const caller = new AbortController()
    const credit = new PartCredit()
    const body = new FakeBody([FULL_READ])
    answeredWith(context, body)
    const { channel, sent } = partsOf(credit, false)

    // Act
    const download = fetchSlackFile(FILE_URL, { deadline: DEADLINE, signal: caller.signal }, channel)
    await until(() => sent.length === 1)
    credit.grant(0)
    await until(() => body.reads === 2)
    caller.abort()

    // Assert
    assert.deepEqual(await download, {
      kind: 'failed',
      failure: 'transfer-abandoned',
      status: null,
      receivedBytes: FILE_CHUNK_BYTES,
    })

    assert.deepEqual([body.cancels, body.releases], [1, 1])
  })

  it('should stop its wait for credit once its caller gives up, reading nothing more', async (context) => {
    // Arrange
    atNow(context)
    const caller = new AbortController()
    const body = new FakeBody([FULL_READ, FULL_READ, 'end'])
    answeredWith(context, body)
    const { channel, sent } = partsOf(new PartCredit(), false)

    // Act
    const download = fetchSlackFile(FILE_URL, { deadline: DEADLINE, signal: caller.signal }, channel)
    await until(() => sent.length === 1)
    caller.abort()

    // Assert
    assert.deepEqual(await download, {
      kind: 'failed',
      failure: 'transfer-abandoned',
      status: null,
      receivedBytes: FILE_CHUNK_BYTES,
    })

    assert.deepEqual([body.reads, body.cancels], [1, 1])
  })

  it('should keep waiting for credit past the longest timer delay, and stop only at a deadline beyond it', async (context) => {
    // Arrange
    atNow(context)
    const deadline = NOW + TIMER_MAX_DELAY_MS + 60_000
    const body = new FakeBody([FULL_READ, 'end'])
    answeredWith(context, body)
    const { channel, sent } = partsOf(new PartCredit(), false)
    const download = fetchSlackFile(FILE_URL, { deadline, signal: new AbortController().signal }, channel)
    await until(() => sent.length === 1)

    // Act
    context.mock.timers.tick(TIMER_MAX_DELAY_MS)
    await settled()
    const atFirstWake = await Promise.race([download.then(() => true), settled().then(() => false)])
    context.mock.timers.tick(60_000)

    // Assert
    assert.equal(atFirstWake, false)

    assert.deepEqual(await download, {
      kind: 'failed',
      failure: 'transfer-deadline-passed',
      status: null,
      receivedBytes: FILE_CHUNK_BYTES,
    })
  })

  it('should stop a fetch that never answers when its deadline timer runs out', async (context) => {
    // Arrange - the fetch answers only its own signal, as a browser's does
    atNow(context)
    const fetched: { signal: AbortSignal | null } = { signal: null }

    mockFetch(context, (signal) => {
      fetched.signal = signal

      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('The fetch was aborted', 'AbortError')))
      })
    })

    const download = fetchSlackFile(FILE_URL, live(), partsOf(new PartCredit(), true).channel)
    await until(() => fetched.signal !== null)

    // Act
    context.mock.timers.tick(DEADLINE - NOW)

    // Assert
    assert.deepEqual(await download, {
      kind: 'failed',
      failure: 'transfer-deadline-passed',
      status: null,
      receivedBytes: 0,
    })
    assert.equal(fetched.signal?.aborted, true)
  })

  it('should stop a read that never answers when its deadline timer runs out, cancelling the body', async (context) => {
    // Arrange - the body's read answers only the fetch's signal
    atNow(context)
    const body = new FakeBody()
    answeredWith(context, body)
    const { channel, sent } = partsOf(new PartCredit(), true)
    const download = fetchSlackFile(FILE_URL, live(), channel)
    await until(() => body.reads === 1)

    // Act
    context.mock.timers.tick(DEADLINE - NOW)

    // Assert
    assert.deepEqual(await download, {
      kind: 'failed',
      failure: 'transfer-deadline-passed',
      status: null,
      receivedBytes: 0,
    })
    assert.deepEqual([sent, body.cancels, body.releases], [[], 1, 1])
  })

  it('should clear its deadline timer once it answered, so the fetch is never aborted after', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody([bytesOf(FILE_TEXT), 'end'])
    const { response } = responseOf(FILE_URL, body)
    const { requests } = mockFetch(context, () => Promise.resolve(response))
    const result = await fetchSlackFile(FILE_URL, live(), partsOf(new PartCredit(), true).channel)
    const [, init] = requests[0] ?? []
    assert.ok(typeof init === 'object' && init !== null && 'signal' in init && init.signal instanceof AbortSignal)

    // Act
    context.mock.timers.tick(DEADLINE - NOW + 1)

    // Assert
    assert.deepEqual(result, { kind: 'file', byteLength: FILE_TEXT.length })
    assert.equal(init.signal.aborted, false)
  })

  it('should stop its wait for credit when its deadline timer runs out', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody([FULL_READ, 'end'])
    answeredWith(context, body)
    const { channel, sent } = partsOf(new PartCredit(), false)

    // Act
    const download = fetchSlackFile(FILE_URL, live(), channel)
    await until(() => sent.length === 1)
    context.mock.timers.tick(DEADLINE - NOW)

    // Assert
    assert.deepEqual(await download, {
      kind: 'failed',
      failure: 'transfer-deadline-passed',
      status: null,
      receivedBytes: FILE_CHUNK_BYTES,
    })

    assert.equal(body.cancels, 1)
  })

  it('should report a caller that gave up while a refusal or a response from elsewhere came, before classifying it', async (context) => {
    // Arrange - the fetch answers after its caller gave up, as one that came before the abort reached it would
    atNow(context)
    const answers = [responseOf(FILE_URL, new FakeBody(), 404), responseOf('https://files.example.com/a.html', null)]
    const callers = [new AbortController(), new AbortController()]
    const held = Promise.withResolvers<undefined>()
    const queue = answers.map(({ response }) => response)
    mockFetch(context, () => held.promise.then(() => queue.shift() ?? assert.fail('No answer is left')))
    const { channel } = partsOf(new PartCredit(), true)

    // Act
    const downloads = callers.map(({ signal }) => fetchSlackFile(FILE_URL, { deadline: DEADLINE, signal }, channel))
    await settled()

    for (const caller of callers) {
      caller.abort()
    }

    held.resolve(undefined)

    // Assert
    const abandoned = { kind: 'failed', failure: 'transfer-abandoned', status: null, receivedBytes: 0 }
    assert.deepEqual(await Promise.all(downloads), [abandoned, abandoned])
  })
})

describe('[service-worker] Slack download - the clock past the deadline before its timer ran', () => {
  const passed = { kind: 'failed', failure: 'transfer-deadline-passed', status: null }

  it('should stop once the fetch answers', async (context) => {
    // Arrange
    atNow(context)
    const held = Promise.withResolvers<Response>()
    mockFetch(context, () => held.promise)
    const download = fetchSlackFile(FILE_URL, live(), partsOf(new PartCredit(), true).channel)
    await settled()

    // Act
    context.mock.timers.setTime(DEADLINE)
    held.resolve(responseOf(FILE_URL, new FakeBody(['end'])).response)

    // Assert
    assert.deepEqual(await download, { ...passed, receivedBytes: 0 })
  })

  it('should stop once a read answers, counting nothing of it', async (context) => {
    // Arrange
    atNow(context)
    const body = new FakeBody()
    answeredWith(context, body)
    const { channel, sent } = partsOf(new PartCredit(), true)
    const download = fetchSlackFile(FILE_URL, live(), channel)
    await until(() => body.reads === 1)

    // Act
    context.mock.timers.setTime(DEADLINE)
    body.give(FULL_READ)

    // Assert
    assert.deepEqual(await download, { ...passed, receivedBytes: 0 })
    assert.deepEqual(sent, [])
  })

  it('should stop once a credit is granted, sending no next part though its bytes are at hand', async (context) => {
    // Arrange - one read holds two parts, so the next part needs no read
    atNow(context)
    const credit = new PartCredit()
    answeredWith(context, new FakeBody([new Uint8Array(2 * FILE_CHUNK_BYTES), 'end']))
    const { channel, sent } = partsOf(credit, false)
    const download = fetchSlackFile(FILE_URL, live(), channel)
    await until(() => sent.length === 1)

    // Act
    context.mock.timers.setTime(DEADLINE)
    credit.grant(0)

    // Assert
    assert.deepEqual(await download, { ...passed, receivedBytes: 2 * FILE_CHUNK_BYTES })
    assert.equal(sent.length, 1)
  })

  it('should stop once the read that finds the end after the last ack answers, answering no file', async (context) => {
    // Arrange
    atNow(context)
    const credit = new PartCredit()
    const body = new FakeBody([FULL_READ])
    answeredWith(context, body)
    const { channel, sent } = partsOf(credit, false)
    const download = fetchSlackFile(FILE_URL, live(), channel)
    await until(() => sent.length === 1)
    credit.grant(0)
    await until(() => body.reads === 2)

    // Act
    context.mock.timers.setTime(DEADLINE)
    body.give('end')

    // Assert
    assert.deepEqual(await download, { ...passed, receivedBytes: FILE_CHUNK_BYTES })
  })
})

describe('[service-worker] Slack download - cleanup', () => {
  it('should stop listening to its caller however it ends', async (context) => {
    // Arrange - a file, a refusal and a failure, each with its own caller
    atNow(context)
    const callers = [new AbortController(), new AbortController(), new AbortController()]
    const added = callers.map(({ signal }) => context.mock.method(signal, 'addEventListener'))
    const removed = callers.map(({ signal }) => context.mock.method(signal, 'removeEventListener'))

    const answers = [
      responseOf(FILE_URL, new FakeBody(['end'])),
      responseOf(FILE_URL, new FakeBody(), 404),
      responseOf(FILE_URL, new FakeBody([new TypeError('network error')])),
    ]

    const queue = answers.map(({ response }) => response)
    mockFetch(context, () => Promise.resolve(queue.shift() ?? assert.fail('No answer is left')))
    const { channel } = partsOf(new PartCredit(), true)

    // Act
    for (const { signal } of callers) {
      await fetchSlackFile(FILE_URL, { deadline: DEADLINE, signal }, channel)
    }

    // Assert
    const listenerOf = (mock: (typeof added)[number]): unknown[] =>
      mock.mock.calls.map(({ arguments: [type, listener] }) => [type, listener])

    assert.deepEqual(removed.map(listenerOf), added.map(listenerOf))
    assert.deepEqual(
      added.map(({ mock }) => mock.callCount()),
      [1, 1, 1]
    )
  })
})
