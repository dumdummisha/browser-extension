import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { BUSY_WAIT_MS, within } from '../host/testing.js'
import {
  blockedHolder,
  ELECTRON_RUNTIME,
  type IPeer,
  type IRuntime,
  NODE_RUNTIME,
  pipeName,
  startPeer,
  WINDOWS_ONLY,
} from './testing.js'

// What a Windows pipe name does once the process holding it lets go while a client still holds its end, measured in
// separate processes on each runtime the native host runs on. A host that takes the bridge over binds its name the
// moment its connection to the holder is cut, so the name must bind at once once every server end of the holder is
// gone, whatever its old clients hold. Each case reports what it measured as a diagnostic.

const NOT_READING = { isReading: false, isListeningOnCut: false }
const READING = { isReading: true, isListeningOnCut: false }
const LISTENING_ON_CUT = { isReading: true, isListeningOnCut: true }

interface IHeldName {
  readonly name: string
  readonly holder: IPeer
  // A client connected to the holder that holds its handle and does not read it.
  readonly client: IPeer
}

const listening = async (peer: IPeer, name: string): Promise<void> => {
  peer.send({ op: 'listen', name })
  assert.equal((await peer.take('listen')).outcome, 'listening')
}

const connect = async (
  peer: IPeer,
  id: string,
  name: string,
  options: typeof NOT_READING
): Promise<{ outcome: string; ms: number }> => {
  peer.send({ op: 'connect', id, name, ...options })
  const { outcome, ms } = await peer.take('connect', (event) => event.id === id)

  return { outcome, ms }
}

const connected = async (peer: IPeer, id: string, name: string, options: typeof NOT_READING): Promise<void> => {
  assert.equal((await connect(peer, id, name, options)).outcome, 'connected')
}

const holdName = async (context: TestContext, runtime: IRuntime): Promise<IHeldName> => {
  const name = pipeName()
  const [holder, client] = [startPeer(context, runtime), startPeer(context, runtime)]
  await listening(holder, name)
  await connected(client, 'old', name, NOT_READING)
  await holder.take('accepted')

  return { name, holder, client }
}

const report = (context: TestContext, runtime: IRuntime, measured: object): void => {
  context.diagnostic(`${runtime.name}: ${JSON.stringify(measured)}`)
}

for (const runtime of [NODE_RUNTIME, ELECTRON_RUNTIME]) {
  describe(`[probe] Pipe rebind on ${runtime.name}`, { skip: WINDOWS_ONLY }, () => {
    it('should run its peers on the runtime it names', async (context) => {
      // Arrange
      const peer = startPeer(context, runtime)

      // Act
      peer.send({ op: 'versions' })
      const versions = await peer.take('versions')

      // Assert
      report(context, runtime, versions)
      assert.equal(versions.electron, runtime.electron())
    })

    it('should refuse to bind a name whose listener closed while an accepted server end stays open', async (context) => {
      // Arrange
      const { name, holder } = await holdName(context, runtime)
      const newcomer = startPeer(context, runtime)
      holder.send({ op: 'close-listener' })
      await holder.take('listener-closed')

      // Act
      newcomer.send({ op: 'listen', name })
      const bind = await newcomer.take('listen')

      // Assert
      report(context, runtime, { bind })
      assert.equal(bind.outcome, 'EADDRINUSE')
    })

    it('should bind at the cut once the holder destroyed every server end, while an old client holds its end, and serve only fresh connections', async (context) => {
      // Arrange
      const { name, holder, client } = await holdName(context, runtime)
      const [newcomer, fresh] = [startPeer(context, runtime), startPeer(context, runtime)]
      await connected(newcomer, 'holder', name, LISTENING_ON_CUT)
      await holder.take('accepted', (event) => event.index === 1)

      // Act
      holder.send({ op: 'destroy-all' })
      const bind = await newcomer.take('listen')
      const freshConnect = await connect(fresh, 'fresh', name, READING)
      await newcomer.take('accepted')
      client.send({ op: 'write', id: 'old', text: 'stale' })
      const staleWrite = await client.take('written')
      fresh.send({ op: 'write', id: 'fresh', text: 'fresh' })
      await fresh.take('written')
      const received = await newcomer.take('received')

      // Assert
      report(context, runtime, { bind, freshConnect, staleWrite })
      assert.equal(bind.outcome, 'listening')
      assert.equal(freshConnect.outcome, 'connected')
      assert.deepEqual(received, { event: 'received', index: 0, text: 'fresh\n' })
    })

    it('should bind at the cut once the holding process was killed, while an old client holds its end', async (context) => {
      // Arrange
      const { name, holder } = await holdName(context, runtime)
      const newcomer = startPeer(context, runtime)
      await connected(newcomer, 'holder', name, LISTENING_ON_CUT)
      await holder.take('accepted', (event) => event.index === 1)

      // Act
      await holder.kill()
      const bind = await newcomer.take('listen')

      // Assert
      report(context, runtime, { bind })
      assert.equal(bind.outcome, 'listening')
    })

    it('should leave exactly one of two newcomers bound when both bind at the cut', async (context) => {
      // Arrange
      const { name, holder } = await holdName(context, runtime)
      const newcomers = [startPeer(context, runtime), startPeer(context, runtime)]

      for (const newcomer of newcomers) {
        await connected(newcomer, 'holder', name, LISTENING_ON_CUT)
      }

      await holder.take('accepted', (event) => event.index === 2)

      // Act
      holder.send({ op: 'destroy-all' })
      const binds = await Promise.all(newcomers.map((newcomer) => newcomer.take('listen')))

      // Assert
      report(context, runtime, { binds })
      assert.deepEqual(binds.map(({ outcome }) => outcome).sort(), ['EADDRINUSE', 'listening'])
    })

    it('should answer a connect made after the holder destroyed every server end and before anyone binds', async (context) => {
      // Arrange
      const { name, holder } = await holdName(context, runtime)
      const prober = startPeer(context, runtime)
      holder.send({ op: 'destroy-all' })
      await holder.take('destroyed')

      // Act
      const gapConnect = await connect(prober, 'gap', name, READING)

      // Assert
      report(context, runtime, { gapConnect })
      assert.notEqual(gapConnect.outcome, 'connected')
    })

    it('should hold a connect while every pending instance is taken, and connect it once the holder accepts again', async (context) => {
      // Arrange
      const name = pipeName()
      const { holder, prober, release } = await blockedHolder(context, runtime, name)

      // Act
      prober.send({ op: 'connect', id: 'busy', name, ...READING })
      await prober.take('connect-issued', (event) => event.id === 'busy')
      release.release()
      await holder.take('released')
      const busyConnect = await prober.take('connect', (event) => event.id === 'busy')

      // Assert
      report(context, runtime, { busyConnect })
      assert.equal(busyConnect.outcome, 'connected')
    })

    // A connect that found a free instance would have connected before the holder died, so ENOENT shows it waited.
    it('should hold a connect while every pending instance is taken, and end it with ENOENT once the holder is killed', async (context) => {
      // Arrange
      const name = pipeName()
      const { holder, prober } = await blockedHolder(context, runtime, name)

      // Act
      prober.send({ op: 'connect', id: 'busy', name, ...READING })
      await prober.take('connect-issued', (event) => event.id === 'busy')
      await holder.kill()

      const busyConnect = await within(
        prober.take('connect', (event) => event.id === 'busy'),
        BUSY_WAIT_MS,
        "The waiting connect's end after the holder died"
      )

      // Assert
      report(context, runtime, { busyConnect })
      assert.equal(busyConnect.outcome, 'ENOENT')
    })
  })
}
