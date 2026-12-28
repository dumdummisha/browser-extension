import { homedir } from 'node:os'
import { socketPathIn } from './platform.js'

// Where the native host listens and its clients connect, for the user this process runs as (platform.ts socketPathIn).
export const SOCKET_PATH = socketPathIn(homedir())
