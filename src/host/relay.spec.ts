import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection, type Socket } from 'node:net'
import { describe, it } from 'node:test'
import type { BridgeEvent } from '../protocol/events.js'
import { createLineReader, HOST_MESSAGE_MAX_BYTES } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { FILE_CHUNK_BYTES, slackEventKey } from '../protocol/slack.js'
import {
  CLIENT_HELLO,
  closeOf,
  connectClient,
  createQueue,
  DEADLINE,
  drained,
  EXTENSION_HELLO,
  fromExtension,
  HOST_VERSION,
  type IClient,
  type IRelay,
  NO_HOST_ON_WINDOWS,
  openClient,
  openRelay,
  openRelayAt,
  requestFrom,
  roundTrip,
  send,
  serverEnds,
  startRelay,
  startRelayAt,
  startTestRelay,
  stopReading,
  temporaryAddress,
} from './testing.js'

// What every system's host does the same way. What macOS does its own way is in darwin.spec.ts.

const ACCOUNT = { teamId: 'T0EXAMPLE1', userId: 'U0EXAMPLE1' }

const STATUS = {
  type: 'status',
  identities: [],
  captures: [],
  queue: { state: 'committing', droppedEvents: 0 },
}

const eventAt = (ts: string): BridgeEvent => {
  const frame = { type: 'message', channel: 'C0EXAMPLE1', ts, text: 'hello' } as const

  return { type: 'event', id: slackEventKey(ACCOUNT, frame), account: ACCOUNT, frame }
}

describe('[host] Relay - socket takeover', { skip: NO_HOST_ON_WINDOWS }, () => {
  it('should take the socket over from a live relay, whose closing later leaves the new socket in place', async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    const older = await startRelayAt(context, socketPath)
    const olderClient = await connectClient(older)
    const olderClientClose = once(olderClient.socket, 'close')

    // Act
    const newer = await startRelayAt(context, socketPath)
    await olderClientClose
    older.input.end()
    await once(older.input, 'end')

    // Assert
    assert.equal(older.server.listening, false)
    await roundTrip(newer, await connectClient(newer))
  })
})

describe('[host] Relay - requests', { skip: NO_HOST_ON_WINDOWS }, () => {
  it('should renumber requests and route each reply back to the client that asked, under its own id', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [first, second] = [await connectClient(relay), await connectClient(relay)]

    // Act
    send(first, { type: 'request', id: 1, method: 'slackCall', params: { order: 1 }, deadline: DEADLINE })
    const firstRequest = await relay.extension.next()
    send(second, { type: 'request', id: 1, method: 'slackDownload', params: { order: 2 }, deadline: DEADLINE })
    const secondRequest = await relay.extension.next()
    fromExtension(relay, { type: 'reply', id: 2, result: { ok: true } })
    fromExtension(relay, { type: 'reply', id: 1, error: 'Tab 12 closed' })

    // Assert
    assert.deepEqual(
      [firstRequest, secondRequest],
      [
        { type: 'request', id: 1, method: 'slackCall', params: { order: 1 }, deadline: DEADLINE },
        { type: 'request', id: 2, method: 'slackDownload', params: { order: 2 }, deadline: DEADLINE },
      ]
    )

    assert.deepEqual(await second.inbox.next(), { type: 'reply', id: 1, result: { ok: true } })
    assert.deepEqual(await first.inbox.next(), { type: 'reply', id: 1, error: 'Tab 12 closed' })
  })
})

describe('[host] Relay - message size', { skip: NO_HOST_ON_WINDOWS }, () => {
  it('should refuse a request too large for the extension without writing it, keeping the pipe and the client', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const client = await connectClient(relay)
    const text = 'x'.repeat(HOST_MESSAGE_MAX_BYTES)

    // Act
    send(client, { type: 'request', id: 7, method: 'slackCall', params: { text }, deadline: DEADLINE })
    const refusal = await client.inbox.next()

    // Assert
    assert.deepEqual(refusal, {
      type: 'reply',
      id: 7,
      error: `The request is larger than the ${HOST_MESSAGE_MAX_BYTES} bytes the extension takes from its host`,
    })

    await roundTrip(relay, client)
  })

  it('should close a client whose line runs on past the limit, and keep serving the others', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [endless, other] = [await connectClient(relay), await connectClient(relay)]
    const closed = closeOf(endless)

    // Act
    endless.socket.write('x'.repeat(2 * HOST_MESSAGE_MAX_BYTES + 1))
    await closed

    // Assert
    await roundTrip(relay, other)
  })

  it('should close a listener whose ack is too large to pass on, and keep the pipe', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [listener, other] = [await connectClient(relay), await connectClient(relay)]
    send(listener, { type: 'listen' })
    await relay.extension.next()
    const closed = closeOf(listener)

    // Act
    send(listener, { type: 'ack', id: 'x'.repeat(HOST_MESSAGE_MAX_BYTES) })
    await closed

    // Assert
    await roundTrip(relay, other)
  })
})

