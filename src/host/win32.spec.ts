import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { createConnection, createServer, type Server, Socket } from 'node:net'
import { PassThrough, type Readable } from 'node:stream'
import { describe, it, type TestContext } from 'node:test'
import { createFrameReader, encodeLine, HOST_MESSAGE_MAX_BYTES } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import {
  atEnd,
  closeOf,
  connectClient,
  createQueue,
  DEADLINE,
  drained,
  EXTENSION_HELLO,
  exitOf,
  fromExtension,
  holdAddress,
  HOST_HELLO,
  HOST_VERSION,
  type IQueue,
  type IRelayEnds,
  listenOn,
  roundTrip,
  scriptEnvironment,
  send,
  serverEnds,
  SHORT_TAKEOVER_DEADLINE_MS,
  startRelay,
  startRelayAt,
  takeOverWith,
  temporaryAddress,
  WINDOWS_ONLY,
} from './testing.js'
import { acquireName, type ConnectToHolder } from './win32.js'

// What Windows does its own way (win32.ts): taking the bridge's name, one case per event a starting host can meet.
// What every system's host does the same way is in relay.spec.ts and takeover.spec.ts.

const RELAY_MODULE = new URL('relay.js', import.meta.url).href

const TAKEOVER_LINES = `${encodeLine({
  type: 'hello',
  role: 'takeover',
  protocolRevision: PROTOCOL_REVISION,
  componentVersion: HOST_VERSION,
})}${encodeLine({ type: 'takeover' })}`

// A relay of this package in a process of its own, with the browser's pipe on its standard streams. It says so on
// standard error once it listens.
const RELAY_PROCESS = `
  import(process.argv[1]).then(async ({ startNativeHostRelay }) => {
    await startNativeHostRelay({
      input: process.stdin,
      output: process.stdout,
      socketPath: process.argv[2],
      componentVersion: process.argv[3],
      takeoverDeadlineMs: null,
    })
    process.stderr.write('listening\\n')
  })
`

// A holder that accepts connections and never says a word, in a process of its own. It reports that it listens and
// each connection it accepts on standard output.
const SILENT_HOLDER_PROCESS = `
  require('node:net')
    .createServer(() => process.stdout.write('accepted\\n'))
    .listen(process.argv[1], () => process.stdout.write('listening\\n'))
`

// The status the asking host below exits with once its write returned, and on no other way out: Node exits with 0
// when nothing is left to do, with 1 to 14 for failures of its own and with 128 and more after a signal
// (https://nodejs.org/docs/latest-v24.x/api/process.html#exit-codes), so none of them is 64.
const EXITED_AFTER_WRITE = 64

// A host that asks the holder of the name to let go and then never binds, in a process of its own: it writes the
// takeover lines once the holder greeted it and reports the write on standard output. With "exit" it dies as soon as
// that write returned, with the status above; otherwise it stays until it is killed.
const ASKING_PROCESS = `
  const socket = require('node:net').createConnection(process.argv[1])
  socket.on('error', () => undefined)
  socket.once('data', () => {
    socket.write(process.argv[2])
    if (process.argv[3] === 'exit') {
      process.exit(${EXITED_AFTER_WRITE})
    }
    process.stdout.write('written\\n')
  })
`

interface IChild {
  readonly process: ChildProcess
  // The exit code, once the process has ended.
  readonly exited: Promise<number | null>
}

// The whole lines of a stream of text, in the order they come.
const linesOf = (stream: Readable): IQueue<string> => {
  const lines = createQueue<string>()
  let rest = ''
  stream.setEncoding('utf8')

  stream.on('data', (chunk: string) => {
    const parts = `${rest}${chunk}`.split('\n')
    rest = parts.pop() ?? ''
    parts.forEach((line) => lines.put(line.trimEnd()))
  })

  return lines
}

