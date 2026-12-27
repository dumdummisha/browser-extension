import { z } from 'zod'
import { TAKEOVER_STEPS } from '../host/relay.js'

// What the pipe probes tell a peer process (pipe-peer.ts) to do, one JSON line each on its stdin, and what it reports
// on its stdout, one JSON line per event. An outcome is what the operation reached (listening, connected, written) or
// the error code it failed with; ms is the time from the call that started the operation to that outcome.

export const PeerCommandSchema = z.discriminatedUnion('op', [
  // Report the runtime's versions.
  z.object({ op: z.literal('versions') }),
  // Listen on name. Each connection the peer accepts is reported, and so is each line it receives on one.
  z.object({ op: z.literal('listen'), name: z.string() }),
  // Close the listener and keep every accepted connection open.
  z.object({ op: z.literal('close-listener') }),
  // Close the listener, then destroy the accepted connections in the order they came.
  z.object({ op: z.literal('destroy-all') }),
  // Connect to name as the connection id. A reading connection sees its end; one that does not read only holds its
  // handle. With isListeningOnCut, the peer listens on name in the same tick in which the connection closes.
  z.object({
    op: z.literal('connect'),
    id: z.string(),
    name: z.string(),
    isReading: z.boolean(),
    isListeningOnCut: z.boolean(),
  }),
  // Write text and a line feed on the connection id.
  z.object({ op: z.literal('write'), id: z.string(), text: z.string() }),
  // Stop the peer's event loop until its connection to the release pipe closes, so that connections arriving meanwhile
  // wait unaccepted.
  z.object({ op: z.literal('block'), release: z.string() }),
])

export type PeerCommand = z.infer<typeof PeerCommandSchema>

export const PeerEventSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('versions'), node: z.string(), uv: z.string(), electron: z.string().nullable() }),
  z.object({ event: z.literal('listen'), outcome: z.string(), ms: z.number() }),
  z.object({ event: z.literal('accepted'), index: z.number() }),
  z.object({ event: z.literal('received'), index: z.number(), text: z.string() }),
  // An accepted connection closed, by either end.
  z.object({ event: z.literal('closed'), index: z.number() }),
  z.object({ event: z.literal('listener-closed') }),
  z.object({ event: z.literal('destroyed'), count: z.number() }),
  // The connect call returned: the open of the pipe was tried, and its outcome follows as connect.
  z.object({ event: z.literal('connect-issued'), id: z.string() }),
  z.object({ event: z.literal('connect'), id: z.string(), outcome: z.string(), ms: z.number() }),
  z.object({ event: z.literal('cut'), id: z.string() }),
  z.object({ event: z.literal('written'), id: z.string(), outcome: z.string() }),
  z.object({ event: z.literal('released') }),
  // A relay peer's takeover step (relay.ts TakeoverStep), ms after the peer started its relay.
  z.object({ event: z.literal('step'), step: z.enum(TAKEOVER_STEPS), ms: z.number() }),
])

export type PeerEvent = z.infer<typeof PeerEventSchema>