describe('[host] Relay - events', { skip: NO_HOST_ON_WINDOWS }, () => {
  it('should send events and status only to the listener, and drop them while nobody listens', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [bystander, listener] = [await connectClient(relay), await connectClient(relay)]
    const [dropped, delivered] = [eventAt('1700000001.000100'), eventAt('1700000002.000100')]
    fromExtension(relay, dropped)
    await roundTrip(relay, bystander)

    // Act
    send(listener, { type: 'listen' })
    const told = await relay.extension.next()
    fromExtension(relay, delivered)
    fromExtension(relay, STATUS)

    // Assert
    assert.deepEqual(told, { type: 'listener' })
    assert.deepEqual([await listener.inbox.next(), await listener.inbox.next()], [delivered, STATUS])
    await roundTrip(relay, bystander)
  })

  it('should replace the listener with the newest client to listen, telling the extension each time', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [older, newer] = [await connectClient(relay), await connectClient(relay)]
    const event = eventAt('1700000001.000100')

    // Act
    send(older, { type: 'listen' })
    const toldFirst = await relay.extension.next()
    send(newer, { type: 'listen' })
    const toldSecond = await relay.extension.next()
    fromExtension(relay, event)

    // Assert
    assert.deepEqual([toldFirst, toldSecond], [{ type: 'listener' }, { type: 'listener' }])
    assert.deepEqual(await newer.inbox.next(), event)
    await roundTrip(relay, older)
  })

  it('should pass acks on from the listener only', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [listener, bystander] = [await connectClient(relay), await connectClient(relay)]
    const [ignored, acknowledged] = [eventAt('1700000001.000100'), eventAt('1700000002.000100')]
    send(listener, { type: 'listen' })
    await relay.extension.next()

    // Act
    send(bystander, { type: 'ack', id: ignored.id })
    send(bystander, { type: 'request', id: 5, method: 'slackCall', params: {}, deadline: DEADLINE })
    const afterBystander = await relay.extension.next()
    send(listener, { type: 'ack', id: acknowledged.id })
    const afterListener = await relay.extension.next()

    // Assert
    assert.deepEqual(afterBystander, { type: 'request', id: 1, method: 'slackCall', params: {}, deadline: DEADLINE })
    assert.deepEqual(afterListener, { type: 'ack', id: acknowledged.id })
  })

  it('should hand what the extension replays on attach to the listener that just attached', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const leaving = await connectClient(relay)
    const event = eventAt('1700000001.000100')
    send(leaving, { type: 'listen' })
    await relay.extension.next()
    leaving.socket.destroy()
    await once(leaving.socket, 'close')
    const next = await connectClient(relay)

    // Act
    send(next, { type: 'listen' })
    const told = await relay.extension.next()
    fromExtension(relay, STATUS)
    fromExtension(relay, event)

    // Assert
    assert.deepEqual(told, { type: 'listener' })
    assert.deepEqual([await next.inbox.next(), await next.inbox.next()], [STATUS, event])
  })
})

