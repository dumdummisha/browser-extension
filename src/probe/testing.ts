import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import type { Socket } from 'node:net'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { listenOn } from '../host/testing.js'
import { createLineReader, encodeLine } from '../protocol/framing.js'
import { type PeerCommand, type PeerEvent, PeerEventSchema } from './peer-messages.js'

// Spec helpers for the Windows pipe probes: the runtimes a peer runs on, peer processes (pipe-peer.ts) the test drives,
// a pipe name of the test's own, and the release pipe that ends a blocked peer's block.

// Windows named pipes are what the probes measure; anywhere else a pipe name names no pipe.
export const WINDOWS_ONLY = process.platform === 'win32' ? false : 'it measures Windows named pipes'

const PEER_SCRIPT = fileURLToPath(new URL('pipe-peer.js', import.meta.url))
// libuv reads this variable for the number of pending instances a listener keeps; without it, the default is four.
const PENDING_INSTANCES_VARIABLE = 'NODE_PENDING_PIPE_INSTANCES'

const packageRequire = createRequire(import.meta.url)

type EventOf<TKind extends PeerEvent['event']> = Extract<PeerEvent, { event: TKind }>

export interface IRuntime {
  readonly name: string
  // Its executable and environment, resolved when a peer starts rather than when a spec loads.
  readonly launch: () => { readonly executable: string; readonly env: NodeJS.ProcessEnv }
  // The Electron version its processes name, or null for Node.
  readonly electron: () => string | null
}

export interface IPeer {
  readonly send: (command: PeerCommand) => void
  // The first event of this kind that matches and that no earlier take claimed, waiting for it to come; it rejects
  // once the peer exited without it.
  readonly take: <TKind extends PeerEvent['event']>(
    kind: TKind,
    isMatch?: (event: EventOf<TKind>) => boolean
  ) => Promise<EventOf<TKind>>
  // Ends the peer's process at once, as a crash would, and resolves once it exited.
  readonly kill: () => Promise<void>
}

export interface IReleasePipe {
  readonly name: string
  // Resolves once the blocked peer's worker connected, so the peer's event loop stands still.
  readonly held: Promise<void>
  readonly release: () => void
}

interface IWaiter {
  readonly matches: (event: PeerEvent) => boolean
  readonly resolve: (event: PeerEvent) => void
  readonly reject: (error: Error) => void
}

// Every peer gets libuv's default number of pending instances, whatever the test's own environment says. Windows
// variable names ignore case.
const peerEnvironment = (added: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== PENDING_INSTANCES_VARIABLE)
  ),
  ...added,
})

export const NODE_RUNTIME: IRuntime = {
  name: 'Node',
  launch: () => ({ executable: process.execPath, env: peerEnvironment({}) }),
  electron: () => null,
}

// The Electron this package's development dependency pins, run as Node. Requiring the package names its binary, and
// downloads it first when the install left it out (pnpm-workspace.yaml).
export const ELECTRON_RUNTIME: IRuntime = {
  name: 'Electron as Node',
  launch: () => ({
    executable: z.string().parse(packageRequire('electron')),
    env: peerEnvironment({ ELECTRON_RUN_AS_NODE: '1' }),
  }),
  electron: () => z.object({ version: z.string() }).parse(packageRequire('electron/package.json')).version,
}

// A pipe name no other test uses.
export const pipeName = (): string => `\\\\.\\pipe\\misha-browser-probe-${randomUUID()}`

const isOfKind = <TKind extends PeerEvent['event']>(event: PeerEvent, kind: TKind): event is EventOf<TKind> =>
  event.event === kind

// A peer on runtime, ended when the test ends if it still runs.
export const startPeer = (context: TestContext, runtime: IRuntime): IPeer => {
  const { executable, env } = runtime.launch()
  const child = spawn(executable, [PEER_SCRIPT], { env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  const exited = once(child, 'close')
  const unclaimed: PeerEvent[] = []
  const waiters: IWaiter[] = []
  const state: { ended: Error | null } = { ended: null }

  const kill = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
    }

    await exited
  }

  context.after(kill)

  const deliver = (event: PeerEvent): void => {
    const index = waiters.findIndex((waiter) => waiter.matches(event))
    const waiter = waiters[index]
    if (waiter === undefined) {
      unclaimed.push(event)
      return
    }

    waiters.splice(index, 1)
    waiter.resolve(event)
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on(
    'data',
    createLineReader((raw) => deliver(PeerEventSchema.parse(raw)))
  )

  child.once('close', (code, signal) => {
    state.ended = new Error(`The peer on ${runtime.name} exited (code ${code}, signal ${signal})`)

    for (const waiter of waiters.splice(0)) {
      waiter.reject(state.ended)
    }
  })

  const take = <TKind extends PeerEvent['event']>(
    kind: TKind,
    isMatch: (event: EventOf<TKind>) => boolean = () => true
  ): Promise<EventOf<TKind>> => {
    const matches = (event: PeerEvent): event is EventOf<TKind> => isOfKind(event, kind) && isMatch(event)
    const index = unclaimed.findIndex(matches)
    const found = unclaimed[index]

    if (found !== undefined && matches(found)) {
      unclaimed.splice(index, 1)
      return Promise.resolve(found)
    }

    if (state.ended !== null) {
      return Promise.reject(state.ended)
    }

    return new Promise((resolve, reject) => {
      const resolveMatch = (event: PeerEvent): void => {
        if (matches(event)) {
          resolve(event)
        }
      }

      waiters.push({ matches, resolve: resolveMatch, reject })
    })
  }

  const send = (command: PeerCommand): void => {
    child.stdin.write(encodeLine(command))
  }

  return { send, take, kill }
}

// The pipe a blocked peer's worker connects to (peer-release.ts); release cuts that connection, which ends the block.
export const releasePipe = async (context: TestContext): Promise<IReleasePipe> => {
  const name = pipeName()
  const connections: Socket[] = []
  const server = await listenOn(context, name, {}, (socket) => connections.push(socket))
  const held = once(server, 'connection').then(() => undefined)

  return {
    name,
    held,
    release: () => {
      for (const socket of connections) {
        socket.destroy()
      }
    },
  }
}
