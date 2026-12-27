import { rmSync } from 'node:fs'

// Empties dist/ before tsc, so no module deleted from src/ survives there. Node removes the folder, not the shell: pnpm
// runs package scripts through cmd.exe on Windows, which has no rm, and a consumer that installs this package from git
// runs the build there through the prepare script.
rmSync('dist', { recursive: true, force: true })