describe('[host] Relay - callers that gave up', { skip: NO_HOST_ON_WINDOWS }, () => {
  it("should pass a client's cancel on under the extension's id, and drop the reply that still comes", async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [other, client] = [await connectClient(relay), await connectClient(relay)]
    send(other, { type: 'request', id: 4, method: 'slackCall', params: {}, deadline: DEADLINE })
    await relay.extension.next()
    send(client, { type: 'request', id: 4, method: 'slackCall', params: {}, deadline: DEADLINE })
    await relay.extension.next()

    // Act
    send(client, { type: 'cancel', id: 4 })
    const cancel = await relay.extension.next()
    fromExtension(relay, { type: 'reply', id: 2, error: 'The caller gave up on the request before it was sent' })
    fromExtension(relay, { type: 'reply', id: 1, result: { ok: true } })

    // Assert
    assert.deepEqual(cancel, { type: 'cancel', id: 2 })
    assert.deepEqual(await other.inbox.next(), { type: 'reply', id: 4, result: { ok: true } })
    await roundTrip(relay, client)
  })

  it("should cancel every pending request of a client whose connection closed, and no other client's", async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [leaving, staying] = [await connectClient(relay), await connectClient(relay)]
    send(leaving, { type: 'request', id: 1, method: 'slackCall', params: {}, deadline: DEADLINE })
    await relay.extension.next()
    send(staying, { type: 'request', id: 1, method: 'slackCall', params: {}, deadline: DEADLINE })
    await relay.extension.next()
    send(leaving, { type: 'request', id: 2, method: 'slackDownload', params: {}, deadline: DEADLINE })
    await relay.extension.next()

    // Act
    leaving.socket.destroy()
    const cancels = [await relay.extension.next(), await relay.extension.next()]

    // Assert
    assert.deepEqual(cancels, [
      { type: 'cancel', id: 1 },
      { type: 'cancel', id: 3 },
    ])

    fromExtension(relay, { type: 'reply', id: 2, result: { ok: true } })
    assert.deepEqual(await staying.inbox.next(), { type: 'reply', id: 1, result: { ok: true } })
  })

  it('should pass on no cancel for a request that was answered, or that another client sent', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [first, second] = [await connectClient(relay), await connectClient(relay)]
    send(first, { type: 'request', id: 1, method: 'slackCall', params: {}, deadline: DEADLINE })
    await relay.extension.next()
    fromExtension(relay, { type: 'reply', id: 1, result: { ok: true } })
    await first.inbox.next()

    // Act
    send(first, { type: 'cancel', id: 1 })
    send(second, { type: 'cancel', id: 1 })

    // Assert
    await roundTrip(relay, second)
  })
})

// A download part of FILE_CHUNK_BYTES bytes, each byte fill: one such line is longer than a socket holds, so the
// relay's write of it leaves the socket of a client that does not read full.
const partOf = (id: number, index: number, fill: number): Readonly<Record<string, unknown>> => ({
  type: 'reply-part',
  id,
  index,
  data: Buffer.alloc(FILE_CHUNK_BYTES, fill).toString('base64'),
})

describe('[host] Relay - download parts', { skip: NO_HOST_ON_WINDOWS }, () => {
  it("should pass each part on under the client's id, keep the request through its parts and forget it with the reply", async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const client = await connectClient(relay)
    const relayId = await requestFrom(relay, client, 4)

    // Act - each part goes once the one before arrived, as the client's ack lets the extension send it
    fromExtension(relay, partOf(relayId, 0, 1))
    const first = await client.inbox.next()
    fromExtension(relay, partOf(relayId, 1, 2))
    const second = await client.inbox.next()
    fromExtension(relay, { type: 'reply', id: relayId, result: { ok: true, byteLength: 2 * FILE_CHUNK_BYTES } })
    const reply = await client.inbox.next()
    fromExtension(relay, partOf(relayId, 2, 3))

    // Assert
    assert.deepEqual(
      [first, second, reply],
      [
        partOf(4, 0, 1),
        partOf(4, 1, 2),
        { type: 'reply', id: 4, result: { ok: true, byteLength: 2 * FILE_CHUNK_BYTES } },
      ]
    )

    await roundTrip(relay, client)
  })

  it("should pass an ack on under the extension's id of the client's own request, never another client's", async (context) => {
    // Arrange - two clients that both number their download 1
    const relay = await startRelay(context)
    const [first, second] = [await connectClient(relay), await connectClient(relay)]
    const firstId = await requestFrom(relay, first, 1)
    const secondId = await requestFrom(relay, second, 1)

    // Act
    send(second, { type: 'part-ack', id: 1, index: 0 })
    const secondAck = await relay.extension.next()
    send(first, { type: 'part-ack', id: 1, index: 0 })
    const firstAck = await relay.extension.next()

    // Assert
    assert.deepEqual(
      [firstAck, secondAck],
      [
        { type: 'part-ack', id: firstId, index: 0 },
        { type: 'part-ack', id: secondId, index: 0 },
      ]
    )
  })

  it('should drop a part or an ack of a request it does not hold or that was answered', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const client = await connectClient(relay)
    const relayId = await requestFrom(relay, client, 1)
    fromExtension(relay, { type: 'reply', id: relayId, error: 'Slack refused the file (HTTP 404)' })
    assert.deepEqual(await client.inbox.next(), { type: 'reply', id: 1, error: 'Slack refused the file (HTTP 404)' })

    // Act
    fromExtension(relay, partOf(relayId, 0, 1))
    fromExtension(relay, partOf(relayId + 7, 0, 1))
    send(client, { type: 'part-ack', id: 1, index: 0 })
    send(client, { type: 'part-ack', id: 9, index: 0 })

    // Assert - the round trip's request is the next frame the extension gets, and its reply the next line the client gets
    await roundTrip(relay, client)
  })
})