// Starts script on the runtime the spec runs on. The test owns the process: when the test ends it is killed, if it
// still runs, and waited for. A process that could not be started has no exit to wait for, and exited rejects with
// the error of that start.
const startProcess = (context: TestContext, script: string, args: readonly string[]): IChild => {
  const child = spawn(process.execPath, ['-e', script, ...args], {
    env: scriptEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const exited = exitOf(child)

  atEnd(context, async () => {
    if (child.pid === undefined) {
      return
    }

    child.kill()
    await exited
  })

  return { process: child, exited }
}

// What a spec waits for from a process it started, for as long as the process runs. One that ends first, or could not
// be started, fails the wait: what the spec waits for can then no longer come, and the wait alone would stay pending.
const whileItRuns = <TResult>({ exited }: IChild, wait: Promise<TResult>, awaited: string): Promise<TResult> => {
  const ended = exited.then((code) => {
    throw new Error(`The process ended with ${code} before ${awaited}`)
  })

  return Promise.race([wait, ended])
}

// The next line, which must be expected.
const lineFrom = async (lines: IQueue<string>, child: IChild, expected: string): Promise<void> => {
  assert.equal(await whileItRuns(child, lines.next(), `it wrote "${expected}"`), expected)
}

// A relay in a process of its own that listens at address, with the host's hello it sent the extension taken.
const startRelayProcess = async (context: TestContext, address: string): Promise<IRelayEnds & IChild> => {
  const child = startProcess(context, RELAY_PROCESS, [RELAY_MODULE, address, HOST_VERSION])
  const { stdin, stdout, stderr } = child.process
  assert.ok(stdin !== null && stdout !== null && stderr !== null)
  const extension = createQueue<unknown>()
  stdout.on('data', createFrameReader(extension.put))
  await lineFrom(linesOf(stderr), child, 'listening')
  assert.deepEqual(await whileItRuns(child, extension.next(), 'it sent the extension its hello'), HOST_HELLO)

  return { ...child, socketPath: address, input: stdin, extension }
}

// Resolves with the error of a connect to address, and fails when something listens there after all.
const connectFailure = (address: string): Promise<NodeJS.ErrnoException> =>
  new Promise((resolve, reject) => {
    const probe = createConnection(address)
    probe.once('error', resolve)

    probe.once('connect', () => {
      probe.destroy()
      reject(new Error(`Something listens at ${address}`))
    })
  })

// A server that listens nowhere yet, as a starting relay hands one to the acquisition. It is closed when the test ends.
const unboundServer = (context: TestContext): Server => {
  const server = createServer()
  atEnd(context, () => server.close())

  return server
}

const errorWithCode = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`connect ${code}`), { code })

// What assert.rejects takes to check that a rejection's message starts with prefix.
const startsWith =
  (prefix: string): ((error: unknown) => boolean) =>
  (error) => {
    assert.ok(error instanceof Error)
    assert.ok(error.message.startsWith(prefix), error.message)

    return true
  }

describe('[host] Windows - taking the name', { skip: WINDOWS_ONLY }, () => {
  it('should listen at a name nothing holds', async (context) => {
    // Act
    const relay = await startRelay(context)

    // Assert
    assert.equal(relay.server.listening, true)
    await roundTrip(relay, await connectClient(relay))
  })

  it('should take the name from a live host in another process, cutting its client and getting none of its traffic', async (context) => {
    // Arrange - a holder with a client whose request is in flight
    const address = await temporaryAddress(context)
    const holder = await startRelayProcess(context, address)
    fromExtension(holder, EXTENSION_HELLO)
    const old = await whileItRuns(holder, connectClient(holder), 'its client was connected')
    send(old, { type: 'request', id: 1, method: 'slackCall', params: {}, deadline: DEADLINE })
    const pending = await whileItRuns(holder, holder.extension.next(), "it passed the client's request on")
    const cut = closeOf(old)

    // Act
    const newer = await startRelayAt(context, address)
    await cut
    const fresh = await connectClient(newer)

    // Assert - the old holder tells its own extension the caller is gone; the new host got only the fresh traffic
    assert.deepEqual(pending, { type: 'request', id: 1, method: 'slackCall', params: {}, deadline: DEADLINE })
    const told = await whileItRuns(holder, holder.extension.next(), 'it told its extension that the caller is gone')
    assert.deepEqual(told, { type: 'cancel', id: 1 })
    await roundTrip(newer, fresh)
    assert.equal(newer.extension.size(), 0)
  })

  it('should let two hosts that start together take the name in turn from one holder, so exactly one listens at the end', async (context) => {
    // Arrange
    const address = await temporaryAddress(context)
    const holder = await startRelayProcess(context, address)
    fromExtension(holder, EXTENSION_HELLO)

    // Act
    const relays = await Promise.all([startRelayAt(context, address), startRelayAt(context, address)])

    // Assert - each start resolved by listening, and the one that listened first let go to the other
    const listening = relays.filter(({ server }) => server.listening)
    assert.equal(listening.length, 1)
    const [live] = listening
    assert.ok(live !== undefined)
    await roundTrip(live, await connectClient(live))
  })

  it('should bind once a stand-in holder cut its connection before a hello and closed', async (context) => {
    // Arrange - a holder that lets go without a word
    const address = await temporaryAddress(context)
    const accepted = { count: 0 }

    const holder = await listenOn(context, address, {}, (socket) => {
      accepted.count += 1
      holder.close()
      socket.destroy()
    })

    // Act
    const relay = await startRelayAt(context, address)

    // Assert
    assert.equal(accepted.count, 1)
    assert.equal(relay.server.listening, true)
    await roundTrip(relay, await connectClient(relay))
  })

  it('should bind once a holder in another process was killed before its hello', async (context) => {
    // Arrange
    const address = await temporaryAddress(context)
    const holder = startProcess(context, SILENT_HOLDER_PROCESS, [address])
    assert.ok(holder.process.stdout !== null)
    const said = linesOf(holder.process.stdout)
    await lineFrom(said, holder, 'listening')
    const starting = startRelayAt(context, address)
    await lineFrom(said, holder, 'accepted')

    // Act
    holder.process.kill()
    const relay = await starting

    // Assert
    assert.equal(relay.server.listening, true)
    await roundTrip(relay, await connectClient(relay))
  })
})

