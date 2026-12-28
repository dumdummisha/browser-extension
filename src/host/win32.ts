import { createConnection, type Server, type Socket } from 'node:net'
import { incompatibilityMessage } from '../protocol/handshake.js'
import type { IAcquisition, IHostPlatform, IInstallTarget } from './platform.js'
import { HOST_SCRIPT } from './registration.js'
import { askHolderToLetGo, type HolderAnswer, takeoverStopped } from './takeover.js'
import {
  accountHome,
  type IRegistrationPlace,
  launcherTextFor,
  registerHost,
  removeRegistration,
  systemProgram,
} from './win32-registration.js'

// The Windows side of the native host (platform.ts). The bridge's address is one named pipe per user, and the name is
// handed from host to host: a host tries to listen first, and a successful bind is the only decision of who owns the
// name. Windows refuses the bind while the holder has any end of the name open, its listener or an accepted
// connection, and grants it the moment the holder closed them all, so no file, lock or second name is needed. The
// host's registration, its launcher and its removal are in win32-registration.ts; this module gives them the one
// place the two entries work in.

// The key under which Chrome reads the registrations of native messaging hosts for the user a process runs as.
export const REGISTRY_ROOT = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts'

// Connects to the host that holds the name. A spec supplies its own to show what the acquisition does with a connect
// that fails or completes late, which a real name gives only at moments nothing can arrange.
export type ConnectToHolder = (address: string) => Socket

// How a start ends when stop fires. After a holder was asked to let go, the lines may sit in a buffer and the holder may
// still act on them, so the message claims neither that the name is free nor that it is kept.
const startStopped = (address: string, stop: AbortSignal, isAsked: boolean): Error =>
  isAsked
    ? new Error(`${takeoverStopped(address, stop).message}, after its holder was asked to let go`)
    : takeoverStopped(address, stop)

// Tries to bind the server at the name: true once it listens, false when another host holds the name. Any other
// failure of the bind ends the start. stop ends the try at once: the server is closed, which undoes a bind that had
// completed, and listening is not waited for, since a closed server never emits it.
//
// The bind's result may be on its way when stop fires. A bind that failed has queued its error, and that error is
// emitted whatever happens to the server meanwhile; with no listener it would be thrown as an error nothing caught.
// So after a stop the error's listener stays until the server has closed, which it reports after either result, and
// what the listener then does with the error changes nothing: the start has ended as stopped.
const listensAt = (server: Server, address: string, stop: AbortSignal, stopped: () => Error): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const detach = (): void => {
      stop.removeEventListener('abort', onStop)
      server.off('listening', onListening)
      server.off('error', onError)
      server.off('close', detach)
    }

    const onStop = (): void => {
      server.off('listening', onListening)
      server.once('close', detach)
      server.close()
      reject(stopped())
    }

    const onListening = (): void => {
      detach()
      resolve(true)
    }

    const onError = (error: NodeJS.ErrnoException): void => {
      detach()

      if (error.code === 'EADDRINUSE') {
        resolve(false)
      } else {
        reject(error)
      }
    }

    if (stop.aborted) {
      reject(stopped())
      return
    }

    stop.addEventListener('abort', onStop, { once: true })
    server.once('listening', onListening)
    server.once('error', onError)
    server.listen(address)
  })

// Connects to the host that holds the name: the connection, or null when nothing holds the name any more, which
// returns this host to the bind. Any other failure of the connect ends the start, the ETIMEDOUT that a wait for a busy
// name ends with included. stop destroys the connection, and a connect that completes later goes no further: the
// exchange with the holder starts only from the connect event this waits for.
const connectedTo = (
  connect: ConnectToHolder,
  address: string,
  stop: AbortSignal,
  stopped: () => Error
): Promise<Socket | null> =>
  new Promise((resolve, reject) => {
    const holder = connect(address)
    const dial = { isSettled: false }

    const settle = (): void => {
      dial.isSettled = true
      stop.removeEventListener('abort', onStop)
      holder.off('connect', onConnect)
    }

    const onStop = (): void => {
      settle()
      holder.destroy()
      reject(stopped())
    }

    const onConnect = (): void => {
      settle()
      resolve(holder)
    }

    // The listener stays for the connection's life, so an error after the dial is settled is never unhandled.
    holder.on('error', (error: NodeJS.ErrnoException) => {
      if (dial.isSettled) {
        return
      }

      settle()

      if (error.code === 'ENOENT') {
        resolve(null)
      } else {
        reject(error)
      }
    })

    holder.once('connect', onConnect)
    stop.addEventListener('abort', onStop, { once: true })

    if (stop.aborted) {
      onStop()
    }
  })