describe('[host] Relay - a client that reads slowly', { skip: NO_HOST_ON_WINDOWS }, () => {
  it("should queue a full socket's lines and flush them in order, writing again after each time it fills", async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [slow, other] = [await connectClient(relay), await connectClient(relay)]
    const ids = [
      await requestFrom(relay, slow, 1),
      await requestFrom(relay, slow, 2),
      await requestFrom(relay, slow, 3),
    ]
    stopReading(slow)

    // Act - the first part fills the socket, the second waits and fills it again once flushed, the reply waits behind
    fromExtension(relay, partOf(ids[0] ?? 0, 0, 1))
    fromExtension(relay, partOf(ids[1] ?? 0, 0, 2))
    fromExtension(relay, { type: 'reply', id: ids[2], result: { ok: true, byteLength: 0 } })
    await roundTrip(relay, other)
    slow.socket.resume()

    // Assert
    assert.deepEqual(
      [await slow.inbox.next(), await slow.inbox.next(), await slow.inbox.next()],
      [partOf(1, 0, 1), partOf(2, 0, 2), { type: 'reply', id: 3, result: { ok: true, byteLength: 0 } }]
    )

    await roundTrip(relay, slow)
  })

  it("should pass on the extension's frames and a slow client's cancel while that client's socket is full", async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [slow, other] = [await connectClient(relay), await connectClient(relay)]
    const relayId = await requestFrom(relay, slow, 1)
    stopReading(slow)
    fromExtension(relay, partOf(relayId, 0, 1))

    // Act
    await roundTrip(relay, other)
    send(slow, { type: 'cancel', id: 1 })
    const cancel = await relay.extension.next()

    // Assert
    assert.deepEqual(cancel, { type: 'cancel', id: relayId })
    await roundTrip(relay, other)
  })

  it('should drop the queued parts of a request its client cancels, and deliver the rest in order', async (context) => {
    // Arrange - the first request's part fills the socket, so the second request's part waits in the queue
    const relay = await startRelay(context)
    const [slow, other] = [await connectClient(relay), await connectClient(relay)]
    const [kept, cancelled] = [await requestFrom(relay, slow, 1), await requestFrom(relay, slow, 2)]
    stopReading(slow)
    fromExtension(relay, partOf(kept, 0, 1))
    fromExtension(relay, partOf(cancelled, 0, 2))
    await roundTrip(relay, other)

    // Act
    send(slow, { type: 'cancel', id: 2 })
    await relay.extension.next()
    fromExtension(relay, { type: 'reply', id: kept, result: { ok: true, byteLength: FILE_CHUNK_BYTES } })
    await roundTrip(relay, other)
    slow.socket.resume()

    // Assert
    assert.deepEqual(
      [await slow.inbox.next(), await slow.inbox.next()],
      [partOf(1, 0, 1), { type: 'reply', id: 1, result: { ok: true, byteLength: FILE_CHUNK_BYTES } }]
    )

    await roundTrip(relay, slow)
  })

  it("should drop a request's queued parts when its error comes, and still deliver the error", async (context) => {
    // Arrange - the first part fills the socket, so the second waits in the queue
    const relay = await startRelay(context)
    const [slow, other] = [await connectClient(relay), await connectClient(relay)]
    const relayId = await requestFrom(relay, slow, 1)
    stopReading(slow)
    fromExtension(relay, partOf(relayId, 0, 1))
    fromExtension(relay, partOf(relayId, 1, 2))

    // Act
    fromExtension(relay, { type: 'reply', id: relayId, error: 'The caller gave up after 524288 bytes' })
    await roundTrip(relay, other)
    slow.socket.resume()

    // Assert
    assert.deepEqual(
      [await slow.inbox.next(), await slow.inbox.next()],
      [partOf(1, 0, 1), { type: 'reply', id: 1, error: 'The caller gave up after 524288 bytes' }]
    )

    await roundTrip(relay, slow)
  })

  it("should cancel a closed slow client's requests and drop its queued lines, serving the other clients", async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [slow, other] = [await connectClient(relay), await connectClient(relay)]
    const [first, second] = [await requestFrom(relay, slow, 1), await requestFrom(relay, slow, 2)]
    stopReading(slow)
    fromExtension(relay, partOf(first, 0, 1))
    fromExtension(relay, partOf(second, 0, 2))
    await roundTrip(relay, other)

    // Act
    slow.socket.destroy()
    const cancels = [await relay.extension.next(), await relay.extension.next()]
    fromExtension(relay, partOf(first, 1, 3))

    // Assert
    assert.deepEqual(cancels, [
      { type: 'cancel', id: first },
      { type: 'cancel', id: second },
    ])

    await roundTrip(relay, other)
  })

  it('should end a slow client that says it cannot use the host after what its socket holds, discarding its queue', async (context) => {
    // Arrange - a listening slow client whose socket holds one part, with another part and an event in its queue
    const relay = await startRelay(context)
    const [slow, other] = [await connectClient(relay), await connectClient(relay)]
    const [first, second] = [await requestFrom(relay, slow, 1), await requestFrom(relay, slow, 2)]
    send(slow, { type: 'listen' })
    await relay.extension.next()
    stopReading(slow)
    fromExtension(relay, partOf(first, 0, 1))
    fromExtension(relay, partOf(second, 0, 2))
    fromExtension(relay, eventAt('1700000001.000100'))
    await roundTrip(relay, other)
    const closed = closeOf(slow)

    // Act
    send(slow, hostDiagnostic('revision-mismatch', 'host-client', {}, 'restart-browser-and-app'))
    const cancels = [await relay.extension.next(), await relay.extension.next()]
    fromExtension(relay, partOf(first, 1, 3))
    fromExtension(relay, eventAt('1700000002.000100'))
    await roundTrip(relay, other)
    slow.socket.resume()
    await closed

    // Assert - the socket gave what it held, then its end, and nothing queued or later
    assert.deepEqual(cancels, [
      { type: 'cancel', id: first },
      { type: 'cancel', id: second },
    ])

    assert.deepEqual(await slow.inbox.next(), partOf(1, 0, 1))
    assert.equal(slow.inbox.size(), 0)
    await roundTrip(relay, other)
  })

  it("should close every client when the browser's pipe ends in the middle of a download", async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const client = await connectClient(relay)
    const relayId = await requestFrom(relay, client, 1)
    fromExtension(relay, partOf(relayId, 0, 1))
    assert.deepEqual(await client.inbox.next(), partOf(1, 0, 1))
    const closed = closeOf(client)

    // Act
    relay.input.end()

    // Assert
    await closed
    assert.equal(client.inbox.size(), 0)
  })
})

