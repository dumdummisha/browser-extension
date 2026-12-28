import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { basename, join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { createLineReader, encodeFrame, encodeLine, FRAME_HEADER_BYTES } from '../protocol/framing.js'
import { PROTOCOL_REVISION } from '../protocol/messages.js'
import { COMPONENT_VERSION } from './component-version.js'
import { HOST_SCRIPT, launcherText, runtimeOf } from './launcher.js'
import { createQueue, DEADLINE, drained, EXTENSION_HELLO, type IQueue, listenOn, WINDOWS_ONLY } from './testing.js'
import { registerHost, systemProgram } from './win32-registration.js'
import {
  childrenOf,
  framesIn,
  type IBrowserLaunch,
  type ILaunchArea,
  isRunning,
  LAUNCH_MODES,
  launchArea,
  scratchRegistryRoot,
  sendFrame,
} from './win32-testing.js'

// The host as a browser starts it on Windows: through the launcher the installer wrote, run by the command processor
// in each of its modes (win32-testing.ts), on the runtime the specs run on. The home is a folder of the test's own,
// which the launched host takes from its environment.

const RUNTIME = runtimeOf(process.versions, process.execPath)

const HOST_HELLO = {
  type: 'hello',
  role: 'host',
  protocolRevision: PROTOCOL_REVISION,
  componentVersion: COMPONENT_VERSION,
}

const CLIENT_HELLO = { type: 'hello', role: 'client', protocolRevision: PROTOCOL_REVISION, componentVersion: '1.2.4' }

// Frame lengths whose four length bytes hold what a stream in text mode would change: a line feed (0A 01 00 00), a
// carriage return and a line feed (0D 0A 00 00), and the byte that ends a text file (1A 01 00 00).
const TELLING_LENGTHS = [0x01_0a, 0x0a_0d, 0x01_1a] as const

// The line of every launcher that selects UTF-8.
const CODE_PAGE_LINE = '"%SystemRoot%\\System32\\chcp.com" 65001 >nul || exit\r\n'

// The bridge's address for a home, as a client built on the same rule computes it by itself: the pipe named after the
// SHA-256 digest of the socket path under that home.
const bridgeAddressFor = (home: string): string =>
  `\\\\.\\pipe\\misha-browser-${createHash('sha256').update(`${home}\\.misha\\browser-bridge\\bridge.sock`).digest('hex')}`

interface IInstalledHost {
  readonly area: ILaunchArea
  // A home whose path has a space, a letter outside ASCII, an ampersand and a parenthesis.
  readonly home: string
  readonly launcherPath: string
}

// The host as the installer registers it in a home of the test's own, under a registry key of the test's own. The
// key comes first, so that its deletion is the first of the test's cleanup (win32-testing.ts scratchRegistryRoot).
const installedHost = async (context: TestContext): Promise<IInstalledHost> => {
  const registryRoot = scratchRegistryRoot(context)
  const area = await launchArea(context, 'misha-launch-')
  const home = join(area.dir, 'Zoë & (home)')
  await mkdir(home)

  const { launcherPath } = registerHost(
    { home, registryRoot, registryProgram: systemProgram('reg.exe') },
    { extensionFolder: area.dir, extensionId: 'abcdefghijklmnop'.repeat(2), runtime: RUNTIME },
    HOST_SCRIPT
  )

  return { area, home, launcherPath }
}

interface IBridgeClient {
  readonly send: (message: unknown) => void
  // What the host sent, line by line, and CLOSED once the connection is gone, so no wait for a line outlives it.
  readonly lines: IQueue<unknown>
}

const CLOSED = 'the connection closed'

// A connection to the host at address, once the host listens there. The host binds the name after its hello to the
// extension and gives no other sign of it, so the name is tried until something answers. A launch that ended cannot
// bind, and fails the wait.
const connectedTo = async (address: string, launched: IBrowserLaunch): Promise<Socket> => {
  for (;;) {
    const socket = createConnection(address)

    const failure: unknown = await once(socket, 'connect').then(
      () => null,
      (error: unknown) => error
    )

    if (failure === null) {
      return socket
    }

    assert.ok(failure instanceof Error && 'code' in failure && failure.code === 'ENOENT', String(failure))
    assert.equal(launched.process.exitCode, null, `The launch ended before its host listened: ${launched.complaints()}`)
    await drained()
  }
}

// A client of the launched host at address, once both hellos agreed and the host reported its extension leg ready.
const connectTo = async (context: TestContext, address: string, launched: IBrowserLaunch): Promise<IBridgeClient> => {
  const socket = await connectedTo(address, launched)
  const lines = createQueue<unknown>()
  context.after(() => socket.destroy())
  socket.on('error', () => undefined)
  socket.on('close', () => lines.put(CLOSED))
  socket.setEncoding('utf8')
  socket.on('data', createLineReader(lines.put))
  assert.deepEqual(await lines.next(), HOST_HELLO)
  socket.write(encodeLine(CLIENT_HELLO))

  // The leg may still have been awaiting the extension's hello, already on its way, when the client connected.
  const leg = await lines.next()
  if (isDeepStrictEqual(leg, { type: 'extension-leg', state: 'awaiting-hello' })) {
    assert.deepEqual(await lines.next(), { type: 'extension-leg', state: 'ready' })
  } else {
    assert.deepEqual(leg, { type: 'extension-leg', state: 'ready' })
  }

  return { send: (message) => socket.write(encodeLine(message)), lines }
}

// The host's own process: the one the launch's command processor started on the runtime, which it waits for.
const hostOf = (launched: IBrowserLaunch): number => {
  const { pid } = launched.process
  assert.ok(pid !== undefined)
  const runtime = basename(process.execPath).toLowerCase()
  const [host, ...others] = childrenOf(pid).filter(({ name }) => name.toLowerCase() === runtime)
  assert.ok(host !== undefined && others.length === 0, `The command processor runs ${others.length + 1} hosts`)

  return host.pid
}

// The id the host gave a request on its way to the extension, and the request's parameters.
const requestIn = (frame: unknown): { readonly id: number; readonly params: unknown } => {
  assert.ok(typeof frame === 'object' && frame !== null && 'id' in frame && 'params' in frame)
  assert.ok(typeof frame.id === 'number')

  return { id: frame.id, params: frame.params }
}

const lengthBytes = (length: number): Buffer => {
  const bytes = Buffer.alloc(FRAME_HEADER_BYTES)
  bytes.writeUInt32LE(length)

  return bytes
}

// The four length bytes of the frame the launched command wrote last.
const lastLengthBytes = (launched: IBrowserLaunch): Buffer | undefined =>
  framesIn(launched.output.bytes()).at(-1)?.subarray(0, FRAME_HEADER_BYTES)

// A reply of exactly length bytes as a frame carries it, whose result is padding.
const replyOf = (
  id: number,
  length: number
): { readonly type: 'reply'; readonly id: number; readonly result: string } => {
  const bare = Buffer.byteLength(JSON.stringify({ type: 'reply', id, result: '' }))

  return { type: 'reply', id, result: 'x'.repeat(length - bare) }
}

describe('[host] Windows launch - the host the installer registered', { skip: WINDOWS_ONLY }, () => {
  for (const mode of LAUNCH_MODES) {
    it(`should serve a client and carry frames whose length bytes a text stream would change, then end with its command processor when its input ends, ${mode}`, async (context) => {
      // Arrange - the host runs, its extension said hello, and a client reached it at the address it computed itself
      const { area, home, launcherPath } = await installedHost(context)
      const address = bridgeAddressFor(home)
      const launched = await area.launch(launcherPath, mode, { USERPROFILE: home })
      assert.deepEqual(await launched.output.frame(), HOST_HELLO, launched.complaints())
      sendFrame(launched, EXTENSION_HELLO)
      const client = await connectTo(context, address, launched)
      const host = hostOf(launched)
      // A request without padding tells how long the frame is that the host makes of one.
      client.send({ type: 'request', id: 1, method: 'slackCall', params: { padding: '' }, deadline: DEADLINE })
      const first = requestIn(await launched.output.frame())
      const bare = lastLengthBytes(launched)?.readUInt32LE() ?? Number.NaN
      sendFrame(launched, { type: 'reply', id: first.id, result: '' })
      await client.lines.next()

      // Act - for each length a request and its reply, each in a frame of exactly that length
      const carried: unknown[] = []

      for (const [index, length] of TELLING_LENGTHS.entries()) {
        client.send({
          type: 'request',
          id: index + 2,
          method: 'slackCall',
          params: { padding: 'x'.repeat(length - bare) },
          deadline: DEADLINE,
        })

        const request = requestIn(await launched.output.frame())
        const requestLength = lastLengthBytes(launched)
        const reply = replyOf(request.id, length)
        sendFrame(launched, reply)

        carried.push({
          requestLength,
          request: request.params,
          replyLength: encodeFrame(reply).subarray(0, FRAME_HEADER_BYTES),
          reply: await client.lines.next(),
        })
      }

      const isWaiting = launched.process.exitCode === null && isRunning(host)
      launched.input.end()
      const code = await launched.exited
      await launched.output.ended

      // Assert - nothing changed on the way, the command processor waited for the host, and both are gone
      assert.deepEqual(
        carried,
        TELLING_LENGTHS.map((length, index) => ({
          requestLength: lengthBytes(length),
          request: { padding: 'x'.repeat(length - bare) },
          replyLength: lengthBytes(length),
          reply: { type: 'reply', id: index + 2, result: replyOf(index + 2, length).result },
        }))
      )

      assert.equal(isWaiting, true)
      assert.equal(isRunning(host), false)
      context.diagnostic(`runtime ${RUNTIME.kind}, ${mode}: the command processor ended with ${code}`)
      // The name is free again: a server of the test's own binds it.
      await listenOn(context, address, {}, () => undefined)
    })

    it(`should end with its command processor when the browser's pipes drop, and free the bridge's name, ${mode}`, async (context) => {
      // Arrange
      const { area, home, launcherPath } = await installedHost(context)
      const launched = await area.launch(launcherPath, mode, { USERPROFILE: home })
      assert.deepEqual(await launched.output.frame(), HOST_HELLO, launched.complaints())
      sendFrame(launched, EXTENSION_HELLO)
      await connectTo(context, bridgeAddressFor(home), launched)
      const host = hostOf(launched)

      // Act
      launched.disconnect()
      const code = await launched.exited

      // Assert
      assert.equal(isRunning(host), false)
      context.diagnostic(`runtime ${RUNTIME.kind}, ${mode}: the command processor ended with ${code}`)
      await listenOn(context, bridgeAddressFor(home), {}, () => undefined)
    })
  }
})

interface ISentinelLaunch {
  readonly area: ILaunchArea
  readonly launcherPath: string
  // The launcher's text as the installer writes it for the sentinel.
  readonly text: string
  // A folder to stand for the system's root in the launch's environment, with a System32 that holds no chcp.com.
  readonly root: string
  // What the sentinel writes to standard output when it starts.
  readonly mark: string
}

// A launcher written for a sentinel in place of the runtime: the system's attrib.exe, at a path in ASCII, which
// starts whatever SystemRoot the environment names and writes the name of the file it is given, the host's script, to
// standard output.
const sentinelLaunch = async (context: TestContext): Promise<ISentinelLaunch> => {
  const area = await launchArea(context, 'misha-launch-')
  const root = join(area.dir, 'root')
  await mkdir(join(root, 'System32'), { recursive: true })

  return {
    area,
    launcherPath: join(area.dir, 'native-host.bat'),
    text: launcherText({ kind: 'node', executable: systemProgram('attrib.exe') }),
    root,
    mark: basename(HOST_SCRIPT),
  }
}

describe('[host] Windows launch - a code page that cannot be selected', { skip: WINDOWS_ONLY }, () => {
  for (const mode of LAUNCH_MODES) {
    it(`should start nothing and end the command processor, ${mode}`, async (context) => {
      // Arrange
      const { area, launcherPath, text, root } = await sentinelLaunch(context)
      await writeFile(launcherPath, text)

      // Act
      const launched = await area.launch(launcherPath, mode, { SystemRoot: root })
      const code = await launched.exited
      await launched.output.ended

      // Assert
      assert.equal(launched.output.bytes().length, 0, launched.output.bytes().toString('latin1'))
      context.diagnostic(`no chcp.com, ${mode}: the command processor ended with ${code}`)
    })

    it(`should start the sentinel in that environment once the launcher's code page line is taken out, ${mode}`, async (context) => {
      // Arrange - the control of the case above
      const { area, launcherPath, text, root, mark } = await sentinelLaunch(context)
      assert.ok(text.includes(CODE_PAGE_LINE))
      await writeFile(launcherPath, text.replace(CODE_PAGE_LINE, ''))

      // Act
      const launched = await area.launch(launcherPath, mode, { SystemRoot: root })
      await launched.exited
      await launched.output.ended

      // Assert
      assert.ok(launched.output.bytes().toString('latin1').includes(mark), launched.complaints())
    })
  }
})
