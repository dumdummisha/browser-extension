import { spawnSync } from 'node:child_process'

// Runs spec files with node:test on Electron run as Node, the runtime an application that bundles the native host runs
// it on, where package.json's test script runs them on the Node that develops the package. Electron is no dependency
// of this package: the caller names an Electron executable it fetched itself (.github/workflows/ci.yml).
//
// It starts Electron itself and waits for it. A shell that starts a windowed program does not always wait for it or
// report its status, and a run that is not waited for would pass without a spec having run.
const USAGE =
  'Usage: test-on-electron.js <electron executable> <spec file or glob>..., with the built spec files node:test runs'

/** @type {(string | undefined)[]} */
const args = process.argv.slice(2)
const [electron, ...specs] = args
if (electron === undefined || specs.length === 0) {
  throw new Error(USAGE)
}

const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
// The versions it names say what really ran: Electron's own, and the Node inside it.
const NAMED_VERSIONS = '"Electron " + process.versions.electron + ", Node " + process.versions.node'

const versions = spawnSync(electron, ['-p', NAMED_VERSIONS], { encoding: 'utf8', env })
if (versions.error !== undefined) {
  throw versions.error
}

/** @type {string} */
const named = versions.stdout
/** @type {string} */
const complaint = versions.stderr
if (versions.status !== 0 || !/^Electron \d/u.test(named)) {
  throw new Error(`${electron} did not run as Electron's Node: ${named}${complaint}`)
}

process.stdout.write(`Running the specs on ${named}`)

const run = spawnSync(electron, ['--test', ...specs], { stdio: 'inherit', env })
if (run.error !== undefined) {
  throw run.error
}

process.exitCode = run.status ?? 1