// Resolves once the relay's end of a connection has been sent a whole line, which the relay has then handled.
const lineReceived = (socket: Socket): Promise<void> =>
  new Promise((resolve) => {
    const onData = (chunk: Buffer | string): void => {
      if (String(chunk).includes('\n')) {
        socket.off('data', onData)
        resolve()
      }
    }

    socket.on('data', onData)
  })

describe('[host] Relay - a refusal while the client reads slowly', { skip: NO_HOST_ON_WINDOWS }, () => {
  it('should send a refused client what its socket holds, then the diagnostic across two drains, then end', async (context) => {
    // Arrange - a host hello longer than a socket holds fills the socket; the extension leg's state waits behind it
    const socketPath = await temporaryAddress(context)
    const hostVersion = 'h'.repeat(FILE_CHUNK_BYTES)
    const { server, input, frames } = await startTestRelay(context, socketPath, hostVersion)
    const relay: IRelay = { server, socketPath, input, extension: frames }
    await relay.extension.next()
    fromExtension(relay, EXTENSION_HELLO)
    const ends = serverEnds(relay)
    const refused: IClient = { socket: createConnection(socketPath), inbox: createQueue<unknown>() }
    refused.socket.pause()
    refused.socket.setEncoding('utf8')
    refused.socket.on('data', createLineReader(refused.inbox.put))
    const closed = closeOf(refused)
    const relayEnd = await ends.next()
    const handled = lineReceived(relayEnd)
    const componentVersion = 'v'.repeat(FILE_CHUNK_BYTES)
    const host = {
      type: 'hello',
      role: 'host',
      protocolRevision: PROTOCOL_REVISION,
      componentVersion: hostVersion,
    }

    // Act - a hello of revision 2 whose diagnostic, naming its long version, fills the socket again
    send(refused, { type: 'hello', role: 'client', protocolRevision: 2, componentVersion })
    await handled
    fromExtension(relay, eventAt('1700000001.000100'))
    refused.socket.resume()
    await closed

    // Assert - the hello it held, the diagnostic, and nothing queued or later
    assert.deepEqual(
      [await refused.inbox.next(), await refused.inbox.next()],
      [
        host,
        {
          ...hostDiagnostic(
            'revision-mismatch',
            'host-client',
            { role: 'client', protocolRevision: 2, componentVersion },
            'restart-browser-and-app'
          ),
          local: { role: 'host', protocolRevision: PROTOCOL_REVISION, componentVersion: hostVersion },
        },
      ]
    )

    assert.equal(refused.inbox.size(), 0)
    const other: IClient = { socket: createConnection(socketPath), inbox: createQueue<unknown>() }
    other.socket.setEncoding('utf8')
    other.socket.on('data', createLineReader(other.inbox.put))
    assert.deepEqual(await other.inbox.next(), host)
    send(other, CLIENT_HELLO)
    assert.deepEqual(await other.inbox.next(), { type: 'extension-leg', state: 'ready' })
    await roundTrip(relay, other)
    other.socket.destroy()
  })
})

