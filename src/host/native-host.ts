import { COMPONENT_VERSION } from './component-version.js'
import { SOCKET_PATH } from './paths.js'
import { startNativeHostRelay } from './relay.js'

await startNativeHostRelay({
  input: process.stdin,
  output: process.stdout,
  socketPath: SOCKET_PATH,
  componentVersion: COMPONENT_VERSION,
  // No deadline yet: the bound has to come from a measurement of host startup and takeover on the supported systems,
  // or from the owner, and neither exists. This is a release-readiness prerequisite. Until it is set, a takeover still
  // ends on the holder's answer or refusal and when the browser's pipe ends.
  takeoverDeadlineMs: null,
})
