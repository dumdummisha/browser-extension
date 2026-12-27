import { performance } from 'node:perf_hooks'
import { PassThrough } from 'node:stream'
import { startNativeHostRelay } from '../host/relay.js'
import { HOST_VERSION } from '../host/testing.js'
import { encodeLine } from '../protocol/framing.js'
import type { PeerEvent } from './peer-messages.js'

// A host's relay in a process of its own, started as native-host.ts starts it, for the takeover tests and probes: it
// listens on the pipe name its argument gives, its browser pipe is this process's stdin, its frames to the extension go
// nowhere, and it reports each takeover step on stdout (peer-messages.ts), with the time since it started the relay.
// A start that fails ends the process as it ends the host's.
const [name] = process.argv.slice(2)
if (name === undefined) {
  throw new Error('Usage: relay-peer.js <pipe name>')
}

const output = new PassThrough()
output.resume()

const start = performance.now()

const report = (event: PeerEvent): void => {
  process.stdout.write(encodeLine(event))
}

await startNativeHostRelay({
  input: process.stdin,
  output,
  socketPath: name,
  componentVersion: HOST_VERSION,
  takeoverDeadlineMs: null,
  onTakeoverStep: (step) => report({ event: 'step', step, ms: performance.now() - start }),
})