// The host's diagnostic for a leg, as the relay sends it.
const hostDiagnostic = (
  reason: string,
  leg: string,
  peer: Readonly<Record<string, unknown>>,
  recovery: string
): Readonly<Record<string, unknown>> => ({
  type: 'bridge-incompatible',
  reason,
  leg,
  local: { role: 'host', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION },
  peer,
  recovery,
})

describe('[host] Relay - client handshake', { skip: NO_HOST_ON_WINDOWS }, () => {
  it("should greet a client at once with its hello and the extension leg's state, before the extension said hello", async (context) => {
    // Arrange
    const relay = await openRelay(context)
    const client = await openClient(relay)

    // Act
    const awaiting = await client.inbox.next()
    send(client, CLIENT_HELLO)
    fromExtension(relay, EXTENSION_HELLO)
    const ready = await client.inbox.next()

    // Assert
    assert.deepEqual(
      [awaiting, ready],
      [
        { type: 'extension-leg', state: 'awaiting-hello' },
        { type: 'extension-leg', state: 'ready' },
      ]
    )

    await roundTrip(relay, client)
  })

  for (const revision of [1, 2, PROTOCOL_REVISION + 1]) {
    it(`should refuse a client of revision ${revision} with its diagnostic and end its connection`, async (context) => {
      // Arrange
      const relay = await startRelay(context)
      const client = await openClient(relay)
      await client.inbox.next()
      const closed = closeOf(client)

      // Act
      send(client, { type: 'hello', role: 'client', protocolRevision: revision, componentVersion: '1.2.4' })
      const refusal = await client.inbox.next()
      await closed

      // Assert
      assert.deepEqual(
        refusal,
        hostDiagnostic(
          'revision-mismatch',
          'host-client',
          { role: 'client', protocolRevision: revision, componentVersion: '1.2.4' },
          'restart-browser-and-app'
        )
      )

      await roundTrip(relay, await connectClient(relay))
    })
  }

  it('should refuse a hello with no revision or one that does not read, naming only what read', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [missing, malformed] = [await openClient(relay), await openClient(relay)]
    await Promise.all([missing.inbox.next(), malformed.inbox.next()])

    // Act
    send(missing, { type: 'hello', role: 'client', componentVersion: '1.2.4' })
    send(malformed, { type: 'hello', role: 'client', protocolRevision: PROTOCOL_REVISION, componentVersion: 7 })
    const refusals = [await missing.inbox.next(), await malformed.inbox.next()]

    // Assert
    assert.deepEqual(refusals, [
      hostDiagnostic(
        'malformed-hello',
        'host-client',
        { role: 'client', componentVersion: '1.2.4' },
        'versions-unchecked'
      ),
      hostDiagnostic(
        'malformed-hello',
        'host-client',
        { role: 'client', protocolRevision: PROTOCOL_REVISION },
        'versions-unchecked'
      ),
    ])
  })

  it('should refuse a client that sends a request before its hello, and pass nothing on', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const client = await openClient(relay)
    await client.inbox.next()

    // Act
    send(client, { type: 'request', id: 1, method: 'slackCall', params: {}, deadline: DEADLINE })
    const refusal = await client.inbox.next()
    await drained()

    // Assert
    assert.deepEqual(refusal, hostDiagnostic('unexpected-frame', 'host-client', {}, 'versions-unchecked'))
    assert.equal(relay.extension.size(), 0)
  })

  it('should close a client that says hello twice, and keep serving the others', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [repeating, other] = [await connectClient(relay), await connectClient(relay)]
    const closed = closeOf(repeating)

    // Act
    send(repeating, CLIENT_HELLO)
    await closed

    // Assert
    await roundTrip(relay, other)
  })

  it('should close a client that sends a request while the extension leg awaits its hello', async (context) => {
    // Arrange
    const relay = await openRelay(context)
    const client = await openClient(relay)
    await client.inbox.next()
    send(client, CLIENT_HELLO)
    const closed = closeOf(client)

    // Act
    send(client, { type: 'request', id: 1, method: 'slackCall', params: {}, deadline: DEADLINE })
    await closed
    await drained()

    // Assert
    assert.equal(relay.extension.size(), 0)
  })
})

