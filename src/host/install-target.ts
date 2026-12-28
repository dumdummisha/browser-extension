import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { extensionId, runtimeOf } from './launcher.js'
import type { IInstallTarget } from './platform.js'

// What the installer's entry and the removal's entry are run for, from their arguments: one argument, the unpacked
// extension's folder, named by the caller, since only it knows where the folder is on disk (an application that
// bundles the host runs these entries from inside its archive, while it ships the extension as a real folder beside
// it). The folder is what the user is told to load and what the host's one allowed origin is derived from. The
// runtime is the one that runs the entry. An entry that is not given exactly that argument fails with its usage line.
export const installTarget = (usage: string, args: readonly string[]): IInstallTarget => {
  const [argument, ...rest] = args
  if (argument === undefined || rest.length > 0) {
    throw new Error(usage)
  }

  const extensionFolder = resolve(argument)
  if (statSync(extensionFolder, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`The extension folder ${extensionFolder} is not a directory`)
  }

  if (statSync(join(extensionFolder, 'manifest.json'), { throwIfNoEntry: false })?.isFile() !== true) {
    throw new Error(`The extension folder ${extensionFolder} holds no manifest.json`)
  }

  return {
    extensionFolder,
    extensionId: extensionId(extensionFolder),
    runtime: runtimeOf(process.versions, process.execPath),
  }
}
