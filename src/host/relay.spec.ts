import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, stat, symlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it, type TestContext } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import {
  blockedHolder,
  ELECTRON_RUNTIME,
  NODE_RUNTIME,
  PENDING_INSTANCES,
  startPeer,
  startRelayPeer,
} from '../probe/testing.js'
import type { BridgeEvent } from '../protocol/events.js'
import { createLineReader, encodeFrame, encodeLine, HOST_MESSAGE_MAX_BYTES } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { FILE_CHUNK_BYTES, slackEventKey } from '../protocol/slack.js'
import { startNativeHostRelay, type TakeoverStep } from './relay.js'
import {
  BUSY_WAIT_MS,
  createQueue,
  drained,
  EXTENSION_HELLO,
  HOST_VERSION,
  type IQueue,
  listenOn,
  startTestRelay,
  TAKEOVER_DEADLINE_MS,
  temporaryDirectory,
  testPipeName,
} from './testing.js'

const ACCOUNT = { teamId: 'T0EXAMPLE1', userId: 'U0EXAMPLE1' }

const HOST_HELLO = {
  type: 'hello',
  role: 'host',
  protocolRevision: PROTOCOL_REVISION,
  componentVersion: HOST_VERSION,
}

const CLIENT_HELLO = { type: 'hello', role: 'client', protocolRevision: PROTOCOL_REVISION, componentVersion: '1.2.4' }
// A caller's deadline that has not passed (2100-01-01).
const DEADLINE = 4_102_444_800_000

const STATUS = {
  type: 'status',
  identities: [],
  captures: [],
  queue: { state: 'committing', droppedEvents: 0 },
}

interface IRelay {
  readonly server: Server
  readonly socketPath: string
  // The extension's end of the native messaging pipe: frames written here reach the relay, and what the relay sends
  // the extension arrives in the inbox.
  readonly input: PassThrough
  readonly extension: IQueue<unknown>
}

interface IClient {
  readonly socket: Socket
  readonly inbox: IQueue<unknown>
}

const eventAt = (ts: string): BridgeEvent => {
  const frame = { type: 'message', channel: 'C0EXAMPLE1', ts, text: 'hello' } as const

  return { type: 'event', id: slackEventKey(ACCOUNT, frame), account: ACCOUNT, frame }
}

const tempDir = (context: TestContext): Promise<string> => temporaryDirectory(context, 'misha-relay-')

// Whether an error's message starts with prefix: a Windows pipe name holds backslashes a RegExp would read as escapes.
const startingWith =
  (prefix: string) =>
  (error: unknown): boolean =>
    error instanceof Error && error.message.startsWith(prefix)

// Where a relay of the test's own listens: a socket in a bridge folder of the test's own on macOS, a pipe name of its
// own on Windows.
const bridgeAddress = async (context: TestContext): Promise<string> =>
  process.platform === 'win32' ? testPipeName() : join(await tempDir(context), 'bridge', 'bridge.sock')

// The folder a holder of the test's own listens in on macOS, which the relay would otherwise make; a Windows pipe is in
// no folder.
const holderFolder = async (socketPath: string): Promise<void> => {
  if (process.platform !== 'win32') {
    await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 })
  }
}

const isWindows = process.platform === 'win32'
// What only macOS has, for the cases that check it.
const MAC_FOLDER =
  isWindows && "the bridge folder's owner, mode and ACL checks are macOS's: a Windows pipe is in no folder"
const MAC_SOCKET_FILE =
  isWindows && 'a Unix socket is a file a crashed host leaves behind; a Windows pipe goes with its last handle'
const MAC_HALF_CLOSE = isWindows && 'a Windows pipe has no half-close'
const MAC_LOCK =
  isWindows && "the bridge lock is macOS's O_EXLOCK; on Windows the bind decides (Relay - pipe takeover on Windows)"

// Leaves a socket at socketPath that nothing listens on: the process that listened there was killed.
const leaveStaleSocket = async (socketPath: string): Promise<void> => {
  await mkdir(dirname(socketPath), { mode: 0o700 })

  spawnSync(process.execPath, [
    '-e',
    "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
    socketPath,
  ])
}

const send = ({ socket }: IClient, message: unknown): void => {
  socket.write(encodeLine(message))
}

const fromExtension = ({ input }: IRelay, frame: unknown): void => {
  input.write(encodeFrame(frame))
}

// A relay whose extension has not said hello yet, with the host's hello it sent the extension taken.
const openRelayAt = async (context: TestContext, socketPath: string): Promise<IRelay> => {
  const { server, input, frames: extension } = await startTestRelay(context, socketPath)
  assert.deepEqual(await extension.next(), HOST_HELLO)

  return { server, socketPath, input, extension }
}

