import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// An application consumes this package as a git dependency pinned to a commit: its package manager fetches the commit
// and builds dist/ on the application's own machine through the prepare script, so the build has to run wherever the
// application installs. This script installs a pushed commit that way into a scratch consumer, then checks that the
// build left every file the package's exports name and the unpacked extension's manifest, and that each entry point
// loads. CI runs it for the commit it tests (.github/workflows/ci.yml).
//
// What that install runs (prepare) calls neither a package manager by name nor a task runner, which is why prepare
// repeats the build script's own commands instead of starting that script. The application's pnpm decides which pnpm
// runs the package's install: pnpm 12 fetches the version package.json's packageManager names for it, and on Windows a
// script of that install that calls pnpm then stops with cmd.exe's "The system cannot find the path specified." (seen
// where the install was the machine's first pnpm command). Node's own task runner (node --run) fails on Windows in
// Node 24 releases this package's engines admit: before 24.22.0 when the folder the package is prepared in has a
// character outside the active code page, and before 24.21.0 when ComSpec spells cmd.exe in capitals. The commands
// themselves need node and the package's own node_modules/.bin, which the install puts on PATH for its scripts.
const USAGE =
  'Usage: check-git-install.js <scratch folder> <owner>/<repository> <commit>, with a folder that does not exist ' +
  'yet, the GitHub repository and the full sha of a commit pushed to it'

// The characters GitHub allows in an owner and a repository name, and a full sha.
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u
const COMMIT = /^[0-9a-f]{40}$/u
// What the build's second stage writes (build-extension.js); the exports name what tsc writes.
const EXTENSION_MANIFEST = 'dist/extension/manifest.json'

/** @type {(string | undefined)[]} */
const args = process.argv.slice(2)
const [folder, repository, commit, ...rest] = args
if (folder === undefined || repository === undefined || commit === undefined || rest.length > 0) {
  throw new Error(USAGE)
}

if (!REPOSITORY.test(repository) || !COMMIT.test(commit)) {
  throw new Error(USAGE)
}

/** @type {string} */
const packageText = readFileSync('package.json', 'utf8')
/** @type {{ name: string }} */
const { name } = JSON.parse(packageText)
/** @type {string} */
const consumer = resolve(folder)

mkdirSync(consumer)
writeFileSync(join(consumer, 'package.json'), '{ "name": "consumer", "private": true }\n')

// pnpm runs the build of a git-hosted dependency only when the consumer allows it by the archive it was fetched from.
writeFileSync(
  join(consumer, 'pnpm-workspace.yaml'),
  `allowBuilds:\n  ${name}@https://codeload.github.com/${repository}/tar.gz/${commit}: true\n`
)

// On Windows pnpm is often a .cmd file (npm and Corepack install it as one), which only a shell starts, so the command
// goes through the system's shell on every system. The two values in it passed the patterns above, which leave a
// shell nothing to interpret.
execSync(`pnpm add github:${repository}#${commit}`, { cwd: consumer, stdio: 'inherit' })

/** @type {string} */
const packageDir = join(consumer, 'node_modules', name)
/** @type {string} */
const installedText = readFileSync(join(packageDir, 'package.json'), 'utf8')
/** @type {{ exports: Record<string, Record<string, string>> }} */
const installed = JSON.parse(installedText)
const built = [...Object.values(installed.exports).flatMap((targets) => Object.values(targets)), EXTENSION_MANIFEST]

const missing = built.filter((file) => {
  /** @type {boolean} */
  const isBuilt = existsSync(join(packageDir, file))

  return !isBuilt
})

if (missing.length > 0) {
  throw new Error(`The install left ${packageDir} without ${missing.join(', ')}`)
}

// Each entry point, resolved from the consumer's folder as the consumer's own code resolves it.
const consumerRequire = createRequire(join(consumer, 'package.json'))

await Promise.all(
  Object.keys(installed.exports).map(
    (entry) => import(pathToFileURL(consumerRequire.resolve(`${name}${entry.slice(1)}`)).href)
  )
)

process.stdout.write(
  `Installed ${name} from ${repository} at ${commit}. Its entry points load, and the build left:\n` +
    `${built.map((file) => `  ${file}\n`).join('')}`
)
