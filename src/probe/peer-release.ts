import { createConnection } from 'node:net'
import { workerData } from 'node:worker_threads'
import { z } from 'zod'

// The worker of a blocked peer (pipe-peer.ts block): it connects to the release pipe the probe listens on, which tells
// the probe the peer is blocked, and wakes the peer's main thread when that connection closes, however it closes.
const { flag, release } = z.object({ flag: z.instanceof(Int32Array), release: z.string() }).parse(workerData)
const control = createConnection(release)

control.on('error', () => undefined)

control.once('close', () => {
  Atomics.store(flag, 0, 1)
  Atomics.notify(flag, 0)
})

control.resume()
