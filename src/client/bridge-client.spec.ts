import assert from 'node:assert/strict'
import type { Socket } from 'node:net'
import { PassThrough, type Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { describe, it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { COMPONENT_VERSION } from '../host/component-version.js'
import {
  atEnd,
  createQueue,
  drained,
  EXTENSION_HELLO,
  HOST_VERSION,
  type IQueue,
  listenOn,
  startTestRelay,
  temporaryAddress,
} from '../host/testing.js'
import { TIMER_MAX_DELAY_MS } from '../protocol/deadline-timer.js'
import type { BridgeEvent } from '../protocol/events.js'
import { createLineReader, encodeFrame, encodeLine } from '../protocol/framing.js'
import { type ClientMessage, PROTOCOL_REVISION } from '../protocol/messages.js'
import { FILE_CHUNK_BYTES, FILE_DOWNLOAD_MAX_BYTES, FILE_DOWNLOAD_MAX_PARTS, slackEventKey } from '../protocol/slack.js'
import type { BridgeStatus } from '../protocol/status.js'
import { BridgeClient, BridgeIncompatibleError, FileTooLargeError, type IBridgeState } from './bridge-client.js'
import { RelayConnection } from './relay-connection.js'

const ACCOUNT = { teamId: 'T0EXAMPLE1', userId: 'U0EXAMPLE1' }
// The request timeout of a client in these tests, well inside the test runner's timeout.
const REQUEST_TIMEOUT_MS = 5000
// How long a listening client of these tests waits before it connects again: short, so a test that waits for it ends
// soon, and a spec that tells the delay from none sets the clock itself.
const RECONNECT_DELAY_MS = 50

const STATUS: BridgeStatus = {
  type: 'status',
  identities: [{ tabId: 7, teamId: 'T0EXAMPLE1', userId: 'U0EXAMPLE1', teamName: 'Example Workspace' }],
  captures: [{ tabId: 7, state: 'attached', isSocketOpen: true }],
  queue: { state: 'committing', droppedEvents: 0 },
}

interface IRejectedEvent {
  readonly event: BridgeEvent
  readonly error: unknown
}

// The relay with the extension's end of its pipe in the test's hands: frames written to input reach the relay, and
// what the relay sends the extension is taken one frame at a time with next.
interface IExtensionEnd {
  readonly input: PassThrough
  readonly next: () => Promise<unknown>
  // How many frames came that nobody took yet.
  readonly size: () => number
}

const eventAt = (ts: string): BridgeEvent => {
  const frame = { type: 'message', channel: 'D0EXAMPLE1', ts, text: 'hello' } as const

  return { type: 'event', id: slackEventKey(ACCOUNT, frame), account: ACCOUNT, frame }
}

const fromExtension = ({ input }: IExtensionEnd, frame: unknown): void => {
  input.write(encodeFrame(frame))
}

// A relay whose extension has not said hello yet, with the host's hello to the extension taken.
const openRelay = async (context: TestContext, socketPath: string): Promise<IExtensionEnd> => {
  const { input, frames } = await startTestRelay(context, socketPath)
  const hello = await frames.next()
  assert.ok(typeof hello === 'object' && hello !== null && 'type' in hello && hello.type === 'hello')

  return { input, next: frames.next, size: frames.size }
}

const createClient = (
  context: TestContext,
  socketPath: string,
  requestTimeoutMs: number
): { client: BridgeClient; rejected: IRejectedEvent[] } => {
  const rejected: IRejectedEvent[] = []

  const client = new BridgeClient({
    socketPath,
    requestTimeoutMs,
    reconnectDelayMs: RECONNECT_DELAY_MS,
    onHandlerError: (event, error) => rejected.push({ event, error }),
  })

  atEnd(context, () => client.close())

  return { client, rejected }
}

// A client of a relay whose extension said hello.
const startClient = async (
  context: TestContext
): Promise<{ client: BridgeClient; extension: IExtensionEnd; rejected: IRejectedEvent[] }> => {
  const socketPath = await temporaryAddress(context)
  const extension = await openRelay(context, socketPath)
  fromExtension(extension, EXTENSION_HELLO)

  return { ...createClient(context, socketPath, REQUEST_TIMEOUT_MS), extension }
}

describe('[client] Bridge client - configuration', () => {
  for (const requestTimeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    it(`should refuse a request timeout of ${requestTimeoutMs}, before any connection or timer`, async (context) => {
      // Arrange
      const socketPath = await temporaryAddress(context)
      const connections = { count: 0 }

      await listenOn(context, socketPath, {}, () => {
        connections.count += 1
      })

      // Act + Assert
      assert.throws(
        () =>
          new BridgeClient({
            socketPath,
            requestTimeoutMs,
            reconnectDelayMs: RECONNECT_DELAY_MS,
            onHandlerError: () => undefined,
          }),
        {
          name: 'RangeError',
          message: `The bridge client's requestTimeoutMs must be a finite number of milliseconds, not ${requestTimeoutMs}`,
        }
      )

      await drained()
      assert.equal(connections.count, 0)
    })
  }
})

describe('[client] Bridge client - events', () => {
  it('should acknowledge an event only once its handler resolves', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const event = eventAt('1700000001.000100')
    const received = Promise.withResolvers<BridgeEvent>()
    const committed = Promise.withResolvers<undefined>()

    client.listen((taken) => {
      received.resolve(taken)

      return committed.promise
    })

    assert.deepEqual(await extension.next(), { type: 'listener' })

    // Act
    fromExtension(extension, event)
    const taken = await received.promise
    const answered = client.call(ACCOUNT, 'auth.test', {})
    const beforeCommit = await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true } })
    await answered
    committed.resolve(undefined)
    const afterCommit = await extension.next()

    // Assert
    assert.deepEqual(taken, event)
    assert.ok(typeof beforeCommit === 'object' && beforeCommit !== null && 'deadline' in beforeCommit)
    const { deadline: _deadline, ...request } = beforeCommit

    assert.deepEqual(request, {
      type: 'request',
      id: 1,
      method: 'slackCall',
      params: { account: ACCOUNT, method: 'auth.test', params: {} },
    })

    assert.deepEqual(afterCommit, { type: 'ack', id: event.id })
  })

  it('should leave an event unacknowledged when its handler rejects, and report it', async (context) => {
    // Arrange
    const { client, extension, rejected } = await startClient(context)
    const [failed, committed] = [eventAt('1700000001.000100'), eventAt('1700000002.000100')]
    const commitError = new Error('The inbox did not commit')
    client.listen((event) => (event.id === failed.id ? Promise.reject(commitError) : Promise.resolve()))
    await extension.next()

    // Act
    fromExtension(extension, failed)
    fromExtension(extension, committed)
    const ack = await extension.next()

    // Assert
    assert.deepEqual(ack, { type: 'ack', id: committed.id })
    assert.deepEqual(rejected, [{ event: failed, error: commitError }])
  })

  it("should hand one platform's events to the handler one at a time, in the order they came", async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const [first, second] = [eventAt('1700000001.000100'), eventAt('1700000002.000100')]
    const [firstCommit, secondCommit] = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()]
    const firstStarted = Promise.withResolvers<undefined>()
    const started: BridgeEvent[] = []

    client.listen((event) => {
      started.push(event)
      firstStarted.resolve(undefined)

      return (event.id === first.id ? firstCommit : secondCommit).promise
    })

    await extension.next()

    // Act - the reply comes after both events on the one connection, so both reached the client before it
    fromExtension(extension, first)
    fromExtension(extension, second)
    await firstStarted.promise
    const answered = client.call(ACCOUNT, 'auth.test', {})
    await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true } })
    await answered
    const startedBeforeCommit = [...started]
    firstCommit.resolve(undefined)
    const firstAck = await extension.next()
    secondCommit.resolve(undefined)
    const secondAck = await extension.next()

    // Assert
    assert.deepEqual(startedBeforeCommit, [first])
    assert.deepEqual(started, [first, second])

    assert.deepEqual(
      [firstAck, secondAck],
      [
        { type: 'ack', id: first.id },
        { type: 'ack', id: second.id },
      ]
    )
  })
})

