import assert from 'node:assert/strict'
import { createConnection, type Socket } from 'node:net'
import { describe, it } from 'node:test'
import { createQueue, holdAddress, temporaryAddress } from './testing.js'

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
    context.after(() => peer.destroy())
    const end = await held.next()

    // Act - the connection closes at the holder, and its peer never ended its side
    end.destroy()
    await holder.cuts.next()

    // Assert
    assert.equal(holder.ends.size(), 0)
  })
})
