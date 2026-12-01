import assert from 'node:assert/strict'
import { type Readable, Writable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { describe, it, type TestContext } from 'node:test'
import { TIMER_MAX_DELAY_MS } from '../protocol/deadline-timer.js'
import type { ConnectionState } from '../protocol/handshake.js'
import type { ClientMessage } from '../protocol/messages.js'
import { FILE_CHUNK_BYTES, FILE_DOWNLOAD_MAX_BYTES } from '../protocol/slack.js'
import { type DownloadConnection, DownloadStream, FileTooLargeError } from './download-stream.js'
import { BridgeError, type IPendingCall } from './relay-connection.js'

// The download operation over a connection of the test's own, which records what the download sends; the extension's
// side is played by the test, which hands the call its parts and its terminal reply as the client's receive does.

const ID = 7
const NOW = 1_794_900_000_000
// The client's request timeout in these tests, which the mocked clock runs out.
const TIMEOUT_MS = 5000

interface IFakeConnection extends DownloadConnection {
  state: ConnectionState
  isCancelThrowing: boolean
  readonly sent: ClientMessage[]
}

interface IDownload {
  readonly connection: IFakeConnection
  readonly call: IPendingCall
  readonly handedOut: Promise<Readable>
}

const fakeConnection = (): IFakeConnection => {
  const sent: ClientMessage[] = []

  const connection: IFakeConnection = {
    state: 'ready',
    isCancelThrowing: false,
    sent,
    calls: new Map(),
    send: (message) => {
      sent.push(message)
      if (message.type === 'cancel' && connection.isCancelThrowing) {
        throw new Error('The socket refused the write')
      }
    },
  }

  return connection
}

// The tests whose clock is already the test's own.
const clocked = new WeakSet<TestContext>()

// A download whose request went out, with the clock the test's, under limitBytes unless given another.
const begin = (
  context: TestContext,
  {
    limitBytes = FILE_DOWNLOAD_MAX_BYTES,
    signal,
    timeoutMs = TIMEOUT_MS,
  }: { limitBytes?: number; signal?: AbortSignal; timeoutMs?: number } = {}
): IDownload => {
  if (!clocked.has(context)) {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
    clocked.add(context)
  }

  const connection = fakeConnection()
  const { promise, resolve, reject } = Promise.withResolvers<Readable>()
  const download = new DownloadStream({
    connection,
    id: ID,
    limitBytes,
    timeoutMs,
    signal,
    resolve,
    reject,
  })
  connection.calls.set(ID, download.call)
  download.start(Date.now() + timeoutMs)

  return { connection, call: download.call, handedOut: promise }
}

// Bytes whose values count up, so their order shows.
const counting = (length: number, from = 0): Buffer => Buffer.from(Array.from({ length }, (_, at) => (from + at) % 251))

const sendPart = ({ call }: IDownload, index: number, bytes: Uint8Array): void => {
  call.part?.({ type: 'reply-part', id: ID, index, data: Buffer.from(bytes).toString('base64') })
}

// The terminal reply, as the client's receive hands it on: only while the call is registered, released first.
const reply = ({ connection }: IDownload, answer: { readonly result: unknown } | { readonly error: string }): void => {
  const call = connection.calls.get(ID)
  if (call === undefined) {
    return
  }

  connection.calls.delete(ID)
  call.release()

  if ('error' in answer) {
    call.reject(new BridgeError(`The extension failed ${call.method}: ${answer.error}`))
  } else {
    call.resolve(answer.result)
  }
}

const succeed = (download: IDownload, byteLength: number): void => reply(download, { result: { ok: true, byteLength } })

const ack = (index: number): ClientMessage => ({ type: 'part-ack', id: ID, index })
const CANCEL: ClientMessage = { type: 'cancel', id: ID }

// What a read of size bytes gave, or null when the stream had not that many.
const readBytes = (stream: Readable, size?: number): Buffer | null => {
  const chunk: unknown = stream.read(size)

  return Buffer.isBuffer(chunk) ? chunk : null
}

// Lets what can move on, a stream's ticks included, do so.
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// Waits until condition holds, failing when it never does.
const until = async (condition: () => boolean): Promise<void> => {
  for (let step = 0; step < 50 && !condition(); step += 1) {
    await settled()
  }

  assert.ok(condition(), 'The download never got there')
}

// The error a stream was destroyed with, once it closes.
const errorOf = (stream: Readable): Promise<unknown> =>
  stream.closed
    ? Promise.resolve(stream.errored)
    : new Promise((resolve) => {
        stream.once('close', () => resolve(stream.errored))
      })

// Rejects with the error a stream nobody reads is destroyed with.
const failureOf = async (stream: Readable): Promise<never> => {
  throw await errorOf(stream)
}

describe('[client] Download stream - parts and acks', () => {
  it('should hand the stream out with part 0 and ack each part once the stream asks for more', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    const read = buffer(stream)
    await until(() => download.connection.sent.length === 1)
    sendPart(download, 1, counting(10, FILE_CHUNK_BYTES))
    await until(() => download.connection.sent.length === 2)

    // Act
    succeed(download, FILE_CHUNK_BYTES + 10)

    // Assert
    assert.deepEqual(await read, counting(FILE_CHUNK_BYTES + 10))
    assert.deepEqual(download.connection.sent, [ack(0), ack(1)])
  })

  it('should ack a part a flowing consumer asks for with read(0) inside its data event', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    const chunks: Buffer[] = []

    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      stream.read(0)
    })

    await until(() => download.connection.sent.length === 1)

    // Act
    sendPart(download, 1, counting(FILE_CHUNK_BYTES, FILE_CHUNK_BYTES))
    await until(() => download.connection.sent.length === 2)
    sendPart(download, 2, counting(5, 2 * FILE_CHUNK_BYTES))
    await until(() => download.connection.sent.length === 3)
    const ended = new Promise((resolve) => stream.once('end', resolve))
    succeed(download, 2 * FILE_CHUNK_BYTES + 5)
    await ended

    // Assert
    assert.deepEqual(download.connection.sent, [ack(0), ack(1), ack(2)])
    assert.deepEqual(Buffer.concat(chunks), counting(2 * FILE_CHUNK_BYTES + 5))
  })

  it('should take a consumer that destroys the stream inside its data event for abandonment, cancelling once', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    const closed = errorOf(stream)
    let chunks = 0

    stream.on('data', () => {
      chunks += 1
      if (chunks === 2) {
        stream.destroy()
      }
    })

    await until(() => download.connection.sent.length === 1)

    // Act
    sendPart(download, 1, counting(FILE_CHUNK_BYTES))
    await closed
    sendPart(download, 2, counting(FILE_CHUNK_BYTES))
    succeed(download, 3 * FILE_CHUNK_BYTES)
    await settled()

    // Assert
    assert.deepEqual(download.connection.sent, [ack(0), CANCEL])
    assert.equal(chunks, 2)
  })

  it('should deliver every byte of a final full part read one byte at a time, each once and in order', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    const bytes: number[] = []

    stream.on('readable', () => {
      for (let chunk = readBytes(stream, 1); chunk !== null; chunk = readBytes(stream, 1)) {
        bytes.push(...chunk)
      }
    })

    const ended = new Promise((resolve) => stream.once('end', resolve))
    await until(() => download.connection.sent.length === 1)

    // Act
    succeed(download, FILE_CHUNK_BYTES)
    await ended

    // Assert
    assert.deepEqual(Buffer.from(bytes), counting(FILE_CHUNK_BYTES))
    assert.deepEqual(download.connection.sent, [ack(0)])
  })

  it('should keep a full final part, one byte read, buffered across the terminal success and deliver the rest', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    await until(() => stream.readableLength === FILE_CHUNK_BYTES)
    const first = readBytes(stream, 1)
    await until(() => download.connection.sent.length === 1)
    const buffered = stream.readableLength

    // Act
    succeed(download, FILE_CHUNK_BYTES)
    await settled()
    const rest = await buffer(stream)

    // Assert
    assert.deepEqual(download.connection.sent, [ack(0)])
    assert.equal(buffered, FILE_CHUNK_BYTES - 1)
    assert.deepEqual(Buffer.concat([first ?? Buffer.alloc(0), rest]), counting(FILE_CHUNK_BYTES))
  })

  it('should keep a part and the error that follows it at once, before the stream is taken, for a later reader', async (context) => {
    // Arrange
    const failed = begin(context)
    const tooLarge = begin(context)

    // Act - each part and its terminal reply come in one stretch, before anyone awaits the stream
    sendPart(failed, 0, counting(FILE_CHUNK_BYTES))
    reply(failed, { error: 'The caller gave up after 524288 bytes of the file had arrived' })
    sendPart(tooLarge, 0, counting(FILE_CHUNK_BYTES))

    reply(tooLarge, {
      result: {
        ok: false,
        failure: 'file-too-large',
        limitBytes: FILE_DOWNLOAD_MAX_BYTES,
        receivedBytes: FILE_DOWNLOAD_MAX_BYTES + 1,
      },
    })

    const streams = [await failed.handedOut, await tooLarge.handedOut]
    await Promise.all(streams.map(errorOf))

    // Assert
    await assert.rejects(buffer(streams[0] ?? assert.fail('No stream')), {
      name: 'BridgeError',
      message: 'The extension failed slackDownload: The caller gave up after 524288 bytes of the file had arrived',
    })

    await assert.rejects(buffer(streams[1] ?? assert.fail('No stream')), (error) => error instanceof FileTooLargeError)
  })

  it('should keep a short final part left unread across the terminal success, and deliver it whole later', async (context) => {
    // Arrange - the consumer reads the full first part, then nothing until the download succeeded
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    await until(() => stream.readableLength === FILE_CHUNK_BYTES)
    const first = readBytes(stream, FILE_CHUNK_BYTES)
    await until(() => download.connection.sent.length === 1)
    sendPart(download, 1, counting(10, FILE_CHUNK_BYTES))
    await until(() => download.connection.sent.length === 2)

    // Act
    succeed(download, FILE_CHUNK_BYTES + 10)
    await settled()
    const rest = await buffer(stream)

    // Assert
    assert.deepEqual(Buffer.concat([first ?? Buffer.alloc(0), rest]), counting(FILE_CHUNK_BYTES + 10))
    assert.deepEqual(download.connection.sent, [ack(0), ack(1)])
  })

  it('should ack a short single part nobody reads, so the download completes and its bytes stay readable', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(10))
    const stream = await download.handedOut

    // Act
    await until(() => download.connection.sent.length === 1)
    succeed(download, 10)
    await settled()

    // Assert
    assert.deepEqual(download.connection.sent, [ack(0)])
    assert.deepEqual(await buffer(stream), counting(10))
  })

  it('should send no ack for a full first part nobody reads', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))

    // Act
    await download.handedOut
    await settled()
    await settled()

    // Assert
    assert.deepEqual(download.connection.sent, [])
  })

  it('should send nothing for a read while no ack is owed', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(10))
    const stream = await download.handedOut
    await until(() => download.connection.sent.length === 1)

    // Act
    stream.read()
    stream.read(0)
    stream.read()
    await settled()

    // Assert
    assert.deepEqual(download.connection.sent, [ack(0)])
  })

  it('should keep acking while a read of more than a part waits, so the read can be answered', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    const wanted = 3 * FILE_CHUNK_BYTES
    const early = readBytes(stream, wanted)

    // Act
    for (let index = 1; index < 3; index += 1) {
      await until(() => download.connection.sent.length === index)
      sendPart(download, index, counting(FILE_CHUNK_BYTES, index * FILE_CHUNK_BYTES))
    }

    await until(() => stream.readableLength === wanted)
    const answered = readBytes(stream, wanted)

    // Assert
    assert.equal(early, null)
    assert.deepEqual(answered, counting(wanted))
    assert.deepEqual(download.connection.sent.slice(0, 2), [ack(0), ack(1)])
  })
})