describe('[client] Bridge client - status', () => {
  it('should publish each status snapshot, and undefined once the relay went away', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const published = createQueue<BridgeStatus | undefined>()
    client.onStatus(published.put)
    client.listen(() => Promise.resolve())
    await extension.next()

    // Act
    fromExtension(extension, STATUS)
    const snapshot = await published.next()
    const latest = client.status()
    extension.input.end()
    const gone = await published.next()

    // Assert
    assert.deepEqual([snapshot, latest, gone], [STATUS, STATUS, undefined])
  })
})

describe('[client] Bridge client - a handover between hosts', () => {
  it('should lose its status, connect again once its delay passed and listen at the host that took over', async (context) => {
    // Arrange - a listening client of the first host, and from here the test's own clock for its reconnect delay
    const socketPath = await temporaryAddress(context)
    const first = await openRelay(context, socketPath)
    fromExtension(first, EXTENSION_HELLO)
    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)
    const published = createQueue<BridgeStatus | undefined>()
    client.onStatus(published.put)
    client.listen(() => Promise.resolve())
    assert.deepEqual(await first.next(), { type: 'listener' })
    fromExtension(first, STATUS)
    assert.deepEqual(await published.next(), STATUS)
    context.mock.timers.enable({ apis: ['setTimeout'] })

    // Act - a second host takes the address over
    const second = await openRelay(context, socketPath)
    fromExtension(second, EXTENSION_HELLO)
    const gone = [await published.next(), client.status()]
    const connections = [client.bridgeState().connection]
    context.mock.timers.tick(RECONNECT_DELAY_MS - 1)
    connections.push(client.bridgeState().connection)
    context.mock.timers.tick(1)
    connections.push(client.bridgeState().connection)
    context.mock.timers.reset()
    const listener = await second.next()
    fromExtension(second, STATUS)
    const again = await published.next()

    // Assert - no connection until the delay has passed in full, then one that listens at the second host
    assert.deepEqual(gone, [undefined, undefined])
    assert.deepEqual(connections, ['closed', 'closed', 'awaiting-hello'])
    assert.deepEqual([listener, again], [{ type: 'listener' }, STATUS])
  })

  it('should reject a call in flight as closed, and never send it to the host that took over', async (context) => {
    // Arrange - the first host's extension has the request
    const socketPath = await temporaryAddress(context)
    const first = await openRelay(context, socketPath)
    fromExtension(first, EXTENSION_HELLO)
    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)
    const inFlight = client.call(ACCOUNT, 'chat.postMessage', { channel: 'C0EXAMPLE1', text: 'hi' })
    await first.next()

    const closed = assert.rejects(inFlight, {
      name: 'BridgeError',
      message: 'The browser bridge closed (the browser quit or the extension reloaded)',
    })

    // Act - a second host takes the address over, and the client calls again
    const second = await openRelay(context, socketPath)
    fromExtension(second, EXTENSION_HELLO)
    await closed
    const next = client.call(ACCOUNT, 'auth.test', {})
    const request = await second.next()

    // Assert - the first frame the second host's extension gets is the later call
    assert.ok(typeof request === 'object' && request !== null && 'id' in request && 'params' in request)
    assert.deepEqual(request.params, { account: ACCOUNT, method: 'auth.test', params: {} })
    fromExtension(second, { type: 'reply', id: request.id, result: { ok: true } })
    assert.deepEqual(await next, { ok: true })
    assert.equal(second.size(), 0)
  })

  it('should reject a call as unreachable while no host listens, with nothing written', async (context) => {
    // Arrange - an address nothing listens at
    const socketPath = await temporaryAddress(context)
    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)

    // Act
    const unreachable = client.call(ACCOUNT, 'chat.postMessage', { channel: 'C0EXAMPLE1', text: 'hi' })

    await assert.rejects(unreachable, {
      name: 'BridgeError',
      message:
        `Could not reach the browser bridge at ${socketPath}. Is the browser running with the Misha extension ` +
        'loaded and its native host installed?',
    })

    const host = await openRelay(context, socketPath)
    fromExtension(host, EXTENSION_HELLO)
    const next = client.call(ACCOUNT, 'auth.test', {})
    const request = await host.next()

    // Assert - a host that starts afterwards gets the later call first, and nothing of the earlier one
    assert.ok(typeof request === 'object' && request !== null && 'id' in request && 'params' in request)
    assert.deepEqual(request.params, { account: ACCOUNT, method: 'auth.test', params: {} })
    fromExtension(host, { type: 'reply', id: request.id, result: { ok: true } })
    assert.deepEqual(await next, { ok: true })
    assert.equal(host.size(), 0)
  })
})

