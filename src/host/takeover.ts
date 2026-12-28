import type { Socket } from 'node:net'
import { createLineReader, encodeLine, HOST_MESSAGE_MAX_BYTES } from '../protocol/framing.js'
import { type IHandshakeEnd, readHello } from '../protocol/handshake.js'
import {
  type BridgeIncompatible,
  BridgeIncompatibleSchema,
  type ClientHello,
  HostHelloSchema,
  PROTOCOL_REVISION,
  type Takeover,
} from '../protocol/messages.js'

// How the exchange with the relay holding the bridge's address ended, for the host that asked it to let go.
export type HolderAnswer =
  // The holder cut the connection after the takeover lines went out: it let go.
  | { readonly kind: 'let-go' }
  // The connection closed before the holder's whole first line came; failure is the connection's error, if it had one.
  | { readonly kind: 'cut-before-hello'; readonly failure: Error | undefined }
  // The holder refused this host's hello with its diagnostic, after the takeover lines went out.
  | { readonly kind: 'refused'; readonly diagnostic: BridgeIncompatible }
  // The holder sent what this host cannot read. found is the diagnostic this host made of a first line that is no hello
  // of its revision, or the reader's error for a line that is no JSON or runs past the limit. isAsked says whether the
  // takeover lines had gone out before.
  | { readonly kind: 'unreadable'; readonly isAsked: boolean; readonly found: BridgeIncompatible | Error }
  // stop fired; isAsked says whether the takeover lines had gone out before, after which the holder may let go anyway.
  | { readonly kind: 'stopped'; readonly isAsked: boolean }

// The longest line a host takes on its socket leg, in characters, from a client or from the relay it takes over from:
// twice the largest frame the extension takes, since a request that fits is about as long as its frame. A longer line
// closes the connection before the line ends, so no peer can make a host hold an endless line; whether a message fits
// the extension is checked on its frame.
export const HOST_LINE_MAX_LENGTH = 2 * HOST_MESSAGE_MAX_BYTES

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// How a takeover ends when stop fires: its deadline passed or the browser's pipe ended, as stop's reason says.
export const takeoverStopped = (address: string, stop: AbortSignal): Error =>
  new Error(`Could not take ${address} over: ${errorMessage(stop.reason)}`)

// Asks the relay holding the address to let go, over a connection to it, as a host taking the address over
// (messages.ts takeover), and resolves with how that ended once the connection closed. The holder's hello must agree
// before takeover goes out; a holder of another revision, or one whose hello does not read, is sent the diagnostic and
// keeps the address, since the browser-restart recovery is what ends a host this one cannot talk to. A holder that
// refuses this host's hello sends its diagnostic before it ends the connection. Either refusal closes the connection at
// once, whether or not the holder ends its side. The holder's extension-leg state, which follows its hello, says
// nothing about the takeover and is dropped. stop ends the exchange from outside (its deadline passed, or the browser's
// pipe ended): the connection is destroyed.
export const askHolderToLetGo = (holder: Socket, local: IHandshakeEnd, stop: AbortSignal): Promise<HolderAnswer> =>
  new Promise((resolve) => {
    // decided: how the exchange ended, once this host knows; the first answer stands. failure: the connection's error.
    const exchange: { isAsked: boolean; decided: HolderAnswer | null; failure?: Error } = {
      isAsked: false,
      decided: null,
    }

    const decide = (answer: HolderAnswer): void => {
      exchange.decided ??= answer
    }

    const onStop = (): void => {
      decide({ kind: 'stopped', isAsked: exchange.isAsked })
      holder.destroy()
    }

    const readLines = createLineReader((raw) => {
      if (exchange.isAsked) {
        const diagnostic = BridgeIncompatibleSchema.safeParse(raw)
        if (diagnostic.success && diagnostic.data.leg === 'host-client') {
          decide({ kind: 'refused', diagnostic: diagnostic.data })
          holder.destroy()
        }

        return
      }

      if (exchange.decided !== null) {
        return
      }

      const reading = readHello(raw, HostHelloSchema, local, 'host-client')
      if (reading.kind === 'incompatible') {
        decide({ kind: 'unreadable', isAsked: false, found: reading.diagnostic })
        holder.end(encodeLine(reading.diagnostic), () => holder.destroy())
        return
      }

      const hello: ClientHello = {
        type: 'hello',
        role: 'takeover',
        protocolRevision: PROTOCOL_REVISION,
        componentVersion: local.componentVersion,
      }

      exchange.isAsked = true
      holder.end(`${encodeLine(hello)}${encodeLine({ type: 'takeover' } satisfies Takeover)}`)
    }, HOST_LINE_MAX_LENGTH)

    holder.setEncoding('utf8')

    holder.on('data', (chunk: string) => {
      try {
        readLines(chunk)
      } catch (error) {
        const found = error instanceof Error ? error : new Error(String(error))
        decide({ kind: 'unreadable', isAsked: exchange.isAsked, found })
        holder.destroy(found)
      }
    })

    holder.on('error', (error) => {
      exchange.failure = error
    })

    holder.once('close', () => {
      stop.removeEventListener('abort', onStop)
      const cut: HolderAnswer = exchange.isAsked
        ? { kind: 'let-go' }
        : { kind: 'cut-before-hello', failure: exchange.failure }

      resolve(exchange.decided ?? cut)
    })

    if (stop.aborted) {
      onStop()
    } else {
      stop.addEventListener('abort', onStop, { once: true })
    }
  })
