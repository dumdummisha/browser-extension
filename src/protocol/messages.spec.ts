import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ClientMessageSchema,
  ExtensionFrameSchema,
  HostFrameSchema,
  PROTOCOL_REVISION,
  RelayMessageSchema,
} from './messages.js'
import { FILE_CHUNK_BYTES, FILE_DOWNLOAD_MAX_PARTS, slackEventKey } from './slack.js'

const ACCOUNT = { teamId: 'T0EXAMPLE1', userId: 'U0EXAMPLE1' }
const FRAME = { type: 'message', channel: 'D0EXAMPLE1', ts: '1700000000.000100', text: 'hello' } as const
const EVENT = { type: 'event', id: slackEventKey(ACCOUNT, FRAME), account: ACCOUNT, frame: FRAME } as const
// A caller's deadline that has not passed (2100-01-01).
const DEADLINE = 4_102_444_800_000

describe('[protocol] Wire messages', () => {
  it('should take requests, cancels, listen and acks from a client', () => {
    // Arrange
    const messages = [
      { type: 'request', id: 7, method: 'slackCall', params: {}, deadline: DEADLINE },
      { type: 'cancel', id: 7 },
      { type: 'listen' },
      { type: 'ack', id: EVENT.id },
    ]

    // Act
    const parsed = messages.map((message) => ClientMessageSchema.parse(message))

    // Assert
    assert.deepEqual(parsed, messages)
  })

  it('should tell a reply with a result from a reply with an error', () => {
    // Act
    const result = RelayMessageSchema.parse({ type: 'reply', id: 3, result: { ok: true } })
    const failure = RelayMessageSchema.parse({ type: 'reply', id: 4, error: 'Tab 12 closed' })

    // Assert
    assert.deepEqual(result, { type: 'reply', id: 3, result: { ok: true } })
    assert.deepEqual(failure, { type: 'reply', id: 4, error: 'Tab 12 closed' })
  })

  it('should carry events only from the extension, never to it', () => {
    // Act
    const fromExtension = ExtensionFrameSchema.safeParse(EVENT)
    const toExtension = HostFrameSchema.safeParse(EVENT)

    // Assert
    assert.equal(fromExtension.success, true)
    assert.equal(toExtension.success, false)
  })

  it('should refuse a request with no deadline, and pass requests and cancels on to the extension', () => {
    // Arrange
    const request = { type: 'request', id: 7, method: 'slackCall', params: {}, deadline: DEADLINE }

    // Act
    const parsed = [
      ClientMessageSchema.safeParse({ type: 'request', id: 7, method: 'slackCall', params: {} }).success,
      HostFrameSchema.safeParse(request).success,
      HostFrameSchema.safeParse({ type: 'cancel', id: 7 }).success,
    ]

    // Assert
    assert.deepEqual(parsed, [false, true, true])
  })

  it('should name protocol revision 4, which has no tab methods and no parity in the status', () => {
    // Act + Assert
    assert.equal(PROTOCOL_REVISION, 4)
  })
})

describe('[protocol] Wire messages - download parts', () => {
  it('should carry a part only from the extension to a client, and its ack only from a client to the extension', () => {
    // Arrange
    const part = { type: 'reply-part', id: 7, index: 0, data: Buffer.from('made-up bytes').toString('base64') }
    const ack = { type: 'part-ack', id: 7, index: 0 }

    // Act
    const parsed = [
      ExtensionFrameSchema.safeParse(part).success,
      RelayMessageSchema.safeParse(part).success,
      ClientMessageSchema.safeParse(part).success,
      HostFrameSchema.safeParse(part).success,
      ClientMessageSchema.safeParse(ack).success,
      HostFrameSchema.safeParse(ack).success,
      ExtensionFrameSchema.safeParse(ack).success,
      RelayMessageSchema.safeParse(ack).success,
    ]

    // Assert
    assert.deepEqual(parsed, [true, true, false, false, true, true, false, false])
  })

  it('should bound a part index by the parts of the largest download, and its data by one part of base64', () => {
    // Arrange
    const part = (index: number, data: string): boolean =>
      RelayMessageSchema.safeParse({ type: 'reply-part', id: 7, index, data }).success

    const ack = (index: number): boolean => HostFrameSchema.safeParse({ type: 'part-ack', id: 7, index }).success
    const onePart = Buffer.alloc(FILE_CHUNK_BYTES).toString('base64')
    const overOnePart = Buffer.alloc(FILE_CHUNK_BYTES + 3).toString('base64')

    // Act
    const parts = [
      part(FILE_DOWNLOAD_MAX_PARTS - 1, onePart),
      part(FILE_DOWNLOAD_MAX_PARTS, onePart),
      part(-1, onePart),
      part(0.5, onePart),
      part(0, overOnePart),
      part(0, ''),
      part(0, 'not base64!'),
      part(0, 'AAA'),
    ]

    const acks = [ack(FILE_DOWNLOAD_MAX_PARTS - 1), ack(FILE_DOWNLOAD_MAX_PARTS), ack(-1)]

    // Assert
    assert.deepEqual(parts, [true, false, false, false, false, false, false, false])
    assert.deepEqual(acks, [true, false, false])
  })

  it('should keep a part ack apart from an event ack and refuse fields neither has', () => {
    // Act
    const parsed = [
      ClientMessageSchema.safeParse({ type: 'part-ack', id: 7, index: 0, extra: true }).success,
      ClientMessageSchema.safeParse({ type: 'part-ack', id: 7 }).success,
      ClientMessageSchema.safeParse({ type: 'ack', id: EVENT.id, index: 0 }).success,
    ]

    // Assert
    assert.deepEqual(parsed, [false, false, false])
  })
})
