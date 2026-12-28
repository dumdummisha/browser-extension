import assert from 'node:assert/strict'
import { createConnection, type Socket } from 'node:net'
import { describe, it } from 'node:test'
import { atEnd, createQueue, drained, holdAddress, temporaryAddress } from './testing.js'

// The spec helpers whose own behaviour decides what a spec that waits on them has seen.

describe('[host] Spec helpers - a stand-in holder', () => {
  it('should count a connection that closed with no end of its peer as cut, and not as ended', async (context) => {
    // Arrange - a connection to the holder, and the holder's own end of it
    const address = await temporaryAddress(context)
    const holder = await holdAddress(context, address, null)
    const held = createQueue<Socket>()
    holder.server.on('connection', held.put)
    const peer = createConnection(address)
    peer.on('error', () => undefined)
    atEnd(context, () => peer.destroy())
    const end = await held.next()

    // Act - the connection closes at the holder, and its peer never ended its side
    end.destroy()
    await holder.cuts.next()

    // Assert
    assert.equal(holder.ends.size(), 0)
  })
})

describe("[host] Spec helpers - a test's cleanup", () => {
  it('should run every step in the order they were registered when some fail, write out what failed and then fail with it', async () => {
    // Arrange - a stand-in for a test, which keeps the hooks and the diagnostics it is given
    const hooks: (() => Promise<void>)[] = []
    const written: string[] = []
    const ran: string[] = []
    const [thrown, rejected] = [new Error('the first step failed'), new Error('the third step failed')]

    const test = {
      after: (hook: () => Promise<void>): void => {
        hooks.push(hook)
      },
      diagnostic: (message: string): void => {
        written.push(message)
      },
    }

    atEnd(test, () => {
      ran.push('first')
      throw thrown
    })

    atEnd(test, async () => {
      await drained()
      ran.push('second')
    })

    atEnd(test, async () => {
      await drained()
      ran.push('third')
      throw rejected
    })

    // Act - the one hook the three steps share
    const [hook, ...others] = hooks
    assert.ok(hook !== undefined && others.length === 0)
    const ended = hook()

    // Assert - the diagnostics are what shows the failures when the runner drops the hook's own error
    await assert.rejects(ended, (error) => {
      assert.ok(error instanceof AggregateError)
      assert.deepEqual(error.errors, [thrown, rejected])

      return true
    })

    assert.deepEqual(ran, ['first', 'second', 'third'])
    assert.deepEqual(written, [
      'A cleanup of the test threw: the first step failed',
      'A cleanup of the test threw: the third step failed',
    ])
  })
})
