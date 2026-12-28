import { installTarget } from './install-target.js'
import { hostPlatform } from './platform.js'

const USAGE = "Usage: install.js <extension folder>, the unpacked extension's folder the user loads into the browser"

// The system's side refuses a system the host does not run on, before anything is read.
const host = hostPlatform()
const target = installTarget(USAGE, process.argv.slice(2))

process.stdout.write('Installing the Misha browser bridge native host\n')
host.install(target)