describe('[client] Download stream - its end', () => {
  it('should hand out an ended stream for an empty file', async (context) => {
    // Arrange
    const download = begin(context)

    // Act
    succeed(download, 0)

    // Assert
    assert.deepEqual(await buffer(await download.handedOut), Buffer.alloc(0))
    assert.deepEqual(download.connection.sent, [])
  })

  it('should send no cancel when a stream that ended is destroyed', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(10))
    const stream = await download.handedOut
    await until(() => download.connection.sent.length === 1)
    succeed(download, 10)

    // Act
    await buffer(stream)
    stream.destroy()
    await settled()

    // Assert
    assert.deepEqual(download.connection.sent, [ack(0)])
  })

  it('should send one cancel when the consumer destroys the stream, breaks off its loop or fails its pipeline', async (context) => {
    // Arrange
    const ends: ((stream: Readable) => Promise<unknown>)[] = [
      (stream) => Promise.resolve(stream.destroy()),
      async (stream) => {
        for await (const chunk of stream) {
          assert.ok(Buffer.isBuffer(chunk))
          break
        }
      },
      (stream) =>
        pipeline(
          stream,
          new Writable({ write: (_chunk, _encoding, callback) => callback(new Error('The disk is full')) })
        ).catch(() => undefined),
    ]

    const sent: ClientMessage[][] = []

    // Act
    for (const end of ends) {
      const download = begin(context)
      sendPart(download, 0, counting(FILE_CHUNK_BYTES))
      await end(await download.handedOut)
      await settled()
      sendPart(download, 1, counting(FILE_CHUNK_BYTES))
      sent.push(download.connection.sent.filter((message) => message.type === 'cancel'))
    }

    // Assert
    assert.deepEqual(sent, [[CANCEL], [CANCEL], [CANCEL]])
  })
})