describe('[host] Windows - a holder that keeps the name', { skip: WINDOWS_ONLY }, () => {
  for (const [what, text] of [
    ['is no JSON', 'not json\n'],
    ['runs past the line limit', 'x'.repeat(2 * HOST_MESSAGE_MAX_BYTES + 1)],
    ['is no hello', encodeLine({ type: 'extension-leg', state: 'ready' })],
    [
      'is a hello of another revision',
      encodeLine({
        ...HOST_HELLO,
        protocolRevision: PROTOCOL_REVISION + 1,
        componentVersion: 'v'.repeat(HOST_MESSAGE_MAX_BYTES),
      }),
    ],
  ] as const) {
    it(`should give up at once on a holder whose first line ${what} and that reads nothing, after one connection`, async (context) => {
      // Arrange - a holder that stays up, greets and never reads
      const address = await temporaryAddress(context)
      const accepted = { count: 0 }

      const holder = await listenOn(context, address, {}, (socket) => {
        accepted.count += 1
        socket.on('error', () => undefined)
        socket.write(text)
      })

      // Act + Assert - with no deadline set, only the host's own decision ends the start
      await assert.rejects(
        takeOverWith(address, new PassThrough(), null),
        startsWith(`Could not take ${address} over: `)
      )
      assert.equal(accepted.count, 1)
      assert.equal(holder.listening, true)
    })
  }

  it("should give up on a holder that refuses its hello after the takeover lines, with the holder's reason", async (context) => {
    // Arrange - a holder that answers the lines with its diagnostic and stays up
    const address = await temporaryAddress(context)
    const accepted = { count: 0 }

    const diagnostic = {
      type: 'bridge-incompatible',
      reason: 'revision-mismatch',
      leg: 'host-client',
      local: { role: 'host', protocolRevision: PROTOCOL_REVISION + 1, componentVersion: '9.9.9' },
      peer: { role: 'takeover', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION },
      recovery: 'restart-browser-and-app',
    }

    const holder = await listenOn(context, address, {}, (socket) => {
      accepted.count += 1
      socket.on('error', () => undefined)
      socket.once('data', () => socket.write(encodeLine(diagnostic)))
      socket.write(encodeLine(HOST_HELLO))
    })

    // Act + Assert
    await assert.rejects(
      takeOverWith(address, new PassThrough(), null),
      startsWith(`Could not take ${address} over: The browser bridge between the native host and its client`)
    )

    assert.equal(accepted.count, 1)
    assert.equal(holder.listening, true)
  })

  it('should give up on a holder that answers the takeover lines with a line that is no JSON', async (context) => {
    // Arrange
    const address = await temporaryAddress(context)
    const accepted = { count: 0 }

    const holder = await listenOn(context, address, {}, (socket) => {
      accepted.count += 1
      socket.on('error', () => undefined)
      socket.once('data', () => socket.write('not json\n'))
      socket.write(encodeLine(HOST_HELLO))
    })

    // Act + Assert
    await assert.rejects(
      takeOverWith(address, new PassThrough(), null),
      startsWith(`Could not take ${address} over: its holder sent a line that does not read (`)
    )

    assert.equal(accepted.count, 1)
    assert.equal(holder.listening, true)
  })
})

