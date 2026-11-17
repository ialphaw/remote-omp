import { homedir } from 'node:os'
import { join } from 'node:path'

export const remoteDir = (home: string = homedir()) => join(home, '.omp', 'remote')
export const socketPath = (home: string = homedir()) => join(remoteDir(home), 'daemon.sock')