describe('[client] Download stream - failures', () => {
  it('should cancel and fail with the configured timeout, before and after the stream was handed out', async (context) => {
    // Arrange
    const before = begin(context)
    const rejected = assert.rejects(before.handedOut, {
      message: `The extension did not answer slackDownload within ${TIMEOUT_MS}ms`,
    })

    const after = begin(context)
    sendPart(after, 0, counting(FILE_CHUNK_BYTES))
    const stream = await after.handedOut
    const closed = errorOf(stream)

    // Act
    context.mock.timers.tick(TIMEOUT_MS)

    // Assert
    await rejected
    const error = await closed
    assert.ok(error instanceof BridgeError)
    assert.equal(error.message, `The extension did not answer slackDownload within ${TIMEOUT_MS}ms`)
    assert.deepEqual([before.connection.sent, after.connection.sent], [[CANCEL], [CANCEL]])
  })

  it('should neither cancel nor fail at the longest timer delay, only at a timeout beyond it', async (context) => {
    // Arrange
    const timeoutMs = TIMER_MAX_DELAY_MS + 1000
    const download = begin(context, { timeoutMs })
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    const closed = errorOf(stream)

    // Act
    context.mock.timers.tick(TIMER_MAX_DELAY_MS)
    await settled()
    const atFirstWake = [...download.connection.sent, stream.destroyed]
    context.mock.timers.tick(1000)

    // Assert
    assert.deepEqual(atFirstWake, [false])
    const error = await closed
    assert.ok(error instanceof BridgeError)
    assert.equal(error.message, `The extension did not answer slackDownload within ${timeoutMs}ms`)
    assert.deepEqual(download.connection.sent, [CANCEL])
  })

  it("should cancel and fail when the caller's signal aborts, once", async (context) => {
    // Arrange
    const caller = new AbortController()
    const download = begin(context, { signal: caller.signal })
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    const closed = errorOf(stream)

    // Act
    caller.abort()
    context.mock.timers.tick(TIMEOUT_MS)

    // Assert
    const error = await closed
    assert.ok(error instanceof BridgeError)
    assert.equal(error.message, 'The caller abandoned slackDownload')
    assert.deepEqual(download.connection.sent, [CANCEL])
  })

  it('should fail with FileTooLargeError before and after the stream was handed out, cancelling nothing', async (context) => {
    // Arrange
    const tooLarge = {
      result: {
        ok: false,
        failure: 'file-too-large',
        limitBytes: FILE_DOWNLOAD_MAX_BYTES,
        receivedBytes: FILE_DOWNLOAD_MAX_BYTES + 7,
      },
    }

    const before = begin(context)
    const after = begin(context)
    sendPart(after, 0, counting(FILE_CHUNK_BYTES))
    const stream = await after.handedOut
    const read = buffer(stream)

    // Act
    reply(before, tooLarge)
    reply(after, tooLarge)

    // Assert
    for (const rejecting of [before.handedOut, read]) {
      await assert.rejects(rejecting, (error) => {
        assert.ok(error instanceof FileTooLargeError)
        assert.deepEqual(
          [error.limitBytes, error.receivedBytes],
          [FILE_DOWNLOAD_MAX_BYTES, FILE_DOWNLOAD_MAX_BYTES + 7]
        )

        assert.equal(
          error.message,
          `Slack sent more than the ${FILE_DOWNLOAD_MAX_BYTES}-byte download limit for the file: ` +
            `${FILE_DOWNLOAD_MAX_BYTES + 7} bytes had arrived when the download was stopped, so no complete file was returned`
        )

        return true
      })
    }

    assert.deepEqual([before.connection.sent, after.connection.sent.filter(({ type }) => type === 'cancel')], [[], []])
  })

  it("should fail with the extension's error, cancelling nothing", async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const read = buffer(await download.handedOut)

    // Act
    reply(download, { error: "The file's bytes stopped arriving after 524288 bytes, so no complete file was returned" })

    // Assert
    await assert.rejects(read, {
      name: 'BridgeError',
      message:
        "The extension failed slackDownload: The file's bytes stopped arriving after 524288 bytes, so no complete file was returned",
    })

    assert.deepEqual(download.connection.sent, [ack(0)])
  })

  it('should settle once whatever a cancel that throws, before and after the stream was handed out', async (context) => {
    // Arrange
    const before = begin(context)
    const after = begin(context)
    sendPart(after, 0, counting(FILE_CHUNK_BYTES))
    const stream = await after.handedOut
    const closed = errorOf(stream)
    before.connection.isCancelThrowing = true
    after.connection.isCancelThrowing = true
    const timedOut = { message: `The extension did not answer slackDownload within ${TIMEOUT_MS}ms` }
    const rejected = assert.rejects(before.handedOut, timedOut)

    // Act
    context.mock.timers.tick(TIMEOUT_MS)

    // Assert
    await rejected
    const error = await closed
    assert.ok(error instanceof BridgeError)
    assert.equal(error.message, timedOut.message)
    assert.deepEqual([before.connection.sent, after.connection.sent], [[CANCEL], [CANCEL]])
    assert.deepEqual([before.connection.calls.size, after.connection.calls.size], [0, 0])
  })

  it('should end a stream its consumer destroys though the cancel throws', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    download.connection.isCancelThrowing = true

    // Act
    stream.destroy()

    // Assert
    assert.equal(await errorOf(stream), null)
    assert.deepEqual([download.connection.sent, download.connection.calls.size], [[CANCEL], 0])
  })

  it('should send no cancel on a connection that can no longer carry it', async (context) => {
    // Arrange
    const download = begin(context)
    sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    const stream = await download.handedOut
    download.connection.state = 'closed'

    // Act
    stream.destroy()
    await settled()

    // Assert
    assert.deepEqual(download.connection.sent, [])
  })

  it('should change nothing on a part, a reply, a read or the clock once it settled', async (context) => {
    // Arrange - one download failed by its timeout, one succeeded
    const failed = begin(context)
    sendPart(failed, 0, counting(FILE_CHUNK_BYTES))
    const failedStream = await failed.handedOut
    context.mock.timers.tick(TIMEOUT_MS)
    await errorOf(failedStream)

    const done = begin(context)
    sendPart(done, 0, counting(10))
    const doneStream = await done.handedOut
    await until(() => done.connection.sent.length === 1)
    succeed(done, 10)
    const doneBytes = await buffer(doneStream)

    // Act
    for (const download of [failed, done]) {
      sendPart(download, 1, counting(10))
      download.call.resolve({ ok: true, byteLength: 20 })
      download.call.reject(new BridgeError('The browser bridge closed'))
    }

    context.mock.timers.tick(TIMEOUT_MS)
    await settled()

    // Assert
    assert.deepEqual([failed.connection.sent, done.connection.sent], [[CANCEL], [ack(0)]])
    assert.deepEqual([failedStream.destroyed, doneBytes], [true, counting(10)])
    assert.deepEqual([failed.connection.calls.size, done.connection.calls.size], [0, 0])
  })
})

