import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { remoteDir } from '../protocol/paths'

export interface Config {
  botToken: string
  allowedUserId: number
  httpPort: number
  metricsPort: number
  /** The Mini App's own domain through the named tunnel `remote-omp` (TUNNEL_HOSTNAME); unset: a quick tunnel. */
  tunnelHostname?: string
  /** macmon, for the Mac's temperatures on the home screen (brew install macmon). */
  macmonBin: string
  home: string
  summaryModel: string
  summaryEnabled: boolean
  ompBin: string
  /** 🎙 in the Mini App, transcribed through OMP's Codex (ChatGPT) login; REMOTE_OMP_STT=off switches it off. */
  sttEnabled: boolean
  /** OMP's database holding its logins; the Usage screen turns accounts on and off there. */
  ompAgentDb: string
}

function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2')
  }
  return out
}

export function loadConfig(env: Record<string, string | undefined> = process.env, home: string = homedir()): Config {
  const file = join(remoteDir(home), '.env')
  let fromFile: Record<string, string> = {}
  if (existsSync(file)) {
    if (statSync(file).mode & 0o077) throw new Error(`${file} is readable by others; run: chmod 600 ${file}`)
    fromFile = parseEnvFile(file)
  }
  const get = (k: string) => env[k] ?? fromFile[k]
  const botToken = get('TELEGRAM_BOT_TOKEN')
  if (!botToken) throw new Error(`TELEGRAM_BOT_TOKEN missing (set it in ${file})`)
  const allowedUserId = Number(get('TELEGRAM_ALLOWED_USER_ID'))
  if (!Number.isInteger(allowedUserId) || allowedUserId <= 0) throw new Error(`TELEGRAM_ALLOWED_USER_ID missing or invalid (set it in ${file})`)
  const searchPath = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', `${home}/.bun/bin`, `${home}/.local/bin`].filter(Boolean).join(':')
  return {
    botToken,
    allowedUserId,
    httpPort: Number(get('HTTP_PORT') ?? 4122),
    metricsPort: Number(get('TUNNEL_METRICS_PORT') ?? 4123),
    tunnelHostname: get('TUNNEL_HOSTNAME') || undefined,
    home,
    summaryModel: get('REMOTE_OMP_SUMMARY_MODEL') ?? 'haiku',
    summaryEnabled: get('REMOTE_OMP_SUMMARY') !== 'off',
    ompBin: get('OMP_BIN') ?? Bun.which('omp', { PATH: searchPath }) ?? 'omp',
    macmonBin: get('MACMON_BIN') ?? Bun.which('macmon', { PATH: searchPath }) ?? 'macmon',
    sttEnabled: get('REMOTE_OMP_STT') !== 'off',
    ompAgentDb: get('OMP_AGENT_DB') ?? join(home, '.omp', 'agent', 'agent.db'),
  }
}
