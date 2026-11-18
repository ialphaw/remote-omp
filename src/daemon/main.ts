import { join } from 'node:path'
import { socketPath } from '../protocol/paths'
import { loadConfig } from './config'
import { Hub } from './hub'
import { SessionRegistry } from './registry'
import { startSocketServer } from './socketServer'
import { Summarizer } from './summarize'
import { BotApi } from './telegram/api'
import { TelegramFront } from './telegram/front'
import { pollUpdates } from './telegram/poller'
import { createHandler } from './http/api'

import { codeFingerprint } from '../protocol/build'
import { setMenuButton, tunnelCommand, watchTunnel } from './tunnel'
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`)

async function main() {
  const config = loadConfig()
  const api = new BotApi({ token: config.botToken })
  const me = await api.call<{ username: string }>('getMe')
  await api.call('setMyCommands', {
    scope: { type: 'chat', chat_id: config.allowedUserId },
    commands: [{ command: 'sessions', description: 'List sessions' }],
  })

  const registry = new SessionRegistry()
  const summarizer = new Summarizer({
    model: config.summaryModel,
    enabled: config.summaryEnabled,
    bin: config.ompBin,
    log,
  })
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

  log(`remote-omp daemon up as @${me.username}; socket ${socketPath(config.home)}`)
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: config.httpPort,
    fetch: createHandler({
      registry,
      sendCommand: (id, c) => hub!.sendCommand(id, c),
      botToken: config.botToken,
      allowedUserId: config.allowedUserId,
      menuTarget: () => menuTarget,
      staticDir: join(import.meta.dir, '..', 'miniapp'),
    }),
  })
  log(`mini app on http://127.0.0.1:${http.port}`)
  const tunnel = watchTunnel({
    metricsPort: config.metricsPort,
    onUrl: async url => {
      appUrl = url
      await setMenuButton(api, config.allowedUserId, url)
    },
    log,
  })
  log(`tunnel command: ${tunnelCommand(config.httpPort, config.metricsPort)}`)
  await pollUpdates(api, update => front.handleUpdate(update), stop.signal, log)
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
