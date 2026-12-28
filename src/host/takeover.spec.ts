import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection, type Socket } from 'node:net'
import { describe, it, type TestContext } from 'node:test'
import { createLineReader, encodeLine, HOST_MESSAGE_MAX_BYTES } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { askHolderToLetGo, type HolderAnswer } from './takeover.js'
import {
  createQueue,
  HOST_HELLO,
  HOST_VERSION,
  type IQueue,
  listenOn,
  NO_HOST_ON_WINDOWS,
  temporaryAddress,
} from './testing.js'

const TAKEOVER_HELLO = {
  type: 'hello',
  role: 'takeover',
  protocolRevision: PROTOCOL_REVISION,
  componentVersion: HOST_VERSION,
}

// The diagnostic the asking host sends a holder it cannot talk to, for a reason and what the holder's line said.
const askerDiagnostic = (
  reason: string,
  peer: Readonly<Record<string, unknown>>,
  recovery: string
): Readonly<Record<string, unknown>> => ({
  type: 'bridge-incompatible',
  reason,
  leg: 'host-client',
  local: { role: 'takeover', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION },
  peer,
  recovery,
})

interface IExchange {
  // The asking host's end of the connection, and how its exchange ended.
  readonly asker: Socket
  readonly answer: Promise<HolderAnswer>
  readonly stop: AbortController
  // The holder's end, which reads nothing until the spec says so.
  readonly holder: Socket
}

// One connection between a host that asks and a stand-in for the relay holding the address, whose end the spec holds.
const startExchange = async (context: TestContext): Promise<IExchange> => {
  const address = await temporaryAddress(context)
  const holders = createQueue<Socket>()

  await listenOn(context, address, {}, (socket) => {
    socket.on('error', () => undefined)
    holders.put(socket)
  })

  const asker = createConnection(address)
  context.after(() => asker.destroy())
  await once(asker, 'connect')
  const stop = new AbortController()

  return {
    asker,
    answer: askHolderToLetGo(asker, { role: 'takeover', componentVersion: HOST_VERSION }, stop.signal),
    stop,
    holder: await holders.next(),
  }
}

// The lines the holder's end is sent, from now on.
const linesTo = (holder: Socket): IQueue<unknown> => {
  const lines = createQueue<unknown>()
  holder.setEncoding('utf8')
  holder.on('data', createLineReader(lines.put))

  return lines
}

describe('[host] Takeover - asking the holder', { skip: NO_HOST_ON_WINDOWS }, () => {
  it('should send its hello and the takeover line, and keep its own side of the connection open', async (context) => {
    // Arrange
    const { asker, holder } = await startExchange(context)
    const lines = linesTo(holder)

    // Act
    holder.write(encodeLine(HOST_HELLO))
    const sent = [await lines.next(), await lines.next()]

    // Assert - the holder acts on the takeover line; an end would close a connection that has no half-close
    assert.deepEqual(sent, [TAKEOVER_HELLO, { type: 'takeover' }])
    assert.equal(asker.writableEnded, false)
  })

  it("should take the holder's cut after the lines as the holder letting go", async (context) => {
    // Arrange
    const { answer, holder } = await startExchange(context)
    const lines = linesTo(holder)
    holder.write(encodeLine(HOST_HELLO))
    await lines.next()
    await lines.next()

    // Act
    holder.destroy()

    // Assert
    assert.deepEqual(await answer, { kind: 'let-go' })
  })

  it("should drop the holder's extension-leg state, which says nothing about the takeover", async (context) => {
    // Arrange
    const { answer, holder } = await startExchange(context)
    const lines = linesTo(holder)
    holder.write(`${encodeLine(HOST_HELLO)}${encodeLine({ type: 'extension-leg', state: 'awaiting-hello' })}`)
    await lines.next()
    await lines.next()

    // Act
    holder.write(encodeLine({ type: 'extension-leg', state: 'ready' }))
    holder.destroy()

    // Assert
    assert.deepEqual(await answer, { kind: 'let-go' })
  })

  it("should answer that the holder refused when its diagnostic for this host's hello comes after the lines", async (context) => {
    // Arrange - the holder's own diagnostic, which it keeps the connection open after
    const { answer, holder } = await startExchange(context)
    const lines = linesTo(holder)
    holder.write(encodeLine(HOST_HELLO))
    await lines.next()

    const diagnostic = {
      type: 'bridge-incompatible',
      reason: 'revision-mismatch',
      leg: 'host-client',
      local: { role: 'host', protocolRevision: PROTOCOL_REVISION + 1, componentVersion: '9.9.9' },
      peer: { role: 'takeover', protocolRevision: PROTOCOL_REVISION, componentVersion: HOST_VERSION },
      recovery: 'restart-browser-and-app',
    }

    // Act
    holder.write(encodeLine(diagnostic))

    // Assert
    assert.deepEqual(await answer, { kind: 'refused', diagnostic })
  })

  it('should answer that the holder is unreadable when a line after the lines is no JSON', async (context) => {
    // Arrange
    const { answer, holder } = await startExchange(context)
    const lines = linesTo(holder)
    holder.write(encodeLine(HOST_HELLO))
    await lines.next()

    // Act
    holder.write('not json\n')
    const answered = await answer

    // Assert
    assert.ok(answered.kind === 'unreadable')
    assert.deepEqual([answered.isAsked, answered.found instanceof SyntaxError], [true, true])
  })
})