// Whether the takeover lines went out in the exchange that ended with answer.
const hasAsked = (answer: HolderAnswer): boolean =>
  answer.kind === 'let-go' ||
  answer.kind === 'refused' ||
  ((answer.kind === 'unreadable' || answer.kind === 'stopped') && answer.isAsked)

// What the holder's answer means for the start. Only the holder's cut returns this host to the bind; a line it cannot
// read and a refusal end the start, so a holder that stays up and talks nonsense gets one connection per start.
const endUnlessCut = (answer: HolderAnswer, address: string, stopped: () => Error): void => {
  switch (answer.kind) {
    case 'let-go':
    case 'cut-before-hello':
      return
    case 'refused':
      throw new Error(`Could not take ${address} over: ${incompatibilityMessage(answer.diagnostic)}`)
    case 'unreadable':
      throw new Error(
        answer.found instanceof Error
          ? `Could not take ${address} over: its holder sent a line that does not read (${answer.found.message})`
          : `Could not take ${address} over: ${incompatibilityMessage(answer.found)}`
      )
    case 'stopped':
      throw stopped()
  }
}

// Binds the server at the name, taking it over from a host that holds it. The host moves only on an event of the name:
// the result of a bind, the result of a connect, a line, a cut. There is no timer, count or interval: a host binds at
// most once, and a holder that let go accepts nothing more, so the rounds are bounded by the hosts that start together.
// A holder that greets nothing, or never answers, keeps the start waiting until stop.
export const acquireName = async (
  { server, address, componentVersion, stop }: IAcquisition,
  connect: ConnectToHolder
): Promise<void> => {
  // One flag for the whole start: it turns true when the takeover lines go out to any holder and never turns back.
  const start = { isAsked: false }
  const stopped = (): Error => startStopped(address, stop, start.isAsked)

  for (;;) {
    if (await listensAt(server, address, stop, stopped)) {
      return
    }

    const holder = await connectedTo(connect, address, stop, stopped)
    if (holder !== null) {
      const answer = await askHolderToLetGo(holder, { role: 'takeover', componentVersion }, stop)
      start.isAsked ||= hasAsked(answer)
      endUnlessCut(answer, address, stopped)
    }
  }
}

// Where the two entries register the host and remove it: the account's own home, the key browsers read and the
// system's reg.exe. Nothing a caller passes changes any of the three. The home comes first, so a process that sees
// another home is refused before a file or the registry is read.
const ownPlace = (): IRegistrationPlace => ({
  home: accountHome(),
  registryRoot: REGISTRY_ROOT,
  registryProgram: systemProgram('reg.exe'),
})

// Unlike on macOS, nothing asks whether a browser is present: the registry value serves one installed later.
const install = (target: IInstallTarget): void => {
  const { launcherPath, manifestPath, registryKey } = registerHost(ownPlace(), target, HOST_SCRIPT)

  process.stdout.write(
    `  launcher ${launcherPath}\n  manifest ${manifestPath}\n  registry ${registryKey}\n` +
      `\nLoad the extension once: open chrome://extensions (or brave://extensions), turn on Developer mode, click ` +
      `"Load unpacked" and choose this folder:\n  ${target.extensionFolder}\n` +
      `Load it from this folder and not from a copy, because a copy does not update. Its id must be ` +
      `${target.extensionId}. Reload any Slack tab that was open.\n`
  )
}

const remove = (target: IInstallTarget): void => {
  process.stdout.write(`${removeRegistration(ownPlace(), target, HOST_SCRIPT)}\n`)
}

export const win32Host: IHostPlatform = {
  // A pipe's name needs nothing made ready, so the call only gives the takeover.
  acquire: (acquisition) => () => acquireName(acquisition, createConnection),
  launcherText: (runtime) => launcherTextFor(runtime, HOST_SCRIPT),
  install,
  remove,
}
