import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { remoteDir, socketPath } from '../protocol/paths'
import { loadConfig } from './config'
import { Hub } from './hub'
import { SessionRegistry } from './registry'
import { startSocketServer } from './socketServer'
import { CodexTranscriber, ompTokenSource } from './stt'
import { macStats } from './macstats'
import { ompAccounts, ompUsage } from './usage'
import { Summarizer } from './summarize'
import { BotApi, TelegramError } from './telegram/api'
import { TelegramFront } from './telegram/front'
import { pollUpdates } from './telegram/poller'
import { createHandler } from './http/api'

import { codeFingerprint } from '../protocol/build'
import { setMenuButton, tunnelCommand, watchTunnel } from './tunnel'
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`)

/**
 * Telegram can be unreachable (VPN down); the socket and Mini App must stay up meanwhile, so this retries in the
 * background. A Telegram-side refusal (bad token) is not a network problem and stops the daemon.
 */
async function untilTelegram<T>(what: string, fn: () => Promise<T>, log: (m: string) => void): Promise<T> {
  for (let wait = 3_000; ; wait = Math.min(wait * 2, 60_000)) {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof TelegramError) throw err
      log(`${what} failed (${err instanceof Error ? err.message : String(err)}); Telegram unreachable, retrying in ${wait / 1000}s`)
      await Bun.sleep(wait)
    }
  }
}

async function main() {
  const config = loadConfig()
  const api = new BotApi({ token: config.botToken })
  const telegramReady = untilTelegram('getMe', () => api.call<{ username: string }>('getMe'), log).then(async me => {
    await untilTelegram('setMyCommands', () => api.call('setMyCommands', {
      scope: { type: 'chat', chat_id: config.allowedUserId },
      commands: [{ command: 'sessions', description: 'List sessions' }],
    }), log)
    log(`telegram ready as @${me.username}`)
  })

  const registry = new SessionRegistry()
  const summarizer = new Summarizer({
    model: config.summaryModel,
    enabled: config.summaryEnabled,
    bin: config.ompBin,
    log,
  })
  const transcriber = config.sttEnabled ? new CodexTranscriber({ token: ompTokenSource(config.ompBin), log }) : undefined
  let appUrl: string | null = null
  let menuTarget: string | null = null
  let hub: Hub | null = null
  const front = new TelegramFront({
    api,
    registry,
    chatId: config.allowedUserId,
    summarize: text => summarizer.summarize(text),
    appUrl: () => appUrl,
    setMenuTarget: id => {
      menuTarget = id
    },
    log,
  })
  hub = new Hub(registry, front, log, () => {
    try {
      return codeFingerprint()
    } catch (err) {
      log(`fingerprint failed: ${err instanceof Error ? err.message : String(err)}`)
      return undefined
    }
  })
  const sockets = startSocketServer(socketPath(config.home), hub, log)

  const stop = new AbortController()
  const shutdown = () => {
    log('shutting down')
    tunnel.stop()
    stop.abort()
    sockets.stop()
    http.stop(true)
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  log(`remote-omp daemon up; socket ${socketPath(config.home)}`)
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: config.httpPort,
    // Bun closes a request after 10 s of silence; a long recording can take longer to transcribe.
    idleTimeout: 120,
    fetch: createHandler({
      registry,
      sendCommand: (id, c) => hub!.sendCommand(id, c),
      botToken: config.botToken,
      allowedUserId: config.allowedUserId,
      menuTarget: () => menuTarget,
      staticDir: join(import.meta.dir, '..', 'miniapp'),
      transcriber,
      perfLog: line => appendFileSync(join(remoteDir(), 'perf.log'), `${line}\n`, { mode: 0o600 }),
      uploadDir: join(remoteDir(), 'uploads'),
      usage: ompUsage(config.ompBin),
      accounts: ompAccounts(config.ompAgentDb),
      mac: macStats(config.macmonBin),
    }),
  })
  log(`mini app on http://127.0.0.1:${http.port}`)
  const tunnel = watchTunnel({
    metricsPort: config.metricsPort,
    hostname: config.tunnelHostname,
    onUrl: async url => {
      appUrl = url
      await setMenuButton(api, config.allowedUserId, url)
    },
    log,
    // cloudflared runs as the launchd agent install-tunnel.sh installs; kickstart -k restarts it in place.
    onStuck: async () => {
      const proc = Bun.spawn(['launchctl', 'kickstart', '-k', `gui/${process.getuid?.() ?? 501}/com.remote-omp.tunnel`], { stdout: 'ignore', stderr: 'pipe' })
      const err = await new Response(proc.stderr).text()
      if ((await proc.exited) !== 0) throw new Error(err.trim() || `launchctl exited ${proc.exitCode}`)
    },
  })
  log(`tunnel command: ${tunnelCommand(config.httpPort, config.metricsPort, config.tunnelHostname)}`)
  telegramReady.catch(err => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
  await pollUpdates(api, update => front.handleUpdate(update), stop.signal, log)
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