const openRelay = async (context: TestContext): Promise<IRelay> => openRelayAt(context, await bridgeAddress(context))

// A relay whose extension said hello, so its extension leg is ready.
const startRelayAt = async (context: TestContext, socketPath: string): Promise<IRelay> => {
  const relay = await openRelayAt(context, socketPath)
  fromExtension(relay, EXTENSION_HELLO)

  return relay
}

const startRelay = async (context: TestContext): Promise<IRelay> => startRelayAt(context, await bridgeAddress(context))

const takeOverWith = (socketPath: string, input: PassThrough, takeoverDeadlineMs: number | null): Promise<Server> =>
  startNativeHostRelay({
    input,
    output: new PassThrough(),
    socketPath,
    componentVersion: HOST_VERSION,
    takeoverDeadlineMs,
  })

const startRelayIn = (socketPath: string): Promise<Server> =>
  takeOverWith(socketPath, new PassThrough(), TAKEOVER_DEADLINE_MS)

// A connection that has not said hello, with the relay's hello taken.
const openClient = async ({ socketPath }: IRelay): Promise<IClient> => {
  const socket = createConnection(socketPath)
  const inbox = createQueue<unknown>()
  socket.setEncoding('utf8')
  socket.on('data', createLineReader(inbox.put))
  assert.deepEqual(await inbox.next(), HOST_HELLO)

  return { socket, inbox }
}

// A client whose hello agreed, once the relay reports a ready extension leg: the leg may still have been awaiting the
// extension's hello, already on its way, when the client connected.
const connectClient = async (relay: IRelay): Promise<IClient> => {
  const client = await openClient(relay)
  send(client, CLIENT_HELLO)

  const leg = await client.inbox.next()
  if (isDeepStrictEqual(leg, { type: 'extension-leg', state: 'awaiting-hello' })) {
    assert.deepEqual(await client.inbox.next(), { type: 'extension-leg', state: 'ready' })
  } else {
    assert.deepEqual(leg, { type: 'extension-leg', state: 'ready' })
  }

  return client
}

// Resolves once the relay closed the client's connection; a write cut off by it is no failure of the test.
const closeOf = ({ socket }: IClient): Promise<unknown> => {
  socket.on('error', () => undefined)

  return new Promise((resolve) => socket.once('close', resolve))
}

// A request that went through and its reply came back proves the relay handled everything the client sent before it,
// and that nothing else reached the client in between.
const roundTrip = async (relay: IRelay, client: IClient): Promise<void> => {
  send(client, { type: 'request', id: 99, method: 'slackCall', params: {}, deadline: DEADLINE })
  const request = await relay.extension.next()
  assert.ok(typeof request === 'object' && request !== null && 'id' in request && typeof request.id === 'number')
  fromExtension(relay, { type: 'reply', id: request.id, result: { ok: true } })
  assert.deepEqual(await client.inbox.next(), { type: 'reply', id: 99, result: { ok: true } })
}

describe('[host] Relay - bridge folder', { skip: MAC_FOLDER }, () => {
  it('should make an existing bridge folder others may open owner-only before it binds', async (context) => {
    // Arrange
    const bridgeDir = join(await tempDir(context), 'bridge')
    await mkdir(bridgeDir)
    await chmod(bridgeDir, 0o777)

    // Act
    await startRelayAt(context, join(bridgeDir, 'bridge.sock'))

    // Assert
    assert.equal((await stat(bridgeDir)).mode.toString(8).slice(-3), '700')
  })

  it('should refuse a bridge folder that is a symlink', async (context) => {
    // Arrange
    const dir = await tempDir(context)
    await mkdir(join(dir, 'elsewhere'), { mode: 0o700 })
    await symlink(join(dir, 'elsewhere'), join(dir, 'bridge'))

    // Act + Assert
    await assert.rejects(
      startRelayIn(join(dir, 'bridge', 'bridge.sock')),
      /must be a folder of this user, not a symlink/u
    )
  })

  it('should refuse a bridge folder whose parent others may write to', async (context) => {
    // Arrange
    const dir = await tempDir(context)
    await chmod(dir, 0o777)

    // Act + Assert
    await assert.rejects(startRelayIn(join(dir, 'bridge', 'bridge.sock')), /that nobody else may write to/u)
  })

  it('should refuse a bridge folder, or its parent, whose ACL allows others in, though its mode is owner-only', async (context) => {
    // Arrange
    const [grantedParent, grantedFolder] = [await tempDir(context), await tempDir(context)]
    execFileSync('/bin/chmod', ['+a', 'group:everyone allow add_subdirectory,delete_child', grantedParent])
    await mkdir(join(grantedFolder, 'bridge'), { mode: 0o700 })
    execFileSync('/bin/chmod', ['+a', 'group:everyone allow list,search,add_file', join(grantedFolder, 'bridge')])

    // Act + Assert
    await assert.rejects(startRelayIn(join(grantedParent, 'bridge', 'bridge.sock')), {
      message: `${grantedParent} has an ACL entry that allows access (ls -le lists it, and chmod -N removes it)`,
    })

    await assert.rejects(startRelayIn(join(grantedFolder, 'bridge', 'bridge.sock')), {
      message: `${join(grantedFolder, 'bridge')} has an ACL entry that allows access (ls -le lists it, and chmod -N removes it)`,
    })
  })

  it('should take a parent whose ACL only denies', async (context) => {
    // Arrange - a home folder denies delete; this denies what the test's cleanup does not need
    const dir = await tempDir(context)
    execFileSync('/bin/chmod', ['+a', 'group:everyone deny add_file', dir])

    // Act
    const relay = await startRelayAt(context, join(dir, 'bridge', 'bridge.sock'))

    // Assert
    await roundTrip(relay, await connectClient(relay))
  })
})