describe('[client] Bridge client - Slack calls', () => {
  it('should send a call with the deadline its timeout sets, and answer its checked result', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)

    const startedAt = Date.now()

    // Act
    const answered = client.call(ACCOUNT, 'auth.test', {})
    const request = await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true } })

    // Assert
    assert.ok(typeof request === 'object' && request !== null && 'deadline' in request)
    const { deadline, ...sent } = request
    assert.deepEqual(sent, {
      type: 'request',
      id: 1,
      method: 'slackCall',
      params: { account: ACCOUNT, method: 'auth.test', params: {} },
    })

    assert.ok(
      typeof deadline === 'number' &&
        deadline >= startedAt + REQUEST_TIMEOUT_MS &&
        deadline <= Date.now() + REQUEST_TIMEOUT_MS
    )

    assert.deepEqual(await answered, { ok: true })
  })

  it("should refuse an answer that does not read as the method's result", async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)

    // Act
    const answered = client.call(ACCOUNT, 'auth.test', {})
    await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: 'yes' } })

    // Assert
    await assert.rejects(answered, { name: 'ZodError' })
  })

  it('should fail with the error the extension answered', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)

    // Act
    const answered = client.call(ACCOUNT, 'auth.test', {})
    await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, error: 'Cannot access contents of the page' })

    // Assert
    await assert.rejects(answered, {
      name: 'BridgeError',
      message: 'The extension failed slackCall: Cannot access contents of the page',
    })
  })
})

describe('[client] Bridge client - abandoned calls', () => {
  it('should abandon only the call whose signal aborts, and cancel it at the extension', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const controller = new AbortController()
    const abandoned = client.call(ACCOUNT, 'chat.postMessage', { channel: 'C0EXAMPLE1', text: 'hi' }, controller.signal)
    await extension.next()
    const kept = client.call(ACCOUNT, 'auth.test', {})
    await extension.next()

    const rejected = assert.rejects(abandoned, { name: 'BridgeError', message: 'The caller abandoned slackCall' })

    // Act
    controller.abort()
    const cancel = await extension.next()
    fromExtension(extension, { type: 'reply', id: 2, result: { ok: true } })

    // Assert
    assert.deepEqual(cancel, { type: 'cancel', id: 1 })
    await rejected
    assert.deepEqual(await kept, { ok: true })
  })

  it('should cancel a call at the extension when its timeout passes, naming the configured timeout', async (context) => {
    // Arrange - a relay whose extension said hello, and a client with a short timeout of its own
    const socketPath = await temporaryAddress(context)
    const extension = await openRelay(context, socketPath)
    fromExtension(extension, EXTENSION_HELLO)
    const timeoutMs = 200
    const { client } = createClient(context, socketPath, timeoutMs)
    const late = client.call(ACCOUNT, 'auth.test', {})
    const rejected = assert.rejects(late, {
      name: 'BridgeError',
      message: 'The extension did not answer slackCall within 200ms',
    })
    await extension.next()

    // Act
    const cancel = await extension.next()

    // Assert
    assert.deepEqual(cancel, { type: 'cancel', id: 1 })
    await rejected
  })

  it('should reject a timed-out call and a call a part came for, though their cancel throws', async (context) => {
    // Arrange - every cancel the connection is asked to send throws, after one attempt; the clock is the test's from
    // before the client exists, so it stands still while both requests go out and the part comes
    const socketPath = await temporaryAddress(context)
    const extension = await openRelay(context, socketPath)
    fromExtension(extension, EXTENSION_HELLO)
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
    const timeoutMs = 300
    const { client } = createClient(context, socketPath, timeoutMs)
    const { send } = RelayConnection.prototype
    const cancels: unknown[] = []
    const connections = new Set<RelayConnection>()

    context.mock.method(
      RelayConnection.prototype,
      'send',
      function sendRefusingCancel(this: RelayConnection, message: ClientMessage) {
        connections.add(this)
        if (message.type === 'cancel') {
          cancels.push(message)
          throw new Error('The socket refused the write')
        }

        send.call(this, message)
      }
    )

    const late = client.call(ACCOUNT, 'auth.test', {})
    const timedOut = assert.rejects(late, { message: `The extension did not answer slackCall within ${timeoutMs}ms` })
    await extension.next()
    const parted = client.call(ACCOUNT, 'auth.test', {})

    const failed = assert.rejects(parted, {
      message: 'The extension sent a download part for slackCall, which downloads nothing',
    })

    await extension.next()

    // Act - the part rejects call 2 with the clock still, then the clock runs call 1 out
    fromExtension(extension, partOf(2, 0, counting(10)))
    await failed
    const cancelsBeforeTimeout = [...cancels]
    context.mock.timers.tick(timeoutMs)
    await timedOut

    // Assert
    assert.deepEqual(cancelsBeforeTimeout, [{ type: 'cancel', id: 2 }])

    assert.deepEqual(cancels, [
      { type: 'cancel', id: 2 },
      { type: 'cancel', id: 1 },
    ])

    assert.deepEqual(
      [...connections].map(({ calls }) => calls.size),
      [0]
    )
  })

  it('should send nothing for a call whose signal aborted before it went out', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const controller = new AbortController()
    controller.abort()

    // Act
    const abandoned = client.call(ACCOUNT, 'auth.test', {}, controller.signal)

    await assert.rejects(abandoned, {
      name: 'BridgeError',
      message: 'The caller abandoned slackCall before it was sent',
    })

    const next = client.call(ACCOUNT, 'auth.test', {})
    const request = await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true } })

    // Assert
    assert.ok(typeof request === 'object' && request !== null && 'method' in request)
    assert.equal(request.method, 'slackCall')
    assert.deepEqual(await next, { ok: true })
  })
})