describe('[host] Windows - a host that asked and died', { skip: WINDOWS_ONLY }, () => {
  it('should leave the name free for the next host when the asking host dies after the holder took its whole request', async (context) => {
    // Arrange - a holder, and a host in another process that asks and never binds
    const address = await temporaryAddress(context)
    const holder = await startRelayAt(context, address)
    const ends = serverEnds(holder)
    const asking = startProcess(context, ASKING_PROCESS, [address, TAKEOVER_LINES])
    const received = { text: '' }
    const end = await whileItRuns(asking, ends.next(), 'it connected to the holder')

    // A returned write says nothing of delivery, so the holder's own end says when it has both lines: its listener
    // runs after the relay's, which has then acted on them.
    await whileItRuns(
      asking,
      new Promise<void>((resolve) => {
        end.on('data', (chunk: Buffer | string) => {
          received.text += String(chunk)

          if (received.text === TAKEOVER_LINES) {
            resolve()
          }
        })
      }),
      'the holder had both of its lines'
    )

    // Act
    asking.process.kill()
    await asking.exited
    const failure = await connectFailure(address)
    const next = await startRelayAt(context, address)

    // Assert - the holder let go, nothing listened, and the next host bound a free name
    assert.equal(holder.server.listening, false)
    assert.equal(failure.code, 'ENOENT')
    assert.equal(next.server.listening, true)
    await roundTrip(next, await connectClient(next))
  })

  it('should end with the next host listening when the asking host dies as soon as its write returned', async (context) => {
    // Arrange - whether the lines were delivered is not known: the holder may have let go, or may still listen
    const address = await temporaryAddress(context)
    const holder = await startRelayAt(context, address)
    const asking = startProcess(context, ASKING_PROCESS, [address, TAKEOVER_LINES, 'exit'])

    // Act
    const status = await asking.exited
    const next = await startRelayAt(context, address)

    // Assert - the asking host died where the case says, after its write returned and not before it. Either way the
    // name went to the next host: it bound a free name, or took it over from the holder
    assert.equal(status, EXITED_AFTER_WRITE)
    assert.equal(next.server.listening, true)
    assert.equal(holder.server.listening, false)
    await roundTrip(next, await connectClient(next))
  })
})

describe('[host] Windows - connects the name gives only at moments nothing can arrange', { skip: WINDOWS_ONLY }, () => {
  it('should return to the bind when the name is gone at its connect', async (context) => {
    // Arrange - a holder that is gone by the time the connect, which the spec supplies, fails with ENOENT
    const address = await temporaryAddress(context)
    const holder = await listenOn(context, address, {}, () => undefined)
    const server = unboundServer(context)
    const dialed = new Socket()

    const connect: ConnectToHolder = () => {
      holder.close(() => dialed.destroy(errorWithCode('ENOENT')))

      return dialed
    }

    // Act
    await acquireName(
      { server, address, componentVersion: HOST_VERSION, stop: new AbortController().signal, pipe: { isOpen: true } },
      connect
    )

    // Assert
    assert.equal(server.listening, true)
  })

  it('should end the start with the error of a connect that timed out waiting for a busy name', async (context) => {
    // Arrange - a holder that stays, and a connect of the spec's own that fails as a wait for a busy name ends
    const address = await temporaryAddress(context)
    const holder = await listenOn(context, address, {}, () => undefined)
    const server = unboundServer(context)

    const connect: ConnectToHolder = () => {
      const dialed = new Socket()
      dialed.destroy(errorWithCode('ETIMEDOUT'))

      return dialed
    }

    // Act + Assert
    await assert.rejects(
      acquireName(
        { server, address, componentVersion: HOST_VERSION, stop: new AbortController().signal, pipe: { isOpen: true } },
        connect
      ),
      { code: 'ETIMEDOUT' }
    )

    assert.equal(server.listening, false)
    assert.equal(holder.listening, true)
  })

  it('should write nothing on a connect that completes after the start was stopped', async (context) => {
    // Arrange - a holder that stays, and a connect of the spec's own that completes only when the spec says so
    const address = await temporaryAddress(context)
    await listenOn(context, address, {}, () => undefined)
    const server = unboundServer(context)
    const stop = new AbortController()
    const dialed = new Socket()
    const written = { count: 0 }
    const dialing = createQueue<string>()

    dialed.write = (): boolean => {
      written.count += 1

      return true
    }

    const connect: ConnectToHolder = () => {
      dialing.put('dialing')

      return dialed
    }

    const starting = acquireName(
      { server, address, componentVersion: HOST_VERSION, stop: stop.signal, pipe: { isOpen: true } },
      connect
    )

    const stopped = assert.rejects(starting, { message: `Could not take ${address} over: the spec stopped it` })
    await dialing.next()

    // Act - the connect completes late, and the holder's greeting comes with it, which an exchange would answer with
    // the takeover lines
    stop.abort(new Error('the spec stopped it'))
    await stopped
    dialed.emit('connect')
    dialed.emit('data', encodeLine(HOST_HELLO))
    await drained()

    // Assert - nothing reads the connection, so nothing answered the greeting
    assert.equal(dialed.listenerCount('data'), 0)
    assert.equal(written.count, 0)
    assert.equal(dialed.destroyed, true)
    assert.equal(server.listening, false)
  })
})