describe('[host] Relay - socket takeover', () => {
  it('should take the socket over from a live relay, whose closing later leaves the new socket in place', async (context) => {
    // Arrange
    const socketPath = await bridgeAddress(context)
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

  it(
    'should remove a socket nothing listens on, left by a host that crashed',
    { skip: MAC_SOCKET_FILE },
    async (context) => {
      // Arrange
      const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
      await leaveStaleSocket(socketPath)

      const isStaleSocket = (await lstat(socketPath)).isSocket()

      // Act
      const relay = await startRelayAt(context, socketPath)

      // Assert
      assert.equal(isStaleSocket, true)
      await roundTrip(relay, await connectClient(relay))
    }
  )

  it(
    'should let two hosts that find one stale socket take the path in turn, so neither removes the live one',
    { skip: MAC_SOCKET_FILE },
    async (context) => {
      // Arrange
      const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
      await leaveStaleSocket(socketPath)

      // Act
      const relays = await Promise.all([startRelayAt(context, socketPath), startRelayAt(context, socketPath)])
      const taken = relays.filter(({ server }) => !server.listening)

      for (const { input } of taken) {
        input.end()
        await once(input, 'end')
      }

      // Assert
      assert.equal(taken.length, 1)
      const live = relays.find(({ server }) => server.listening)
      assert.ok(live !== undefined)
      await roundTrip(live, await connectClient(live))
    }
  )

  it('should leave anything but a socket at the path alone, and fail', { skip: MAC_SOCKET_FILE }, async (context) => {
    // Arrange
    const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
    await mkdir(dirname(socketPath), { mode: 0o700 })
    await writeFile(socketPath, 'not a socket')

    // Act + Assert
    await assert.rejects(startRelayIn(socketPath), /holds no socket a relay can take over/u)
    assert.equal((await lstat(socketPath)).isFile(), true)
  })
})

describe('[host] Relay - requests', () => {
  it('should listen on a socket only its owner can open', { skip: MAC_FOLDER }, async (context) => {
    // Act
    const { socketPath } = await startRelay(context)

    // Assert
    const [socket, folder] = await Promise.all([stat(socketPath), stat(dirname(socketPath))])
    assert.deepEqual([socket.mode.toString(8).slice(-3), folder.mode.toString(8).slice(-3)], ['600', '700'])
  })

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

describe('[host] Relay - message size', () => {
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

describe('[host] Relay - events', () => {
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

describe('[host] Relay - callers that gave up', () => {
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

// Sends the client's request and answers the id the relay gave it on its way to the extension.
const requestFrom = async (relay: IRelay, client: IClient, id: number): Promise<number> => {
  send(client, { type: 'request', id, method: 'slackDownload', params: {}, deadline: DEADLINE })
  const request = await relay.extension.next()
  assert.ok(typeof request === 'object' && request !== null && 'id' in request && typeof request.id === 'number')

  return request.id
}

// A client that stops reading its socket, so the relay's writes to it fill it.
const stopReading = ({ socket }: IClient): void => {
  socket.pause()
}

describe('[host] Relay - download parts', () => {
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

describe('[host] Relay - a client that reads slowly', () => {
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

// The relay's own end of each connection a client makes from now on, in the order they come. Its listeners run after
// the relay's, so an event seen here was handled by the relay first.
const serverEnds = (relay: IRelay): IQueue<Socket> => {
  const sockets = createQueue<Socket>()
  relay.server.on('connection', sockets.put)

  return sockets
}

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

describe('[host] Relay - a refusal while the client reads slowly', () => {
  it('should send a refused client what its socket holds, then the diagnostic across two drains, then end', async (context) => {
    // Arrange - a host hello longer than a socket holds fills the socket; the extension leg's state waits behind it
    const socketPath = await bridgeAddress(context)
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

describe('[host] Relay - a client that half-closes', { skip: MAC_HALF_CLOSE }, () => {
  it('should deliver the replies a slow client was already given, in order, then end, cancelling what is pending', async (context) => {
    // Arrange - a large reply fills the socket, a second waits in the queue, and a third request is still pending
    const relay = await startRelay(context)
    const ends = serverEnds(relay)
    const [slow, other] = [await connectClient(relay), await connectClient(relay)]
    const slowEnd = await ends.next()
    const ids = [
      await requestFrom(relay, slow, 1),
      await requestFrom(relay, slow, 2),
      await requestFrom(relay, slow, 3),
    ]
    stopReading(slow)
    const large = { ok: true, text: 'x'.repeat(FILE_CHUNK_BYTES) }
    fromExtension(relay, { type: 'reply', id: ids[0], result: large })
    fromExtension(relay, { type: 'reply', id: ids[1], result: { ok: true } })
    await roundTrip(relay, other)
    const readEnded = once(slowEnd, 'end')
    const closed = closeOf(slow)

    // Act
    slow.socket.end()
    await readEnded
    const cancel = await relay.extension.next()
    fromExtension(relay, { type: 'reply', id: ids[2], result: { ok: true } })
    await roundTrip(relay, other)
    slow.socket.resume()
    await closed

    // Assert - both replies it was given, in order, then its end, and nothing later
    assert.deepEqual(cancel, { type: 'cancel', id: ids[2] })

    assert.deepEqual(
      [await slow.inbox.next(), await slow.inbox.next()],
      [
        { type: 'reply', id: 1, result: large },
        { type: 'reply', id: 2, result: { ok: true } },
      ]
    )

    assert.equal(slow.inbox.size(), 0)
    await roundTrip(relay, other)
  })

  it('should end at once the connection of a client that half-closes with nothing queued or pending', async (context) => {
    // Arrange
    const relay = await startRelay(context)
    const [leaving, other] = [await connectClient(relay), await connectClient(relay)]
    const closed = closeOf(leaving)

    // Act
    leaving.socket.end()

    // Assert
    await closed
    assert.equal(leaving.inbox.size(), 0)
    await roundTrip(relay, other)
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

describe('[host] Relay - client handshake', () => {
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

describe('[host] Relay - extension handshake', () => {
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

describe('[host] Relay - takeover handshake', () => {
  it("should let a host take the socket over while the holder's extension has not said hello", async (context) => {
    // Arrange
    const socketPath = await bridgeAddress(context)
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

  for (const [holderHello, reason] of [
    [{ ...HOST_HELLO, protocolRevision: PROTOCOL_REVISION + 1 }, 'revision-mismatch'],
    [{ type: 'hello' }, 'malformed-hello'],
  ] as const) {
    it(`should not take the socket from a holder whose hello is a ${reason}, telling it why`, async (context) => {
      // Arrange - a holder that greets each connection and keeps what it is sent
      const socketPath = await bridgeAddress(context)
      await holderFolder(socketPath)
      const received = createQueue<unknown>()

      const holder = createServer((socket) => {
        socket.setEncoding('utf8')
        socket.on('data', createLineReader(received.put))
        socket.on('end', () => socket.end())
        socket.write(encodeLine(holderHello))
      })

      await new Promise<void>((resolve) => holder.listen(socketPath, resolve))
      context.after(() => new Promise((resolve) => holder.close(resolve)))

      // Act + Assert
      await assert.rejects(startRelayIn(socketPath), startingWith(`Could not take ${socketPath} over`))
      const told = await received.next()
      assert.ok(typeof told === 'object' && told !== null && 'reason' in told && 'local' in told)

      assert.deepEqual(
        [told.reason, told.local],
        [reason, { role: 'takeover', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION }]
      )

      assert.equal(holder.listening, true)
    })
  }
})

// A holder of the socket path that the test controls: it greets each connection with greeting, or stays silent when
// greeting is null, keeps every line it is sent, and keeps its side of each connection open whatever the peer does.
// ends: one entry each time a peer ended its side of a connection.
const startHolder = async (
  context: TestContext,
  socketPath: string,
  greeting: unknown
): Promise<{
  readonly server: Server
  readonly accepted: IQueue<unknown>
  readonly received: IQueue<unknown>
  readonly ends: IQueue<unknown>
}> => {
  await holderFolder(socketPath)
  const accepted = createQueue<unknown>()
  const received = createQueue<unknown>()
  const ends = createQueue<unknown>()

  const server = await listenOn(context, socketPath, { allowHalfOpen: true }, (socket) => {
    accepted.put('accepted')
    socket.setEncoding('utf8')
    socket.on('data', createLineReader(received.put))
    socket.on('error', () => undefined)
    socket.on('end', () => ends.put('ended'))

    if (greeting !== null) {
      socket.write(encodeLine(greeting))
    }
  })

  return { server, accepted, received, ends }
}

// A deadline far shorter than the tests' own, for the takeovers that are meant to run into it.
const SHORT_TAKEOVER_DEADLINE_MS = 100

describe('[host] Relay - takeover bounds', { skip: MAC_LOCK }, () => {
  it('should give up on a silent holder at its deadline, leave its socket in place and release the bridge lock', async (context) => {
    // Arrange
    const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
    const holder = await startHolder(context, socketPath, null)

    // Act
    const first = takeOverWith(socketPath, new PassThrough(), SHORT_TAKEOVER_DEADLINE_MS)

    await assert.rejects(first, {
      message: `Could not take ${socketPath} over: the takeover did not finish within ${SHORT_TAKEOVER_DEADLINE_MS} ms`,
    })

    await holder.ends.next()
    const second = takeOverWith(socketPath, new PassThrough(), SHORT_TAKEOVER_DEADLINE_MS)

    // Assert - the second host got the lock, so the first released it
    await assert.rejects(second, {
      message: new RegExp(`the takeover did not finish within ${SHORT_TAKEOVER_DEADLINE_MS} ms$`, 'u'),
    })

    assert.equal(holder.server.listening, true)
    assert.equal((await lstat(socketPath)).isSocket(), true)
  })

  it('should close the connection to a holder of another revision that keeps it open, with no deadline set', async (context) => {
    // Arrange
    const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
    const holder = await startHolder(context, socketPath, { ...HOST_HELLO, protocolRevision: PROTOCOL_REVISION + 1 })

    // Act
    await assert.rejects(takeOverWith(socketPath, new PassThrough(), null), {
      message: new RegExp(`^Could not take ${socketPath} over: The browser bridge between the native host`, 'u'),
    })

    const told = await holder.received.next()
    await holder.ends.next()

    // Assert
    assert.ok(typeof told === 'object' && told !== null && 'reason' in told)
    assert.equal(told.reason, 'revision-mismatch')
    assert.equal(holder.server.listening, true)
    assert.equal((await lstat(socketPath)).isSocket(), true)
  })

  it("should give up the takeover when the browser's pipe ends, with no deadline set, and release the bridge lock", async (context) => {
    // Arrange
    const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
    const holder = await startHolder(context, socketPath, null)
    const input = new PassThrough()
    const taking = takeOverWith(socketPath, input, null)

    const rejected = assert.rejects(taking, {
      message: `Could not take ${socketPath} over: the browser's native pipe ended`,
    })

    // Act
    await holder.accepted.next()
    input.end()
    await rejected
    await holder.ends.next()

    // Assert - a later host gets the lock, so the one whose pipe ended released it
    await assert.rejects(takeOverWith(socketPath, new PassThrough(), SHORT_TAKEOVER_DEADLINE_MS), {
      message: new RegExp(`the takeover did not finish within ${SHORT_TAKEOVER_DEADLINE_MS} ms$`, 'u'),
    })

    assert.equal(holder.server.listening, true)
  })
})

// The bridge lock as relay.ts takes it: macOS's O_EXLOCK (0x20 in sys/fcntl.h) opens the file with an exclusive flock,
// waiting while another open file holds one. Each flag is its own bit, so their sum is the mask.
const O_EXLOCK = 0x20
const LOCK_OPEN_FLAGS = constants.O_RDWR + constants.O_CREAT + O_EXLOCK

// Takes the bridge lock twice in a row and lets it go each time. Whichever order the test and a host's late lock open
// take it in, the second take returns only once that late open got the lock and closed it again.
const lockTakenTwice = async (socketPath: string): Promise<void> => {
  for (let take = 0; take < 2; take += 1) {
    const lock = await open(`${socketPath}.lock`, LOCK_OPEN_FLAGS, 0o600)
    await lock.close()
  }
}

describe('[host] Relay - takeover acquisition', { skip: MAC_LOCK }, () => {
  it('should give up at its deadline while another host holds the bridge lock, and close the lock it gets later without binding', async (context) => {
    // Arrange - the test holds the bridge lock as another host would
    const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
    await mkdir(dirname(socketPath), { mode: 0o700 })
    const held = await open(`${socketPath}.lock`, LOCK_OPEN_FLAGS, 0o600)

    // Act
    await assert.rejects(takeOverWith(socketPath, new PassThrough(), SHORT_TAKEOVER_DEADLINE_MS), {
      message: `Could not take ${socketPath} over: the takeover did not finish within ${SHORT_TAKEOVER_DEADLINE_MS} ms`,
    })

    await held.close()
    await lockTakenTwice(socketPath)

    // Assert - the late lock was closed, and nothing was bound at the path
    assert.equal(await lstat(socketPath).catch(() => null), null)
  })

  it("should give up when the browser's pipe ends while another host holds the bridge lock, with no deadline set", async (context) => {
    // Arrange
    const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
    await mkdir(dirname(socketPath), { mode: 0o700 })
    const held = await open(`${socketPath}.lock`, LOCK_OPEN_FLAGS, 0o600)
    const input = new PassThrough()
    const taking = takeOverWith(socketPath, input, null)

    // Act
    input.end()
    await assert.rejects(taking, { message: `Could not take ${socketPath} over: the browser's native pipe ended` })
    await held.close()
    await lockTakenTwice(socketPath)

    // Assert
    assert.equal(await lstat(socketPath).catch(() => null), null)
  })

  it("should give up when the browser's pipe ends before its connect to the holder completed, leaving the holder's socket", async (context) => {
    // Arrange - the holder ends the new host's pipe as it accepts, before the new host's side sees its connect
    const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
    await mkdir(dirname(socketPath), { mode: 0o700 })
    const input = new PassThrough()

    const holder = await listenOn(context, socketPath, { allowHalfOpen: true }, (socket) => {
      socket.on('error', () => undefined)
      input.end()
    })

    // Act
    await assert.rejects(takeOverWith(socketPath, input, null), {
      message: `Could not take ${socketPath} over: the browser's native pipe ended`,
    })

    await lockTakenTwice(socketPath)

    // Assert
    assert.equal(holder.listening, true)
    assert.equal((await lstat(socketPath)).isSocket(), true)
  })
})

// A host in this process taking the pipe over, with the takeover steps it reports, in order.
interface IObservedTakeover {
  readonly taking: Promise<Server>
  readonly steps: TakeoverStep[]
  // When it bound, on this process's clock, or null while it has not.
  readonly boundAt: () => number | null
  // Resolves once the host reported step, and rejects if its start settled first.
  readonly reached: (step: TakeoverStep) => Promise<void>
}

const takeOverObserved = (
  context: TestContext,
  socketPath: string,
  takeoverDeadlineMs: number | null,
  input = new PassThrough()
): IObservedTakeover => {
  const steps: TakeoverStep[] = []
  const waiters: { readonly step: TakeoverStep; readonly resolve: () => void }[] = []
  const state: { boundAt: number | null } = { boundAt: null }

  const onTakeoverStep = (step: TakeoverStep): void => {
    steps.push(step)

    if (step === 'bound') {
      state.boundAt = performance.now()
    }

    for (const waiter of waiters.filter((candidate) => candidate.step === step)) {
      waiter.resolve()
    }
  }

  const taking = startNativeHostRelay({
    input,
    output: new PassThrough(),
    socketPath,
    componentVersion: HOST_VERSION,
    takeoverDeadlineMs,
    onTakeoverStep,
  })

  // A host that bound serves until its browser's pipe ends.
  context.after(() => {
    input.end()
  })

  const reached = (step: TakeoverStep): Promise<void> => {
    if (steps.includes(step)) {
      return Promise.resolve()
    }

    const settledFirst = taking.then(
      () => Promise.reject(new Error(`The host bound before it reported ${step}`)),
      (error: unknown) =>
        Promise.reject(new Error(`The host's start failed before it reported ${step}`, { cause: error }))
    )

    return Promise.race([new Promise<void>((resolve) => waiters.push({ step, resolve })), settledFirst])
  }

  return { taking, steps, boundAt: () => state.boundAt, reached }
}

// The steps of a host that found the name held, asked the holder to let go and bound once it did.
const TOOK_OVER: readonly TakeoverStep[] = ['binding', 'in-use', 'connecting', 'requested', 'binding', 'bound']

const WINDOWS_TAKEOVER = !isWindows && 'the takeover of a Windows pipe name; macOS takes the bridge over under its lock'

describe('[host] Relay - pipe takeover on Windows', { skip: WINDOWS_TAKEOVER }, () => {
  it('should bind at the first try after the holder let go, having asked it once', async (context) => {
    // Arrange
    const socketPath = testPipeName()
    const holder = await startRelayAt(context, socketPath)

    // Act
    const newcomer = takeOverObserved(context, socketPath, TAKEOVER_DEADLINE_MS)
    const server = await newcomer.taking

    // Assert
    assert.deepEqual(newcomer.steps, TOOK_OVER)
    assert.equal(holder.server.listening, false)
    assert.equal(server.listening, true)
  })

  for (const holding of ['a holder', 'no holder'] as const) {
    it(`should leave one of two hosts that start together listening, the last to bind, with ${holding}`, async (context) => {
      // Arrange
      const socketPath = testPipeName()

      if (holding === 'a holder') {
        await startRelayAt(context, socketPath)
      }

      // Act
      const newcomers = [0, 1].map(() => takeOverObserved(context, socketPath, TAKEOVER_DEADLINE_MS))
      const servers = await Promise.all(newcomers.map(({ taking }) => taking))

      // Assert
      const listening = servers.map((server) => server.listening)
      const boundAt = newcomers.map(({ boundAt: at }) => at() ?? Number.NEGATIVE_INFINITY)
      assert.equal(listening.filter((isListening) => isListening).length, 1)
      assert.equal(listening.indexOf(true), boundAt.indexOf(Math.max(...boundAt)))
    })
  }

  it("should end the start and leave the holder serving when the holder refuses the host's hello", async (context) => {
    // Arrange - a holder that greets, then answers the takeover hello with its diagnostic and keeps the connection
    const socketPath = testPipeName()
    const accepted = createQueue<unknown>()
    const diagnostic = hostDiagnostic(
      'revision-mismatch',
      'host-client',
      { role: 'takeover' },
      'restart-browser-and-app'
    )

    const holder = await listenOn(context, socketPath, {}, (socket) => {
      accepted.put('accepted')
      socket.on('error', () => undefined)
      socket.once('data', () => socket.write(encodeLine(diagnostic)))
      socket.write(encodeLine(HOST_HELLO))
    })

    // Act
    const newcomer = takeOverObserved(context, socketPath, null)

    // Assert
    await assert.rejects(
      newcomer.taking,
      startingWith(`Could not take ${socketPath} over: The browser bridge between the native host`)
    )

    assert.deepEqual(newcomer.steps, ['binding', 'in-use', 'connecting', 'requested'])
    assert.equal(accepted.size(), 1)
    assert.equal(holder.listening, true)
  })

  for (const lines of [['not json\n'], [encodeLine(HOST_HELLO), 'not json\n']]) {
    it(`should end the start without binding again when a holder that stays up sends ${lines.length === 1 ? 'a first line' : 'a line after its hello'} that does not read`, async (context) => {
      // Arrange
      const socketPath = testPipeName()
      const accepted = createQueue<unknown>()

      const holder = await listenOn(context, socketPath, {}, (socket) => {
        accepted.put('accepted')
        socket.on('error', () => undefined)
        socket.write(lines.join(''))
      })

      // Act
      const newcomer = takeOverObserved(context, socketPath, null)

      // Assert
      await assert.rejects(newcomer.taking, {
        message: `The relay holding ${socketPath} sent a line that does not read`,
      })
      assert.equal(newcomer.steps.filter((step) => step === 'binding').length, 1)
      assert.equal(accepted.size(), 1)
      assert.equal(holder.listening, true)
    })
  }

  it('should bind again when the holder cuts the connection before its hello as it lets go', async (context) => {
    // Arrange - a holder that lets go of the name the moment the host connects, as one taken over by another host does
    const socketPath = testPipeName()

    const holder = await listenOn(context, socketPath, {}, (socket) => {
      holder.close()
      socket.destroy()
    })

    // Act
    const newcomer = takeOverObserved(context, socketPath, null)
    const server = await newcomer.taking

    // Assert
    assert.deepEqual(newcomer.steps, ['binding', 'in-use', 'connecting', 'binding', 'bound'])
    assert.equal(server.listening, true)
  })

  for (const greeting of [null, HOST_HELLO]) {
    for (const ending of ['deadline', 'pipe end'] as const) {
      it(`should give up on a holder silent ${greeting === null ? 'before' : 'after'} its greeting at the ${ending}, and never bind`, async (context) => {
        // Arrange
        const socketPath = testPipeName()
        const holder = await startHolder(context, socketPath, greeting)
        const input = new PassThrough()
        const deadlineMs = ending === 'deadline' ? SHORT_TAKEOVER_DEADLINE_MS : null
        const newcomer = takeOverObserved(context, socketPath, deadlineMs, input)

        const reason =
          ending === 'deadline'
            ? `the takeover did not finish within ${SHORT_TAKEOVER_DEADLINE_MS} ms`
            : "the browser's native pipe ended"

        const rejected = assert.rejects(newcomer.taking, { message: `Could not take ${socketPath} over: ${reason}` })
        await newcomer.reached(greeting === null ? 'connecting' : 'requested')
        await holder.accepted.next()

        // Act
        if (ending === 'pipe end') {
          input.end()
        }

        await rejected
        await holder.ends.next()

        // Assert
        assert.equal(newcomer.steps.includes('bound'), false)
        assert.equal(holder.server.listening, true)

        if (greeting !== null) {
          assert.deepEqual(
            [await holder.received.next(), await holder.received.next()],
            [
              { type: 'hello', role: 'takeover', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION },
              { type: 'takeover' },
            ]
          )
        }
      })
    }
  }

  it('should settle at once when its pipe ends while its connect waits for a free instance, and never bind', async (context) => {
    // Arrange - a holder whose event loop stands still with every instance it keeps for new connections taken
    const socketPath = testPipeName()
    const { holder, prober, release } = await blockedHolder(context, NODE_RUNTIME, socketPath)
    const input = new PassThrough()
    const newcomer = takeOverObserved(context, socketPath, null, input)
    await newcomer.reached('connecting')

    // Act
    input.end()
    await assert.rejects(newcomer.taking, {
      message: `Could not take ${socketPath} over: the browser's native pipe ended`,
    })
    release.release()
    await holder.take('released')

    // Assert - the connect that completed after the stop was closed on arrival, and the holder keeps the name
    await holder.take('accepted', (event) => event.index === PENDING_INSTANCES)
    await holder.take('closed', (event) => event.index === PENDING_INSTANCES)
    prober.send({ op: 'connect', id: 'fresh', name: socketPath, isReading: true, isListeningOnCut: false })
    assert.equal((await prober.take('connect', (event) => event.id === 'fresh')).outcome, 'connected')
    assert.deepEqual(newcomer.steps, ['binding', 'in-use', 'connecting'])
  })

  for (const runtime of [NODE_RUNTIME, ELECTRON_RUNTIME]) {
    it(`should let a host process on ${runtime.name} exit once its browser pipe ends while its connect waits for a free instance`, async (context) => {
      // Arrange
      const socketPath = testPipeName()
      const { holder, release } = await blockedHolder(context, runtime, socketPath)
      const newcomer = startRelayPeer(context, runtime, socketPath)
      await newcomer.take('step', (event) => event.step === 'connecting')

      // Act
      const ended = performance.now()
      newcomer.endInput()
      const code = await newcomer.exited
      const exitMs = performance.now() - ended

      // Assert - it exited while the holder still stood still, well before libuv's wait for an instance ran out
      context.diagnostic(`${runtime.name}: exited with ${code} ${exitMs} ms after its browser pipe ended`)
      assert.notEqual(code, 0)
      assert.ok(exitMs < BUSY_WAIT_MS, `${exitMs} ms`)
      release.release()
      await holder.take('released')
    })
  }

  it('should bind once the holder process is killed while the host waits for its hello', async (context) => {
    // Arrange - a holder in a process of its own that accepts and stays silent
    const socketPath = testPipeName()
    const holder = startPeer(context, NODE_RUNTIME)
    holder.send({ op: 'listen', name: socketPath })
    assert.equal((await holder.take('listen')).outcome, 'listening')
    const newcomer = takeOverObserved(context, socketPath, null)
    await holder.take('accepted')

    // Act
    await holder.kill()
    const server = await newcomer.taking

    // Assert - the dying process may still hold instances when the host binds again, which sends it round once more
    context.diagnostic(`steps: ${newcomer.steps.join(' ')}`)
    assert.deepEqual(newcomer.steps.slice(0, 3), ['binding', 'in-use', 'connecting'])
    assert.deepEqual(newcomer.steps.slice(-2), ['binding', 'bound'])
    assert.equal(newcomer.steps.includes('requested'), false)
    assert.equal(server.listening, true)
  })

  it('should let the next host bind at the first try once a host that took the pipe over was killed', async (context) => {
    // Arrange - a host in a process of its own takes the pipe over, and the holder lets go
    const socketPath = testPipeName()
    const holder = await startRelayAt(context, socketPath)
    const taker = startRelayPeer(context, NODE_RUNTIME, socketPath)
    await taker.take('step', (event) => event.step === 'requested')

    if (holder.server.listening) {
      await once(holder.server, 'close')
    }

    await taker.kill()

    // Act
    const next = takeOverObserved(context, socketPath, null)
    const server = await next.taking

    // Assert
    assert.deepEqual(next.steps, ['binding', 'bound'])
    assert.equal(server.listening, true)
  })
})