// A relay of the test's own on the socket: it greets each connection as greet says, and keeps every line it is sent.
const startFakeRelay = async (
  context: TestContext,
  socketPath: string,
  greet: (socket: Socket) => void
): Promise<{ received: IQueue<unknown>; connections: IQueue<Socket> }> => {
  const received = createQueue<unknown>()
  const connections = createQueue<Socket>()

  await listenOn(context, socketPath, {}, (socket) => {
    socket.setEncoding('utf8')
    socket.on('data', createLineReader(received.put))
    socket.on('error', () => undefined)
    connections.put(socket)
    greet(socket)
  })

  return { received, connections }
}

const hostHello = (protocolRevision: number): Readonly<Record<string, unknown>> => ({
  type: 'hello',
  role: 'host',
  protocolRevision,
  componentVersion: HOST_VERSION,
})

const READY_LEG = { type: 'extension-leg', state: 'ready' }
const CLIENT_END = { role: 'client', protocolRevision: PROTOCOL_REVISION, componentVersion: COMPONENT_VERSION }

const clientDiagnostic = (
  reason: string,
  leg: string,
  peer: Readonly<Record<string, unknown>>,
  recovery: string
): Readonly<Record<string, unknown>> => ({
  type: 'bridge-incompatible',
  reason,
  leg,
  local: CLIENT_END,
  peer,
  recovery,
})

// The diagnostic a rejection carries, or a failure of the test when it carries none.
const diagnosticOf = async (rejecting: Promise<unknown>): Promise<unknown> => {
  const error = await rejecting.then(
    () => assert.fail('The call resolved'),
    (failure: unknown) => failure
  )

  assert.ok(error instanceof BridgeIncompatibleError)

  return error.diagnostic
}

const FILE_URL = 'https://files.slack.com/files-pri/T0EXAMPLE1-F0EXAMPLE1/notes.txt'

const settledNow = (): boolean => true

// Bytes whose values count up, so their order shows.
const counting = (length: number, from = 0): Buffer => Buffer.from(Array.from({ length }, (_, at) => (from + at) % 251))

const partOf = (id: number, index: number, bytes: Uint8Array): Readonly<Record<string, unknown>> => ({
  type: 'reply-part',
  id,
  index,
  data: Buffer.from(bytes).toString('base64'),
})

// The error a stream was destroyed with, once it closes.
const errorOf = (stream: Readable): Promise<unknown> =>
  stream.closed
    ? Promise.resolve(stream.errored)
    : new Promise((resolve) => {
        stream.once('close', () => resolve(stream.errored))
      })

// The method of the request the extension got next.
const methodOf = async (extension: IExtensionEnd): Promise<unknown> => {
  const request = await extension.next()
  assert.ok(typeof request === 'object' && request !== null && 'method' in request)

  return request.method
}

// A relay of the test's own that greets a client as ready and answers its first request, once the client's hello and
// that request came, with lines, all in one write.
const answeringRelay = async (context: TestContext, lines: readonly unknown[]): Promise<string> => {
  const socketPath = await temporaryAddress(context)

  await startFakeRelay(context, socketPath, (socket) => {
    let received = 0

    socket.on(
      'data',
      createLineReader(() => {
        received += 1
        if (received === 2) {
          socket.write(lines.map((line) => encodeLine(line)).join(''))
        }
      })
    )

    socket.write(`${encodeLine(hostHello(PROTOCOL_REVISION))}${encodeLine(READY_LEG)}`)
  })

  return socketPath
}

