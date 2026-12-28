import { installTarget } from './install-target.js'
import { hostPlatform } from './platform.js'

// Takes away what the installer registered. It has to run on the runtime that ran the installer and be given the
// folder the installer was given: what it removes, it recognizes by exactly those (platform.ts remove).
const USAGE = "Usage: uninstall.js <extension folder>, the unpacked extension's folder the installer was given"

// The system's side refuses a system the host does not run on, before anything is read.
const host = hostPlatform()

host.remove(installTarget(USAGE, process.argv.slice(2)))
