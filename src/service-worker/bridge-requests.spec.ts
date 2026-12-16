import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  answerRequest,
  type BridgeRequest,
  type IAbandonment,
  type IPartChannel,
  PartCredit,
  type RequestHandler,
  throwIfAbandoned,
} from './bridge-requests.js'
import { EARLIER, LATER, settled } from './testing.js'

const request = (id: number, method: string): BridgeRequest => ({
  type: 'request',
  id,
  method,
  params: {},
  deadline: LATER,
})

const { signal } = new AbortController()

// A request's part channel that no test here sends on.
const PARTS: IPartChannel = {
  send: () => assert.fail('A part was sent'),
  credit: () => Promise.reject(new Error('No credit is waited for here')),
}

// Whether the promise settled once everything that could move on did.
const isSettled = async (promise: Promise<unknown>): Promise<boolean> => {
  let hasSettled = false
  promise.then(
    () => {
      hasSettled = true
    },
    () => {
      hasSettled = true
    }
  )

  await settled()

  return hasSettled
}

describe('[service-worker] Bridge requests - answers', () => {
  it('should answer a handler that throws or rejects with its error and still answer the Slack call after it', async () => {
    // Arrange
    const handlers: Record<string, RequestHandler> = {
      slackCall: () => ({ ok: true }),
      slackUploadPrepare: () => {
        throw new Error('The chunks pushed for upload u1 do not add up to 10 bytes')
      },
      slackDownload: () => Promise.reject(new Error('Slack refused the file (HTTP 403)')),
    }

    // Act
    const replies = await Promise.all([
      answerRequest(handlers, request(1, 'slackUploadPrepare'), signal, PARTS),
      answerRequest(handlers, request(2, 'slackDownload'), signal, PARTS),
      answerRequest(handlers, request(3, 'slackCall'), signal, PARTS),
    ])

    // Assert
    assert.deepEqual(replies, [
      { type: 'reply', id: 1, error: 'The chunks pushed for upload u1 do not add up to 10 bytes' },
      { type: 'reply', id: 2, error: 'Slack refused the file (HTTP 403)' },
      { type: 'reply', id: 3, result: { ok: true } },
    ])
  })

  it('should answer a method it does not know, an inherited name included, with an error', async () => {
    // Arrange
    const handlers: Record<string, RequestHandler> = { slackCall: () => ({ ok: true }) }

    // Act
    const replies = await Promise.all([
      answerRequest(handlers, request(1, 'reload'), signal, PARTS),
      answerRequest(handlers, request(2, 'toString'), signal, PARTS),
    ])

    // Assert
    assert.deepEqual(replies, [
      { type: 'reply', id: 1, error: 'This extension does not know reload; it is older than its client. Reload it.' },
      { type: 'reply', id: 2, error: 'This extension does not know toString; it is older than its client. Reload it.' },
    ])
  })
})

describe('[service-worker] Bridge requests - callers that gave up', () => {
  it("should hand a handler the request's deadline and the signal that aborts once its caller cancels", async () => {
    // Arrange
    const controller = new AbortController()
    const seen: IAbandonment[] = []

    const handlers: Record<string, RequestHandler> = {
      slackCall: (_params, abandonment, parts) => {
        seen.push(abandonment)
        assert.equal(parts, PARTS)

        return { ok: true }
      },
    }

    // Act
    await answerRequest(handlers, request(1, 'slackCall'), controller.signal, PARTS)
    controller.abort()

    // Assert
    assert.deepEqual(
      seen.map(({ deadline, signal: aborts }) => [deadline, aborts.aborted]),
      [[LATER, true]]
    )
  })

  it('should stop a request whose caller cancelled it or whose deadline passed, and let any other go on', () => {
    // Arrange
    const cancelled = new AbortController()
    cancelled.abort()

    const abandonments: IAbandonment[] = [
      { deadline: LATER, signal: cancelled.signal },
      { deadline: EARLIER, signal },
      { deadline: LATER, signal },
    ]

    // Act
    const stopped = abandonments.map((abandonment) => {
      try {
        throwIfAbandoned(abandonment)

        return false
      } catch {
        return true
      }
    })

    // Assert
    assert.deepEqual(stopped, [true, true, false])
  })
})

describe('[service-worker] Bridge requests - part credit', () => {
  it('should grant a wait only on the ack of its own index, and nothing on a stale, wrong or repeated ack', async () => {
    // Arrange
    const credit = new PartCredit()
    const first = credit.wait(0, signal)
    credit.grant(1)
    const isFirstEarly = await isSettled(first)
    credit.grant(0)
    await first

    // Act - the repeated and the stale ack come after the next wait is installed
    const second = credit.wait(1, signal)
    credit.grant(0)
    credit.grant(2)
    const isSecondEarly = await isSettled(second)
    credit.grant(1)
    credit.grant(1)

    // Assert
    assert.deepEqual([isFirstEarly, isSecondEarly, await isSettled(second)], [false, false, true])
  })

  it('should refuse at once a wait whose signal already aborted, with its reason, installing nothing', async (context) => {
    // Arrange
    const credit = new PartCredit()
    const controller = new AbortController()
    controller.abort('the deadline passed')
    const added = context.mock.method(controller.signal, 'addEventListener')

    // Act
    const refused = credit.wait(0, controller.signal)

    // Assert
    await assert.rejects(refused, (reason) => reason === 'the deadline passed')
    assert.equal(added.mock.callCount(), 0)
    const next = credit.wait(0, signal)
    credit.grant(0)
    await next
  })

  it('should remove its abort listener once the ack granted the wait, so a later abort reaches nothing', async (context) => {
    // Arrange
    const credit = new PartCredit()
    const controller = new AbortController()
    const added = context.mock.method(controller.signal, 'addEventListener')
    const removed = context.mock.method(controller.signal, 'removeEventListener')
    const granted = credit.wait(0, controller.signal)

    // Act
    credit.grant(0)
    await granted
    controller.abort('the caller gave up')

    // Assert
    const [onAbort] = added.mock.calls.map(({ arguments: [type, listener] }) => [type, listener])
    assert.deepEqual(
      removed.mock.calls.map(({ arguments: [type, listener] }) => [type, listener]),
      [onAbort]
    )

    const next = credit.wait(1, signal)
    credit.grant(1)
    await next
  })

  it('should reject a wait with the reason its signal aborts with, and free the slot for the next wait', async () => {
    // Arrange
    const credit = new PartCredit()
    const controller = new AbortController()
    const waiting = credit.wait(0, controller.signal)

    // Act
    controller.abort('the deadline passed')

    // Assert
    await assert.rejects(waiting, (reason) => reason === 'the deadline passed')
    credit.grant(0)
    const next = credit.wait(1, signal)
    credit.grant(1)
    await next
  })

  it('should refuse a second wait while one is installed, leaving the first in place', async () => {
    // Arrange
    const credit = new PartCredit()
    const first = credit.wait(0, signal)

    // Act
    const second = credit.wait(1, signal)

    // Assert
    await assert.rejects(second, { message: 'Part 1 waited for credit while part 0 still did' })
    credit.grant(0)
    await first
  })
})