describe('[client] Bridge client - downloads', () => {
  it('should stream a file part by part as it is read, acking each part, and send no cancel at its end', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const downloading = client.download(ACCOUNT, FILE_URL)
    const request = await extension.next()
    fromExtension(extension, partOf(1, 0, counting(FILE_CHUNK_BYTES)))
    const read = buffer(await downloading)

    // Act
    const firstAck = await extension.next()
    fromExtension(extension, partOf(1, 1, counting(10, FILE_CHUNK_BYTES)))
    const secondAck = await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true, byteLength: FILE_CHUNK_BYTES + 10 } })

    // Assert
    assert.partialDeepStrictEqual(request, {
      type: 'request',
      id: 1,
      method: 'slackDownload',
      params: { account: ACCOUNT, url: FILE_URL },
    })

    assert.deepEqual(
      [firstAck, secondAck],
      [
        { type: 'part-ack', id: 1, index: 0 },
        { type: 'part-ack', id: 1, index: 1 },
      ]
    )

    assert.deepEqual(await read, counting(FILE_CHUNK_BYTES + 10))
    const next = client.call(ACCOUNT, 'auth.test', {})
    assert.equal(await methodOf(extension), 'slackCall')
    fromExtension(extension, { type: 'reply', id: 2, result: { ok: true } })
    assert.deepEqual(await next, { ok: true })
  })

  it('should send no ack for a full first part nobody reads, and cancel the download when its timeout passes', async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    const extension = await openRelay(context, socketPath)
    fromExtension(extension, EXTENSION_HELLO)
    const timeoutMs = 300
    const { client } = createClient(context, socketPath, timeoutMs)
    const downloading = client.download(ACCOUNT, FILE_URL)
    await extension.next()
    fromExtension(extension, partOf(1, 0, counting(FILE_CHUNK_BYTES)))
    const stream = await downloading

    // Act
    const next = await extension.next()

    // Assert
    assert.deepEqual(next, { type: 'cancel', id: 1 })
    const error = await errorOf(stream)
    assert.ok(error instanceof Error)
    assert.equal(error.message, 'The extension did not answer slackDownload within 300ms')
  })

  it('should complete a short file nobody reads, keeping its bytes for a later read', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const downloading = client.download(ACCOUNT, FILE_URL)
    await extension.next()
    fromExtension(extension, partOf(1, 0, counting(10)))
    const stream = await downloading

    // Act
    const ack = await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true, byteLength: 10 } })
    await drained()

    // Assert
    assert.deepEqual(ack, { type: 'part-ack', id: 1, index: 0 })
    assert.deepEqual(await buffer(stream), counting(10))
  })

  it('should refuse a file past the limit before any part with FileTooLargeError', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const downloading = client.download(ACCOUNT, FILE_URL)
    await extension.next()

    // Act
    fromExtension(extension, {
      type: 'reply',
      id: 1,
      result: {
        ok: false,
        failure: 'file-too-large',
        limitBytes: FILE_DOWNLOAD_MAX_BYTES,
        receivedBytes: FILE_DOWNLOAD_MAX_BYTES + 1,
      },
    })

    // Assert
    await assert.rejects(downloading, (error) => error instanceof FileTooLargeError)
  })

  for (const [name, terminal, expected] of [
    [
      'an error',
      { type: 'reply', id: 1, error: 'The caller gave up after 524288 bytes of the file had arrived' },
      {
        name: 'BridgeError',
        message: 'The extension failed slackDownload: The caller gave up after 524288 bytes of the file had arrived',
      },
    ],
    [
      'a too-large refusal',
      {
        type: 'reply',
        id: 1,
        result: {
          ok: false,
          failure: 'file-too-large',
          limitBytes: FILE_DOWNLOAD_MAX_BYTES,
          receivedBytes: FILE_DOWNLOAD_MAX_BYTES + 1,
        },
      },
      { name: 'FileTooLargeError' },
    ],
  ] as const) {
    it(`should keep ${name} that comes in the same read as a part for the stream's later reader`, async (context) => {
      // Arrange
      const socketPath = await answeringRelay(context, [partOf(1, 0, counting(FILE_CHUNK_BYTES)), terminal])
      const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)

      // Act
      const stream = await client.download(ACCOUNT, FILE_URL)
      await drained()

      // Assert
      await assert.rejects(buffer(stream), expected)
    })
  }

  for (const [name, part] of [
    ['data that is not base64', { type: 'reply-part', id: 1, index: 0, data: 'not base64!' }],
    ['an index past the largest download', partOf(1, FILE_DOWNLOAD_MAX_PARTS, counting(10))],
  ] as const) {
    it(`should close the connection and fail every call on a part with ${name}`, async (context) => {
      // Arrange - the download and a Slack call wait on the one connection
      const socketPath = await temporaryAddress(context)

      const relay = await startFakeRelay(context, socketPath, (socket) => {
        socket.write(`${encodeLine(hostHello(PROTOCOL_REVISION))}${encodeLine(READY_LEG)}`)
      })

      const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)
      const downloading = client.download(ACCOUNT, FILE_URL)
      const socket = await relay.connections.next()
      await relay.received.next()
      await relay.received.next()
      const closing = client.call(ACCOUNT, 'auth.test', {})
      await relay.received.next()

      // Act
      socket.write(encodeLine(part))

      // Assert
      const closed = {
        name: 'BridgeError',
        message: 'The browser bridge closed (the browser quit or the extension reloaded)',
      }
      await assert.rejects(downloading, closed)
      await assert.rejects(closing, closed)
    })
  }

  it('should fail and cancel only the download whose part breaks its sequence', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const downloading = client.download(ACCOUNT, FILE_URL)
    await extension.next()
    const closing = client.call(ACCOUNT, 'auth.test', {})
    await extension.next()

    const failed = assert.rejects(downloading, {
      name: 'BridgeError',
      message: 'The extension sent a download part that breaks the protocol (part 1 came where part 0 was due)',
    })

    // Act
    fromExtension(extension, partOf(1, 1, counting(10)))
    const cancel = await extension.next()
    fromExtension(extension, { type: 'reply', id: 2, result: { ok: true } })

    // Assert
    assert.deepEqual(cancel, { type: 'cancel', id: 1 })
    await failed
    assert.deepEqual(await closing, { ok: true })
  })

  it('should fail and cancel a call that downloads nothing when a part comes for it', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const closing = client.call(ACCOUNT, 'auth.test', {})
    await extension.next()

    const failed = assert.rejects(closing, {
      name: 'BridgeError',
      message: 'The extension sent a download part for slackCall, which downloads nothing',
    })

    // Act
    fromExtension(extension, partOf(1, 0, counting(10)))
    const cancel = await extension.next()

    // Assert
    assert.deepEqual(cancel, { type: 'cancel', id: 1 })
    await failed
  })

  it("should fail a stream after its first part when the browser's pipe ends", async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)
    const downloading = client.download(ACCOUNT, FILE_URL)
    await extension.next()
    fromExtension(extension, partOf(1, 0, counting(FILE_CHUNK_BYTES)))
    const stream = await downloading

    // Act
    extension.input.end()

    // Assert
    await assert.rejects(buffer(stream), {
      name: 'BridgeError',
      message: 'The browser bridge closed (the browser quit or the extension reloaded)',
    })
  })

  it('should fail a stream after its first part when the relay finds the bridge incompatible', async (context) => {
    // Arrange
    const diagnostic = {
      type: 'bridge-incompatible',
      reason: 'revision-mismatch',
      leg: 'extension-host',
      local: { role: 'host', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION },
      peer: { role: 'extension', protocolRevision: 1, componentVersion: '1.2.3' },
      recovery: 'update-extension',
    }

    const socketPath = await answeringRelay(context, [partOf(1, 0, counting(FILE_CHUNK_BYTES)), diagnostic])
    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)

    // Act
    const stream = await client.download(ACCOUNT, FILE_URL)

    // Assert
    await assert.rejects(buffer(stream), (error) => error instanceof BridgeIncompatibleError)
  })
})

