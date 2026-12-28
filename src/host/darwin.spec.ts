import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it, type TestContext } from 'node:test'
import { createLineReader, encodeLine } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { FILE_CHUNK_BYTES } from '../protocol/slack.js'
import { HOST_SCRIPT, launcherText } from './launcher.js'
import {
  closeOf,
  connectClient,
  createQueue,
  fromExtension,
  HOST_HELLO,
  HOST_VERSION,
  type IQueue,
  type IRelay,
  listenOn,
  NO_HOST_ON_WINDOWS,
  requestFrom,
  roundTrip,
  serverEnds,
  startRelayAt,
  startRelayIn,
  stopReading,
  takeOverWith,
  temporaryDirectory,
} from './testing.js'

// What macOS does its own way (darwin.ts): the bridge folder only its user can open, the socket at a path, the lock
// hosts take that path under, the half-close of a socket, and the shell launcher. What every system's host does the
// same way is in relay.spec.ts.

const tempDir = (context: TestContext): Promise<string> => temporaryDirectory(context, 'misha-relay-')

// Leaves a socket at socketPath that nothing listens on: the process that listened there was killed.
const leaveStaleSocket = async (socketPath: string): Promise<void> => {
  await mkdir(dirname(socketPath), { mode: 0o700 })

  spawnSync(process.execPath, [
    '-e',
    "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
    socketPath,
  ])
}

// A relay whose extension said hello, listening in a bridge folder it makes itself.
const startRelay = async (context: TestContext): Promise<IRelay> =>
  startRelayAt(context, join(await tempDir(context), 'bridge', 'bridge.sock'))

describe('[host] macOS - bridge folder', { skip: NO_HOST_ON_WINDOWS }, () => {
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

  it('should listen on a socket only its owner can open', async (context) => {
    // Act
    const { socketPath } = await startRelay(context)

    // Assert
    const [socket, folder] = await Promise.all([stat(socketPath), stat(dirname(socketPath))])
    assert.deepEqual([socket.mode.toString(8).slice(-3), folder.mode.toString(8).slice(-3)], ['600', '700'])
  })
})

describe('[host] macOS - socket path', { skip: NO_HOST_ON_WINDOWS }, () => {
  it('should remove a socket nothing listens on, left by a host that crashed', async (context) => {
    // Arrange
    const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
    await leaveStaleSocket(socketPath)

    const isStaleSocket = (await lstat(socketPath)).isSocket()

    // Act
    const relay = await startRelayAt(context, socketPath)

    // Assert
    assert.equal(isStaleSocket, true)
    await roundTrip(relay, await connectClient(relay))
  })

  it('should let two hosts that find one stale socket take the path in turn, so neither removes the live one', async (context) => {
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
  })

  it('should leave anything but a socket at the path alone, and fail', async (context) => {
    // Arrange
    const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
    await mkdir(dirname(socketPath), { mode: 0o700 })
    await writeFile(socketPath, 'not a socket')

    // Act + Assert
    await assert.rejects(startRelayIn(socketPath), /holds no socket a relay can take over/u)
    assert.equal((await lstat(socketPath)).isFile(), true)
  })
})

describe('[host] macOS - a client that half-closes', { skip: NO_HOST_ON_WINDOWS }, () => {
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

describe('[host] macOS - takeover refusals', { skip: NO_HOST_ON_WINDOWS }, () => {
  for (const [holderHello, reason] of [
    [{ ...HOST_HELLO, protocolRevision: PROTOCOL_REVISION + 1 }, 'revision-mismatch'],
    [{ type: 'hello' }, 'malformed-hello'],
  ] as const) {
    it(`should not take the socket from a holder whose hello is a ${reason}, telling it why`, async (context) => {
      // Arrange - a holder that greets each connection and keeps what it is sent
      const socketPath = join(await tempDir(context), 'bridge', 'bridge.sock')
      await mkdir(dirname(socketPath), { mode: 0o700 })
      const received = createQueue<unknown>()

      const holder = createServer((socket) => {
        socket.setEncoding('utf8')
        socket.on('data', createLineReader(received.put))
        socket.on('end', () => socket.end())
        socket.write(encodeLine(holderHello))
      })

      const bound = once(holder, 'listening')
      holder.listen(socketPath)
      await bound

      context.after(() => new Promise((resolve) => holder.close(resolve)))

      // Act + Assert
      await assert.rejects(startRelayIn(socketPath), { message: new RegExp(`^Could not take ${socketPath} over`, 'u') })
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
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 })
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

describe('[host] macOS - takeover bounds', { skip: NO_HOST_ON_WINDOWS }, () => {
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

// The bridge lock as darwin.ts takes it: macOS's O_EXLOCK (0x20 in sys/fcntl.h) opens the file with an exclusive flock,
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

describe('[host] macOS - bridge lock', { skip: NO_HOST_ON_WINDOWS }, () => {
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

// A folder whose name needs quoting in a shell, with a stand-in runtime in it that prints the ELECTRON_RUN_AS_NODE it
// was given and the script it was asked to run.
const standInRuntime = async (context: TestContext): Promise<{ dir: string; executable: string }> => {
  const dir = await temporaryDirectory(context, "misha-launcher-it's here ")
  const executable = join(dir, 'runtime')
  await writeFile(executable, '#!/bin/sh\nprintf \'%s|%s\\n\' "$ELECTRON_RUN_AS_NODE" "$1"\n')
  await chmod(executable, 0o755)

  return { dir, executable }
}

// Runs a launcher with almost no environment, as the browser starts the host.
const runLauncher = async (dir: string, text: string): Promise<string> => {
  const launcher = join(dir, 'native-host')
  await writeFile(launcher, text)
  await chmod(launcher, 0o755)

  return execFileSync(launcher, { encoding: 'utf8', env: {} })
}

describe('[host] macOS - launcher', { skip: NO_HOST_ON_WINDOWS }, () => {
  it('should run the host script with Electron as Node for a packaged app', async (context) => {
    // Arrange
    const { dir, executable } = await standInRuntime(context)

    // Act
    const text = launcherText({ kind: 'electron', executable })
    const ran = await runLauncher(dir, text)

    // Assert
    const quoted = executable.replaceAll("'", "'\\''")
    assert.equal(text, `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec '${quoted}' '${HOST_SCRIPT}'\n`)
    assert.equal(ran, `1|${HOST_SCRIPT}\n`)
  })

  it('should run the host script with the Node that ran the installer for a development checkout', async (context) => {
    // Arrange
    const { dir, executable } = await standInRuntime(context)

    // Act
    const text = launcherText({ kind: 'node', executable })
    const ran = await runLauncher(dir, text)

    // Assert
    const quoted = executable.replaceAll("'", "'\\''")
    assert.equal(text, `#!/bin/sh\nexec '${quoted}' '${HOST_SCRIPT}'\n`)
    assert.equal(ran, `|${HOST_SCRIPT}\n`)
  })
})
