import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { remoteDir } from '../protocol/paths'

export interface Config {
  botToken: string
  allowedUserId: number
  httpPort: number
  metricsPort: number
  home: string
  summaryModel: string
  summaryEnabled: boolean
  ompBin: string
  /** uv, which runs the Whisper worker in its own Python environment; null switches speech-to-text off. */
  uvBin: string | null
  sttModelDir: string
  /** Languages you dictate in (Whisper codes); detection chooses among these. */
  sttLanguages: string[]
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
    home,
    summaryModel: get('REMOTE_OMP_SUMMARY_MODEL') ?? 'haiku',
    summaryEnabled: get('REMOTE_OMP_SUMMARY') !== 'off',
    ompBin: get('OMP_BIN') ?? Bun.which('omp', { PATH: searchPath }) ?? 'omp',
    uvBin: get('REMOTE_OMP_STT') === 'off' ? null : get('UV_BIN') ?? Bun.which('uv', { PATH: searchPath }),
    sttModelDir: get('REMOTE_OMP_STT_MODEL') ?? join(remoteDir(home), 'models', 'whisper-large-v3-turbo'),
    sttLanguages: (get('REMOTE_OMP_STT_LANGUAGES') ?? 'en,fa').split(',').map(s => s.trim()).filter(Boolean),
  }
}