describe('[client] Bridge client - handshake', () => {
  it('should say hello as a client of its package version before anything else', async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    const relay = await startFakeRelay(context, socketPath, () => undefined)
    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)

    // Act
    void client.call(ACCOUNT, 'auth.test', {}).catch(() => undefined)
    const hello = await relay.received.next()

    // Assert
    assert.deepEqual(hello, { type: 'hello', ...CLIENT_END })
  })

  it('should become ready with a host and an extension of other package versions of the same revision', async (context) => {
    // Arrange
    const { client, extension } = await startClient(context)

    // Act
    const answered = client.call(ACCOUNT, 'auth.test', {})
    await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true } })

    // Assert
    assert.deepEqual(await answered, { ok: true })
    assert.deepEqual(client.bridgeState(), { connection: 'ready', incompatibility: null })
  })

  for (const revision of [1, 2, PROTOCOL_REVISION + 1]) {
    it(`should fail with the diagnostic against a host of revision ${revision}, and tell the host`, async (context) => {
      // Arrange
      const socketPath = await temporaryAddress(context)

      const relay = await startFakeRelay(context, socketPath, (socket) => {
        socket.write(encodeLine(hostHello(revision)))
        socket.write(encodeLine(READY_LEG))
      })

      const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)

      // Act
      const diagnostic = await diagnosticOf(client.call(ACCOUNT, 'auth.test', {}))
      await relay.received.next()
      const told = await relay.received.next()

      // Assert
      const expected = clientDiagnostic(
        'revision-mismatch',
        'host-client',
        { role: 'host', protocolRevision: revision, componentVersion: HOST_VERSION },
        'restart-browser-and-app'
      )

      assert.deepEqual([diagnostic, told], [expected, expected])
      assert.deepEqual(client.bridgeState(), { connection: 'incompatible', incompatibility: expected })
    })
  }

  it('should take the hello of a host from before versioned hellos for malformed, not for revision 1', async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)

    await startFakeRelay(context, socketPath, (socket) => {
      socket.write(encodeLine({ type: 'hello' }))
    })

    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)

    // Act
    const diagnostic = await diagnosticOf(client.call(ACCOUNT, 'auth.test', {}))

    // Assert
    assert.deepEqual(diagnostic, clientDiagnostic('malformed-hello', 'host-client', {}, 'versions-unchecked'))
  })

  it('should wait past the longest timer delay for a handshake and a reply, failing only at a timeout beyond it', async (context) => {
    // Arrange - a silent host, and a relay whose extension said hello, each with a client of a timeout past the delay
    const timeoutMs = TIMER_MAX_DELAY_MS + 1000
    const silentPath = await temporaryAddress(context)
    await startFakeRelay(context, silentPath, () => undefined)
    const readyPath = await temporaryAddress(context)
    const extension = await openRelay(context, readyPath)
    fromExtension(extension, EXTENSION_HELLO)
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
    const silent = createClient(context, silentPath, timeoutMs).client
    const ready = createClient(context, readyPath, timeoutMs).client
    const unanswered = diagnosticOf(silent.call(ACCOUNT, 'auth.test', {}))
    const late = ready.call(ACCOUNT, 'auth.test', {})
    const timedOut = assert.rejects(late, { message: `The extension did not answer slackCall within ${timeoutMs}ms` })
    await extension.next()

    // Act
    context.mock.timers.tick(TIMER_MAX_DELAY_MS)
    await drained()
    const isSettled = async (call: Promise<unknown>): Promise<boolean> =>
      Promise.race([call.then(settledNow, settledNow), drained().then(() => false)])

    const atFirstWake = [await isSettled(unanswered), await isSettled(late), extension.size()]
    context.mock.timers.tick(1000)

    // Assert
    assert.deepEqual(atFirstWake, [false, false, 0])
    assert.deepEqual(await unanswered, clientDiagnostic('missing-hello', 'host-client', {}, 'versions-unchecked'))
    await timedOut
    assert.deepEqual(await extension.next(), { type: 'cancel', id: 1 })
  })

  it('should fail with missing-hello once its deadline passes with the host silent, and close the connection', async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    await startFakeRelay(context, socketPath, () => undefined)
    const timeoutMs = 200
    const { client } = createClient(context, socketPath, timeoutMs)
    const states = createQueue<IBridgeState>()
    client.onBridgeState(states.put)
    const startedAt = Date.now()

    // Act
    const diagnostic = await diagnosticOf(client.call(ACCOUNT, 'auth.test', {}))
    const elapsedMs = Date.now() - startedAt
    const [expired, closed] = [await states.next(), await states.next()]

    // Assert
    assert.deepEqual(diagnostic, clientDiagnostic('missing-hello', 'host-client', {}, 'versions-unchecked'))

    assert.ok(elapsedMs >= timeoutMs)

    assert.deepEqual(
      [expired, closed],
      [
        { connection: 'awaiting-hello', incompatibility: diagnostic },
        { connection: 'closed', incompatibility: diagnostic },
      ]
    )
  })

  it("should fail with missing-hello on the extension leg once its deadline passes before the extension's hello", async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    await openRelay(context, socketPath)
    const { client } = createClient(context, socketPath, 200)

    // Act
    const diagnostic = await diagnosticOf(client.call(ACCOUNT, 'auth.test', {}))

    // Assert
    assert.deepEqual(diagnostic, clientDiagnostic('missing-hello', 'extension-host', {}, 'versions-unchecked'))
  })

  it("should take a reply before the host's hello for an unexpected frame", async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)

    await startFakeRelay(context, socketPath, (socket) => {
      socket.write(encodeLine({ type: 'reply', id: 1, result: { ok: true } }))
    })

    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)

    // Act
    const diagnostic = await diagnosticOf(client.call(ACCOUNT, 'auth.test', {}))

    // Assert
    assert.deepEqual(diagnostic, clientDiagnostic('unexpected-frame', 'host-client', {}, 'versions-unchecked'))
  })

  it('should fail the calls in flight when the host says hello a second time, never renegotiating', async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)

    const relay = await startFakeRelay(context, socketPath, (socket) => {
      socket.write(encodeLine(hostHello(PROTOCOL_REVISION)))
      socket.write(encodeLine(READY_LEG))
    })

    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)
    const answered = client.call(ACCOUNT, 'auth.test', {})
    await relay.received.next()
    await relay.received.next()
    const socket = await relay.connections.next()

    // Act
    socket.write(encodeLine(hostHello(PROTOCOL_REVISION)))
    const diagnostic = await diagnosticOf(answered)

    // Assert
    assert.deepEqual(
      diagnostic,
      clientDiagnostic(
        'unexpected-frame',
        'host-client',
        { role: 'host', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION },
        'versions-unchecked'
      )
    )
  })

  it("should get the host's diagnostic when it connects after the extension's mismatch, keep it through the disconnect, and clear it on a later complete handshake", async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    const mismatched = await openRelay(context, socketPath)
    fromExtension(mismatched, { ...EXTENSION_HELLO, protocolRevision: PROTOCOL_REVISION - 1 })
    await mismatched.next()
    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)
    const states = createQueue<IBridgeState>()
    client.onBridgeState(states.put)

    // Act
    const first = await diagnosticOf(client.call(ACCOUNT, 'auth.test', {}))
    const again = await diagnosticOf(client.call(ACCOUNT, 'auth.test', {}))
    await states.next()
    mismatched.input.end()
    const afterClose = await states.next()
    const restarted = await openRelay(context, socketPath)
    fromExtension(restarted, EXTENSION_HELLO)
    const answered = client.call(ACCOUNT, 'auth.test', {})
    await restarted.next()
    fromExtension(restarted, { type: 'reply', id: 1, result: { ok: true } })
    await answered

    // Assert
    const expected = {
      type: 'bridge-incompatible',
      reason: 'revision-mismatch',
      leg: 'extension-host',
      local: { role: 'host', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION },
      peer: { role: 'extension', protocolRevision: PROTOCOL_REVISION - 1, componentVersion: '1.2.3' },
      recovery: 'update-extension',
    }

    assert.deepEqual([first, again], [expected, expected])
    assert.deepEqual(afterClose, { connection: 'closed', incompatibility: expected })
    assert.deepEqual(client.bridgeState(), { connection: 'ready', incompatibility: null })
  })

  it('should set the deadline before the connection, so the handshake spends from it', async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    const extension = await openRelay(context, socketPath)
    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)
    const startedAt = Date.now()
    const answered = client.call(ACCOUNT, 'auth.test', {})

    // Act - the extension says hello only after part of the call's budget went
    await delay(100)
    const greetedAt = Date.now()
    fromExtension(extension, EXTENSION_HELLO)
    const request = await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true } })

    // Assert
    assert.ok(typeof request === 'object' && request !== null && 'deadline' in request)
    const { deadline } = request

    assert.ok(
      typeof deadline === 'number' &&
        deadline >= startedAt + REQUEST_TIMEOUT_MS &&
        deadline < greetedAt + REQUEST_TIMEOUT_MS
    )

    assert.deepEqual(await answered, { ok: true })
  })

  it('should abandon a call whose signal aborts during the handshake, sending nothing of it', async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    const extension = await openRelay(context, socketPath)
    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)
    const controller = new AbortController()
    const abandoned = client.call(ACCOUNT, 'auth.test', {}, controller.signal)
    const kept = client.call(ACCOUNT, 'auth.test', {})

    // Act
    controller.abort()

    await assert.rejects(abandoned, {
      name: 'BridgeError',
      message: 'The caller abandoned slackCall before it was sent',
    })

    fromExtension(extension, EXTENSION_HELLO)
    const request = await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true } })

    // Assert
    assert.ok(typeof request === 'object' && request !== null && 'method' in request)
    assert.equal(request.method, 'slackCall')
    assert.deepEqual(await kept, { ok: true })
  })

  it('should send listen only once the handshake completed, so no event or ack flows before', async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    const extension = await openRelay(context, socketPath)
    const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)
    client.listen(() => Promise.resolve())
    const states = createQueue<IBridgeState>()
    client.onBridgeState(states.put)

    // Act
    fromExtension(extension, EXTENSION_HELLO)
    const ready = await states.next()
    const told = await extension.next()

    // Assert
    assert.deepEqual(ready, { connection: 'ready', incompatibility: null })
    assert.deepEqual(told, { type: 'listener' })
  })
})

