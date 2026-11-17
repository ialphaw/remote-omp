import type { BotApi } from './telegram/api'

export interface TunnelProbe {
  /** Quick-tunnel hostname from cloudflared's metrics server; null when nothing answers on the port. */
  hostname: string | null
  /** Live edge connections; 0 after a network change leaves the process up but disconnected. */
  ready: number
}

export async function probeTunnel(metricsPort: number): Promise<TunnelProbe> {
  const get = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${metricsPort}${path}`, { signal: AbortSignal.timeout(5_000) })
    return (await res.json()) as Record<string, unknown>
  }
  try {
    const [quick, ready] = await Promise.all([get('/quicktunnel'), get('/ready')])
    const hostname = typeof quick.hostname === 'string' && quick.hostname ? quick.hostname : null
    return { hostname, ready: Number(ready.readyConnections ?? 0) }
  } catch {
    return { hostname: null, ready: 0 }
  }
}

/** HTTP/2 because QUIC hangs behind the Mac's VPN. */
export function tunnelCommand(httpPort: number, metricsPort: number): string {
  return `cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:${metricsPort} --url http://127.0.0.1:${httpPort}`
}

/** Per-chat button applies immediately; the bot-wide default takes about a minute to reach clients. */
export async function setMenuButton(api: BotApi, chatId: number, url: string): Promise<void> {
  const menu_button = { type: 'web_app', text: 'OMP', web_app: { url } }
  await api.call('setChatMenuButton', { chat_id: chatId, menu_button })
  await api.call('setChatMenuButton', { menu_button })
}

export interface TunnelWatchOptions {
  metricsPort: number
  onUrl: (url: string) => void | Promise<void>
  log?: (m: string) => void
  probe?: (metricsPort: number) => Promise<TunnelProbe>
  checkEveryMs?: number
  searchEveryMs?: number
  retryMaxMs?: number
}

export function watchTunnel(opts: TunnelWatchOptions) {
  const log = opts.log ?? ((m: string) => console.log(`[tunnel] ${m}`))
  const probe = opts.probe ?? probeTunnel
  const checkEvery = opts.checkEveryMs ?? 20_000
  const searchEvery = opts.searchEveryMs ?? 5_000
  const retryMax = opts.retryMaxMs ?? 120_000
  let stopped = false
  let host: string | null = null
  let reportedMissing = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const urlOf = (h: string) => `https://${h}/`

  const deliver = async (found: string) => {
    for (let wait = Math.min(10_000, retryMax); !stopped && host === found; wait = Math.min(wait * 2, retryMax)) {
      try {
        await opts.onUrl(urlOf(found))
        return
      } catch (err) {
        log(`menu button update failed (${err instanceof Error ? err.message : String(err)}); retrying in ${wait / 1000}s`)
        await Bun.sleep(wait)
      }
    }
  }

  const tick = async () => {
    if (stopped) return
    const p = await probe(opts.metricsPort)
    const live = p.hostname && p.ready > 0 ? p.hostname : null
    if (live && live !== host) {
      log(`tunnel found: ${urlOf(live)}`)
      host = live
      reportedMissing = false
      void deliver(live)
    } else if (!live && !reportedMissing) {
      log(`no live tunnel on metrics port ${opts.metricsPort}; the Mini App is only on localhost until you start cloudflared`)
      reportedMissing = true
    }
    if (!stopped) timer = setTimeout(() => void tick(), live ? checkEvery : searchEvery)
  }
  void tick()

  return {
    stop() {
      stopped = true
      clearTimeout(timer)
    },
    currentUrl: () => (host ? urlOf(host) : null),
  }
}
