import { homedir } from 'node:os'
import { join } from 'node:path'
import { bridgeDirIn } from './registration.js'

// Where the native host listens and its clients connect: a socket in the folder of the host's files, which only this
// user can open, since whoever reaches the socket acts in the user's signed-in Slack. The browser starts the host with
// almost no environment, so the place is fixed.
export const SOCKET_PATH = join(bridgeDirIn(homedir()), 'bridge.sock')