describe('[client] Bridge client - send boundary', () => {
  it('should send nothing of a call whose signal aborts right after it was made on a ready connection', async (context) => {
    // Arrange - the connection is ready before the call
    const { client, extension } = await startClient(context)
    const warmUp = client.call(ACCOUNT, 'auth.test', {})
    await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true } })
    await warmUp
    const controller = new AbortController()

    // Act
    const abandoned = client.call(ACCOUNT, 'chat.postMessage', { channel: 'C0EXAMPLE1', text: 'hi' }, controller.signal)
    controller.abort()

    await assert.rejects(abandoned, {
      name: 'BridgeError',
      message: 'The caller abandoned slackCall before it was sent',
    })

    const next = client.call(ACCOUNT, 'auth.test', {})
    const request = await extension.next()
    fromExtension(extension, { type: 'reply', id: 2, result: { ok: true } })

    // Assert
    assert.ok(typeof request === 'object' && request !== null && 'method' in request && 'id' in request)
    assert.deepEqual([request.method, request.id], ['slackCall', 2])
    assert.deepEqual(await next, { ok: true })
  })

  for (const [last, reason, isToldBack] of [
    [
      {
        type: 'bridge-incompatible',
        reason: 'malformed-hello',
        leg: 'extension-host',
        local: { role: 'host', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION },
        peer: { role: 'extension' },
        recovery: 'versions-unchecked',
      },
      'malformed-hello',
      false,
    ],
    [hostHello(PROTOCOL_REVISION), 'unexpected-frame', true],
  ] as const) {
    it(`should fail with the typed diagnostic and send nothing when ready and a ${reason} arrive in one chunk`, async (context) => {
      // Arrange
      const socketPath = await temporaryAddress(context)

      const relay = await startFakeRelay(context, socketPath, (socket) => {
        socket.write(`${encodeLine(hostHello(PROTOCOL_REVISION))}${encodeLine(READY_LEG)}${encodeLine(last)}`)
      })

      const { client } = createClient(context, socketPath, REQUEST_TIMEOUT_MS)

      // Act
      const diagnostic = await diagnosticOf(client.call(ACCOUNT, 'auth.test', {}))
      await relay.received.next()
      const toldBack = isToldBack ? await relay.received.next() : null
      await drained()

      // Assert
      assert.ok(typeof diagnostic === 'object' && diagnostic !== null && 'reason' in diagnostic)
      assert.equal(diagnostic.reason, reason)
      assert.deepEqual(toldBack, isToldBack ? diagnostic : null)
      assert.equal(relay.received.size(), 0)
      assert.equal(client.bridgeState().connection, 'incompatible')
    })
  }

  it('should send nothing of a call whose deadline passed between the ready connection and the send', async (context) => {
    // Arrange - the connection is ready, and the clock is the test's from here
    const { client, extension } = await startClient(context)
    const warmUp = client.call(ACCOUNT, 'auth.test', {})
    await extension.next()
    fromExtension(extension, { type: 'reply', id: 1, result: { ok: true } })
    await warmUp
    context.mock.timers.enable({ apis: ['Date'], now: Date.now() })

    // Act
    const late = client.call(ACCOUNT, 'auth.test', {})
    context.mock.timers.tick(REQUEST_TIMEOUT_MS)

    await assert.rejects(late, {
      name: 'BridgeError',
      message: "The caller's deadline passed before slackCall was sent",
    })

    context.mock.timers.reset()
    const next = client.call(ACCOUNT, 'users.info', { user: 'U0EXAMPLE2' })
    const request = await extension.next()
    fromExtension(extension, { type: 'reply', id: 2, result: { ok: true } })

    // Assert
    assert.ok(typeof request === 'object' && request !== null && 'params' in request)
    assert.deepEqual(request.params, { account: ACCOUNT, method: 'users.info', params: { user: 'U0EXAMPLE2' } })
    assert.deepEqual(await next, { ok: true })
  })
})