describe('[host] Relay - extension handshake', { skip: NO_HOST_ON_WINDOWS }, () => {
  for (const [revision, recovery] of [
    [1, 'update-extension'],
    [2, 'update-extension'],
    [PROTOCOL_REVISION + 1, 'update-app'],
  ] as const) {
    it(`should answer an extension of revision ${revision} with its diagnostic, which says ${recovery}`, async (context) => {
      // Arrange
      const relay = await openRelay(context)

      // Act
      fromExtension(relay, { ...EXTENSION_HELLO, protocolRevision: revision })
      const diagnostic = await relay.extension.next()

      // Assert
      assert.deepEqual(
        diagnostic,
        hostDiagnostic(
          'revision-mismatch',
          'extension-host',
          { role: 'extension', protocolRevision: revision, componentVersion: '1.2.3' },
          recovery
        )
      )
    })
  }

  it('should answer an extension whose first frame is no hello with its diagnostic', async (context) => {
    // Arrange
    const relay = await openRelay(context)

    // Act
    fromExtension(relay, STATUS)
    const diagnostic = await relay.extension.next()

    // Assert
    assert.deepEqual(diagnostic, hostDiagnostic('unexpected-frame', 'extension-host', {}, 'versions-unchecked'))
  })

  it('should make the leg incompatible on a second hello from the extension', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const client = await connectClient(relay)

    // Act
    fromExtension(relay, EXTENSION_HELLO)
    const [toExtension, toClient] = [await relay.extension.next(), await client.inbox.next()]

    // Assert
    const diagnostic = hostDiagnostic(
      'unexpected-frame',
      'extension-host',
      { role: 'extension', protocolRevision: PROTOCOL_REVISION, componentVersion: '1.2.3' },
      'versions-unchecked'
    )

    assert.deepEqual([toExtension, toClient], [diagnostic, diagnostic])
  })

  it("should hand a client that connects after the extension's mismatch the diagnostic at once, and pass none of its traffic on", async (context) => {
    // Arrange
    const relay = await openRelay(context)
    fromExtension(relay, { ...EXTENSION_HELLO, protocolRevision: PROTOCOL_REVISION + 1 })
    const diagnostic = await relay.extension.next()
    const client = await openClient(relay)

    // Act
    const retained = await client.inbox.next()
    send(client, CLIENT_HELLO)
    const closed = closeOf(client)
    send(client, { type: 'listen' })
    await closed
    await drained()

    // Assert
    assert.deepEqual(retained, diagnostic)
    assert.equal(relay.extension.size(), 0)
  })

  it('should tell its clients when the extension finds the host incompatible, and drop their requests and listener', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const client = await connectClient(relay)
    send(client, { type: 'listen' })
    await relay.extension.next()
    send(client, { type: 'request', id: 1, method: 'slackCall', params: {}, deadline: DEADLINE })
    await relay.extension.next()

    const fromTheExtension = {
      type: 'bridge-incompatible',
      reason: 'malformed-hello',
      leg: 'extension-host',
      local: { role: 'extension', protocolRevision: PROTOCOL_REVISION, componentVersion: '1.2.3' },
      peer: { role: 'host' },
      recovery: 'versions-unchecked',
    }

    // Act
    fromExtension(relay, fromTheExtension)
    const told = await client.inbox.next()
    fromExtension(relay, { type: 'reply', id: 1, result: { ok: true } })
    fromExtension(relay, eventAt('1700000001.000100'))
    const closed = closeOf(client)
    send(client, { type: 'ack', id: eventAt('1700000001.000100').id })
    await closed
    await drained()

    // Assert
    assert.deepEqual(told, fromTheExtension)
    assert.equal(client.inbox.size(), 0)
    assert.equal(relay.extension.size(), 0)
  })
})

