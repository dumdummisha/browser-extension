import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { performance } from 'node:perf_hooks'
import { Worker } from 'node:worker_threads'
import { createLineReader, encodeLine } from '../protocol/framing.js'
import { type PeerCommand, PeerCommandSchema, type PeerEvent } from './peer-messages.js'

// A process the pipe probes start, on Node or on Electron run as Node, that listens on, connects to and writes on
// Windows named pipes as its commands say (peer-messages.ts). Separate peers stand for a host holding a pipe name, a
// host taking the name over and their clients, so that each holds its pipe handles in a process of its own, as they do
// in use. The peer exits when its stdin ends.

const RELEASE_WORKER = new URL('peer-release.js', import.meta.url)

const accepted: Socket[] = []
const connections = new Map<string, Socket>()
const listener: { server: Server | null } = { server: null }

const report = (event: PeerEvent): void => {
  process.stdout.write(encodeLine(event))
}

const outcomeOf = (error: Error): string =>
  'code' in error && typeof error.code === 'string' ? error.code : error.message

const millisecondsSince = (start: number): number => performance.now() - start

// Accepted connections are destroyed by the holder in the probes, so a failed read or write on one is expected and
// reported by nothing but its absence from what the peer receives.
const listen = (name: string): void => {
  const server = createServer((socket) => {
    const index = accepted.length
    accepted.push(socket)
    socket.setEncoding('utf8')
    socket.on('error', () => undefined)
    socket.on('data', (text: string) => report({ event: 'received', index, text }))
    socket.on('close', () => report({ event: 'closed', index }))
    report({ event: 'accepted', index })
  })

  listener.server = server
  const start = performance.now()
  server.once('error', (error) => report({ event: 'listen', outcome: outcomeOf(error), ms: millisecondsSince(start) }))
  server.listen(name, () => report({ event: 'listen', outcome: 'listening', ms: millisecondsSince(start) }))
}

const destroyAll = (): void => {
  listener.server?.close()

  for (const socket of accepted) {
    socket.destroy()
  }

  report({ event: 'destroyed', count: accepted.length })
}

// A connection that does not read is half-open, so the end of its holder's side leaves its handle open: it stands for
// a client that holds the old holder's pipe without reading to its end.
const connect = ({ id, name, isReading, isListeningOnCut }: Extract<PeerCommand, { op: 'connect' }>): void => {
  const start = performance.now()
  const socket = createConnection({ path: name, allowHalfOpen: !isReading })
  const state = { isConnected: false }
  connections.set(id, socket)
  report({ event: 'connect-issued', id })

  socket.once('connect', () => {
    state.isConnected = true
    report({ event: 'connect', id, outcome: 'connected', ms: millisecondsSince(start) })
  })

  socket.on('error', (error) => {
    if (!state.isConnected) {
      report({ event: 'connect', id, outcome: outcomeOf(error), ms: millisecondsSince(start) })
    }
  })

  socket.once('close', () => {
    if (isListeningOnCut) {
      listen(name)
    }

    report({ event: 'cut', id })
  })

  if (isReading) {
    socket.resume()
  } else {
    socket.pause()
  }
}

const write = ({ id, text }: Extract<PeerCommand, { op: 'write' }>): void => {
  const socket = connections.get(id)
  if (socket === undefined) {
    throw new Error(`The peer holds no connection ${id}`)
  }

  socket.write(`${text}\n`, (error) => {
    report({ event: 'written', id, outcome: error instanceof Error ? outcomeOf(error) : 'written' })
  })
}

// The main thread waits on a shared flag that a worker sets once the release pipe's connection closes (peer-release.ts),
// so nothing of this peer's event loop runs meanwhile.
const block = (release: string): void => {
  const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const worker = new Worker(RELEASE_WORKER, { workerData: { flag, release } })
  Atomics.wait(flag, 0, 0)
  worker.unref()
  report({ event: 'released' })
}

const run = (command: PeerCommand): void => {
  switch (command.op) {
    case 'versions':
      report({
        event: 'versions',
        node: process.versions.node,
        uv: process.versions.uv,
        electron: process.versions.electron ?? null,
      })
      return
    case 'listen':
      listen(command.name)
      return
    case 'close-listener':
      listener.server?.close()
      report({ event: 'listener-closed' })
      return
    case 'destroy-all':
      destroyAll()
      return
    case 'connect':
      connect(command)
      return
    case 'write':
      write(command)
      return
    case 'block':
      block(command.release)
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on(
  'data',
  createLineReader((raw) => run(PeerCommandSchema.parse(raw)))
)
process.stdin.on('end', () => process.exit(0))
