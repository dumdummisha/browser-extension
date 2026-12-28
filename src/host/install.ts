import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { extensionId, runtimeOf } from './launcher.js'
import { hostPlatform } from './platform.js'

const USAGE = "Usage: install.js <extension folder>, the unpacked extension's folder the user loads into the browser"

// The unpacked extension's folder, named by the caller: only it knows where the folder is on disk (the Misha app runs
// this installer from inside its archive, while it ships the extension as a real folder beside it). The folder is
// what the user is told to load and what the host's one allowed origin is derived from.
const extensionFolderOf = (args: readonly string[]): string => {
  const [argument, ...rest] = args
  if (argument === undefined || rest.length > 0) {
    throw new Error(USAGE)
  }

  const folder = resolve(argument)
  if (statSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`The extension folder ${folder} is not a directory`)
  }

  if (statSync(join(folder, 'manifest.json'), { throwIfNoEntry: false })?.isFile() !== true) {
    throw new Error(`The extension folder ${folder} holds no manifest.json`)
  }

  return folder
}

// The system's side refuses a system the host does not run on, before anything is read.
const host = hostPlatform()
const extensionFolder = extensionFolderOf(process.argv.slice(2))
const id = extensionId(extensionFolder)

process.stdout.write('Installing the Misha browser bridge native host\n')
host.install({ extensionFolder, extensionId: id, runtime: runtimeOf(process.versions, process.execPath) })
