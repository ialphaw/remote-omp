import { join } from 'node:path'
import { remoteDir, socketPath } from '../protocol/paths'
import { loadConfig } from './config'
import { Hub } from './hub'
import { SessionRegistry } from './registry'
import { startSocketServer } from './socketServer'
import { BotApi } from './telegram/api'
import { TelegramFront } from './telegram/front'
import { pollUpdates } from './telegram/poller'
import { EditThrottle } from './throttle'
import { TopicStore } from './topics'
import { createHandler } from './http/api'

import { codeFingerprint } from '../protocol/build'
import { setMenuButton, tunnelCommand, watchTunnel } from './tunnel'
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`)

async function main() {
  const config = loadConfig()
  const api = new BotApi({ token: config.botToken })
  const me = await api.call<{ username: string; has_topics_enabled?: boolean }>('getMe')
  if (!me.has_topics_enabled) {
    throw new Error(`@${me.username} has no private-chat topics. In @BotFather: /mybots → @${me.username} → Bot Settings → Threaded Mode → on. Then restart the daemon.`)
  }
  await api.call('setMyCommands', {
    scope: { type: 'chat', chat_id: config.allowedUserId },
    commands: [
      { command: 'stop', description: 'Stop the running turn' },
      { command: 'compact', description: 'Compact context [focus]' },
      { command: 'model', description: 'Switch model [name]' },
      { command: 'think', description: 'Thinking level [level]' },
      { command: 'plan', description: 'Plan mode [on|off]' },
      { command: 'goal', description: 'Goal <objective>|pause|resume|drop' },
      { command: 'loop', description: 'Loop mode [prompt] | off' },
      { command: 'status', description: 'Session status' },
      { command: 'remote_off', description: 'Turn remote off for this session' },
      { command: 'sessions', description: 'List remote sessions' },
    ],
  })

  const registry = new SessionRegistry()
  let menuTarget: string | null = null
  let hub: Hub | null = null
  const front = new TelegramFront({
    api,
    registry,
    topics: new TopicStore(join(remoteDir(config.home), 'topics.json')),
    throttle: new EditThrottle(),
    chatId: config.allowedUserId,
    sendCommand: (id, c) => (hub ? hub.sendCommand(id, c) : Promise.resolve({ ok: false, error: 'daemon starting' })),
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
    onUrl: url => setMenuButton(api, config.allowedUserId, url),
    log,
  })
  log(`tunnel command: ${tunnelCommand(config.httpPort, config.metricsPort)}`)
  await pollUpdates(api, u => front.handleUpdate(u), stop.signal, log)
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