describe('[client] Download stream - parts that break the sequence', () => {
  // A broken sequence fails the download alone, cancelling it, with what was wrong.
  const assertBroken = async (download: IDownload, rejecting: Promise<unknown>, check: string): Promise<void> => {
    await assert.rejects(rejecting, {
      name: 'BridgeError',
      message: new RegExp(`breaks the protocol \\(${check.replaceAll(/[()]/gu, '\\$&')}\\)$`, 'u'),
    })

    assert.deepEqual(download.connection.sent.at(-1), CANCEL)
    assert.equal(download.connection.calls.size, 0)
  }

  it('should refuse a first part that is not part 0', async (context) => {
    // Arrange
    const download = begin(context)

    // Act
    sendPart(download, 1, counting(10))

    // Assert
    await assertBroken(download, download.handedOut, 'part 1 came where part 0 was due')
  })

  it('should refuse a part while the one before is unacknowledged, and a success with an ack owed', async (context) => {
    // Arrange
    const early = begin(context)
    const owing = begin(context)

    for (const download of [early, owing]) {
      sendPart(download, 0, counting(FILE_CHUNK_BYTES))
    }

    const failures = [failureOf(await early.handedOut), failureOf(await owing.handedOut)]
    await settled()

    // Act - neither stream is read, so part 0's ack is owed in both
    sendPart(early, 1, counting(10))
    succeed(owing, FILE_CHUNK_BYTES)

    // Assert
    await assertBroken(early, failures[0] ?? Promise.resolve(), 'part 1 came while part 0 was unacknowledged')
    await assertBroken(owing, failures[1] ?? Promise.resolve(), 'the download ended while part 0 was unacknowledged')
    assert.deepEqual([early.connection.sent, owing.connection.sent], [[CANCEL], [CANCEL]])
  })

  it('should refuse a part after a short one, a part longer than a part may be, and bytes past the limit', async (context) => {
    // Arrange - a short part 0; a part 0 of one byte too many; a limit one part and five bytes long
    const afterShort = begin(context)
    const tooLong = begin(context)
    const pastLimit = begin(context, { limitBytes: FILE_CHUNK_BYTES + 5 })
    sendPart(afterShort, 0, counting(10))
    const afterShortRead = buffer(await afterShort.handedOut)
    await until(() => afterShort.connection.sent.length === 1)
    sendPart(pastLimit, 0, counting(FILE_CHUNK_BYTES))
    const pastLimitRead = buffer(await pastLimit.handedOut)
    await until(() => pastLimit.connection.sent.length === 1)

    // Act
    sendPart(afterShort, 1, counting(10))
    sendPart(tooLong, 0, counting(FILE_CHUNK_BYTES + 1))
    sendPart(pastLimit, 1, counting(6))

    // Assert
    await assertBroken(afterShort, afterShortRead, `part 1 came after a part shorter than ${FILE_CHUNK_BYTES} bytes`)

    await assertBroken(
      tooLong,
      tooLong.handedOut,
      `part 0 holds ${FILE_CHUNK_BYTES + 1} bytes, more than ${FILE_CHUNK_BYTES}`
    )

    await assertBroken(
      pastLimit,
      pastLimitRead,
      `part 1 brings the file to ${FILE_CHUNK_BYTES + 6} bytes, past the ${FILE_CHUNK_BYTES + 5}-byte limit`
    )
  })

  it('should refuse a success whose length is not what the parts added up to, or a result that does not read', async (context) => {
    // Arrange
    const short = begin(context)
    const withoutParts = begin(context)
    const unread = begin(context)
    sendPart(short, 0, counting(10))
    const shortRead = buffer(await short.handedOut)
    await until(() => short.connection.sent.length === 1)

    // Act
    succeed(short, 11)
    succeed(withoutParts, 3)
    reply(unread, { result: { downloadId: '5b0d7e3a-9c41-4f2e-8a6b-1d2c3e4f5a6b', byteLength: 3 } })

    // Assert
    await assertBroken(short, shortRead, 'the download ended at 11 bytes where 10 arrived')
    await assertBroken(withoutParts, withoutParts.handedOut, 'the download ended at 3 bytes where 0 arrived')
    await assertBroken(unread, unread.handedOut, 'its result does not read')
  })
})