describe('[host] Relay - takeover handshake', { skip: NO_HOST_ON_WINDOWS }, () => {
  it("should let a host take the socket over while the holder's extension has not said hello", async (context) => {
    // Arrange
    const socketPath = await temporaryAddress(context)
    const older = await openRelayAt(context, socketPath)

    // Act
    const newer = await startRelayAt(context, socketPath)

    // Assert
    assert.equal(older.server.listening, false)
    await roundTrip(newer, await connectClient(newer))
  })

  it('should refuse a takeover peer of another revision with its diagnostic, and keep the socket', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const peer = await openClient(relay)
    await peer.inbox.next()
    const closed = closeOf(peer)

    // Act
    send(peer, { type: 'hello', role: 'takeover', protocolRevision: PROTOCOL_REVISION + 1, componentVersion: '9.9.9' })
    send(peer, { type: 'takeover' })
    const refusal = await peer.inbox.next()
    await closed

    // Assert
    assert.deepEqual(
      refusal,
      hostDiagnostic(
        'revision-mismatch',
        'host-client',
        { role: 'takeover', protocolRevision: PROTOCOL_REVISION + 1, componentVersion: '9.9.9' },
        'restart-browser-and-app'
      )
    )

    assert.equal(relay.server.listening, true)
    await roundTrip(relay, await connectClient(relay))
  })

  it('should cut the host that asked last when it lets go, after every other connection', async (context) => {
    // Arrange - a client from before the asking host and one from after it, and the order the relay destroys them in
    const relay = await startRelay(context)
    const ends = serverEnds(relay)
    const before = await connectClient(relay)
    const asking = await openClient(relay)
    await asking.inbox.next()
    const after = await connectClient(relay)
    const destroyed: string[] = []

    for (const name of ['before', 'asking', 'after']) {
      const end = await ends.next()
      const destroy = end.destroy.bind(end)

      end.destroy = (error?: Error) => {
        if (!destroyed.includes(name)) {
          destroyed.push(name)
        }

        return destroy(error)
      }
    }

    const closed = Promise.all([before, asking, after].map(closeOf))

    // Act
    send(asking, { type: 'hello', role: 'takeover', protocolRevision: PROTOCOL_REVISION, componentVersion: '9.9.9' })
    send(asking, { type: 'takeover' })
    await closed

    // Assert - the cut is the asking host's signal to bind, and by then the relay holds no other end of the address
    assert.deepEqual(destroyed, ['before', 'after', 'asking'])
    assert.equal(relay.server.listening, false)
  })
})