describe('[host] Windows - stop', { skip: WINDOWS_ONLY }, () => {
  it("should give up when the browser's pipe ends before it asked, leaving a holder that received nothing", async (context) => {
    // Arrange - a holder that says nothing
    const address = await temporaryAddress(context)
    const holder = await holdAddress(context, address, null)
    const input = new PassThrough()
    const starting = takeOverWith(address, input, null)

    const stopped = assert.rejects(starting, {
      message: `Could not take ${address} over: the browser's native pipe ended`,
    })

    await holder.accepted.next()

    // Act
    input.end()
    await stopped
    await holder.cuts.next()

    // Assert
    assert.equal(holder.received.size(), 0)
    assert.equal(holder.server.listening, true)
  })

  it("should give up when the browser's pipe ends after it asked, saying so, and never listen", async (context) => {
    // Arrange - a holder that greets, keeps the lines and neither answers nor lets go
    const address = await temporaryAddress(context)
    const holder = await holdAddress(context, address, HOST_HELLO)
    const input = new PassThrough()
    const starting = takeOverWith(address, input, null)

    const stopped = assert.rejects(starting, {
      message: `Could not take ${address} over: the browser's native pipe ended, after its holder was asked to let go`,
    })

    const lines = [await holder.received.next(), await holder.received.next()]

    // Act
    input.end()
    await stopped

    // Assert - the lines cannot be recalled, so nothing claims the name is free or kept
    assert.equal(encodeLine(lines[0]) + encodeLine(lines[1]), TAKEOVER_LINES)
    assert.equal(holder.server.listening, true)
  })

  it('should give up on a silent holder at its deadline, leaving the holder listening', async (context) => {
    // Arrange
    const address = await temporaryAddress(context)
    const holder = await holdAddress(context, address, null)

    // Act + Assert
    await assert.rejects(takeOverWith(address, new PassThrough(), SHORT_TAKEOVER_DEADLINE_MS), {
      message: `Could not take ${address} over: the takeover did not finish within ${SHORT_TAKEOVER_DEADLINE_MS} ms`,
    })

    await holder.cuts.next()
    assert.equal(holder.received.size(), 0)
    assert.equal(holder.server.listening, true)
  })

  it('should exit as stopped when stop fires in the turn of its bind, leaving no listener at the name', async (context) => {
    // Arrange - a name nothing holds, so the bind itself completes inside the call
    const address = await temporaryAddress(context)
    const server = unboundServer(context)
    const stop = new AbortController()
    const listening = { hasCome: false }

    server.on('listening', () => {
      listening.hasCome = true
    })

    // Act
    const starting = acquireName(
      { server, address, componentVersion: HOST_VERSION, stop: stop.signal, pipe: { isOpen: true } },
      createConnection
    )

    stop.abort(new Error('the spec stopped it'))

    // Assert - listening never comes from a closed server, the start does not wait for it, and the bind is undone
    await assert.rejects(starting, { message: `Could not take ${address} over: the spec stopped it` })
    await drained()
    assert.equal(listening.hasCome, false)
    assert.equal(server.listening, false)
    assert.equal((await connectFailure(address)).code, 'ENOENT')
  })

  it('should exit as stopped when stop fires in the turn of a bind its holder refuses, and take the error of that bind', async (context) => {
    // Arrange - a name a holder keeps, so the bind fails inside the call and its error is already on its way
    const address = await temporaryAddress(context)
    const holder = await listenOn(context, address, {}, () => undefined)
    const server = unboundServer(context)
    const stop = new AbortController()

    // Act
    const starting = acquireName(
      { server, address, componentVersion: HOST_VERSION, stop: stop.signal, pipe: { isOpen: true } },
      createConnection
    )

    stop.abort(new Error('the spec stopped it'))

    // Assert - the error comes after the stop and is emitted whatever the server's state: with no listener left for
    // it, it would be thrown from here as an error nothing caught. Once it came, no listener of the start is left.
    await assert.rejects(starting, { message: `Could not take ${address} over: the spec stopped it` })
    await drained()
    assert.equal(server.listenerCount('error'), 0)
    assert.equal(server.listening, false)
    assert.equal(holder.listening, true)
  })
})