describe('[host] Takeover - a holder that cannot be read', { skip: NO_HOST_ON_WINDOWS }, () => {
  for (const [what, firstLine, reason, peer, recovery] of [
    ['is no hello', { type: 'extension-leg', state: 'ready' }, 'unexpected-frame', {}, 'versions-unchecked'],
    [
      'is a hello of another revision',
      { ...HOST_HELLO, protocolRevision: PROTOCOL_REVISION + 1 },
      'revision-mismatch',
      { role: 'host', protocolRevision: PROTOCOL_REVISION + 1, componentVersion: HOST_VERSION },
      'restart-browser-and-app',
    ],
    ['is a hello that does not read', { type: 'hello' }, 'malformed-hello', {}, 'versions-unchecked'],
  ] as const) {
    it(`should send nothing but its diagnostic to a holder whose first line ${what}, and ask for nothing`, async (context) => {
      // Arrange
      const { answer, holder } = await startExchange(context)
      const lines = linesTo(holder)
      const ended = once(holder, 'end')

      // Act
      holder.write(encodeLine(firstLine))
      const answered = await answer
      await ended

      // Assert - on a connection this short the diagnostic arrives before the cut, which is not promised of every one
      const diagnostic = askerDiagnostic(reason, peer, recovery)
      assert.deepEqual(answered, { kind: 'unreadable', isAsked: false, found: diagnostic })
      assert.deepEqual(await lines.next(), diagnostic)
      assert.equal(lines.size(), 0)
    })
  }

  it('should not wait for a holder of another revision that reads nothing to take its diagnostic', async (context) => {
    // Arrange - the diagnostic repeats the holder's version, here longer than a connection holds unread
    const { answer, holder } = await startExchange(context)
    const componentVersion = 'v'.repeat(HOST_MESSAGE_MAX_BYTES)

    // Act
    holder.write(encodeLine({ ...HOST_HELLO, protocolRevision: PROTOCOL_REVISION + 1, componentVersion }))
    const answered = await answer

    // Assert
    assert.deepEqual(answered, {
      kind: 'unreadable',
      isAsked: false,
      found: askerDiagnostic(
        'revision-mismatch',
        { role: 'host', protocolRevision: PROTOCOL_REVISION + 1, componentVersion },
        'restart-browser-and-app'
      ),
    })
  })

  for (const [what, text, failure] of [
    ['is no JSON', 'not json\n', SyntaxError],
    ['runs past the line limit', 'x'.repeat(2 * HOST_MESSAGE_MAX_BYTES + 1), RangeError],
  ] as const) {
    it(`should answer that the holder is unreadable when its first line ${what}, and send it nothing`, async (context) => {
      // Arrange
      const { answer, holder } = await startExchange(context)
      const lines = linesTo(holder)
      const ended = once(holder, 'end')

      // Act
      holder.write(text)
      const answered = await answer
      await ended

      // Assert
      assert.ok(answered.kind === 'unreadable')
      assert.deepEqual([answered.isAsked, answered.found instanceof failure], [false, true])
      assert.equal(lines.size(), 0)
    })
  }

  it('should answer that the holder cut the connection when it closes before a whole first line', async (context) => {
    // Arrange
    const { answer, holder } = await startExchange(context)

    // Act - the start of a hello, and no line break
    holder.end('{"type":"hello"')

    // Assert
    assert.deepEqual(await answer, { kind: 'cut-before-hello', failure: undefined })
  })
})

describe('[host] Takeover - stop', { skip: NO_HOST_ON_WINDOWS }, () => {
  it('should answer that it was stopped before it asked, having sent the holder nothing', async (context) => {
    // Arrange - a holder that says nothing
    const { answer, holder, stop } = await startExchange(context)
    const lines = linesTo(holder)
    const ended = once(holder, 'end')

    // Act
    stop.abort(new Error('the spec stopped it'))
    const answered = await answer
    await ended

    // Assert
    assert.deepEqual(answered, { kind: 'stopped', isAsked: false })
    assert.equal(lines.size(), 0)
  })

  it('should answer that it was stopped after it asked, once the lines went out', async (context) => {
    // Arrange - a holder that greets and then neither answers nor lets go
    const { answer, holder, stop } = await startExchange(context)
    const lines = linesTo(holder)
    holder.write(encodeLine(HOST_HELLO))
    await lines.next()
    await lines.next()

    // Act
    stop.abort(new Error('the spec stopped it'))

    // Assert
    assert.deepEqual(await answer, { kind: 'stopped', isAsked: true })
  })
})
