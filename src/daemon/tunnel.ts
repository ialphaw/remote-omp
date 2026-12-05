import type { BotApi } from './telegram/api'

export interface TunnelProbe {
  /** Quick-tunnel hostname from cloudflared's metrics server (empty for a named tunnel); null when nothing answers. */
  hostname: string | null
  /** Live edge connections; 0 after a network change leaves the process up but disconnected. */
  ready: number
}

/**
 * Asks cloudflared's metrics server for the tunnel's state. `fixedHostname`: a named tunnel on your own domain, which
 * keeps its address; only whether it is connected is read. cloudflared can count connections that are already dead
 * (seen behind the Mac's VPN after a network drop: `/ready` said 2 for hours while Cloudflare answered 530 / Error
 * 1033), so a named tunnel's public address is also asked: Cloudflare's 530 means it reaches no connection.
 */
export async function probeTunnel(metricsPort: number, fixedHostname?: string, publicUrl = fixedHostname ? `https://${fixedHostname}/` : undefined): Promise<TunnelProbe> {
  const get = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${metricsPort}${path}`, { signal: AbortSignal.timeout(5_000) })
    return (await res.json()) as Record<string, unknown>
  }
  let probe: TunnelProbe
  try {
    const [quick, ready] = await Promise.all([fixedHostname ? Promise.resolve<Record<string, unknown>>({}) : get('/quicktunnel'), get('/ready')])
    const hostname = fixedHostname || (typeof quick.hostname === 'string' && quick.hostname ? quick.hostname : null)
    probe = { hostname, ready: Number(ready.readyConnections ?? 0) }
  } catch {
    return { hostname: null, ready: 0 }
  }
  if (probe.ready > 0 && publicUrl) {
    // Only Cloudflare's own 530 counts: a timeout or no network here says nothing about the tunnel.
    const status = await fetch(publicUrl, { method: 'HEAD', signal: AbortSignal.timeout(10_000) }).then(r => r.status, () => 0)
    if (status === 530) probe.ready = 0
  }
  return probe
}

/**
 * The cloudflared command for the Mini App. With `hostname` it is the named tunnel `remote-omp` on your own domain
 * (a fixed address and four edge connections, so one dropped connection does not take the app down; quick tunnels
 * have one connection and no uptime guarantee: Error 1033). HTTP/2 because QUIC hangs behind the Mac's VPN.
 */
export function tunnelCommand(httpPort: number, metricsPort: number, hostname?: string): string {
  const base = `cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:${metricsPort}`
  return hostname
    ? `${base} run --url http://127.0.0.1:${httpPort} ${NAMED_TUNNEL}`
    : `${base} --url http://127.0.0.1:${httpPort}`
}

/** The named tunnel's name (`cloudflared tunnel create remote-omp`; DNS: `cloudflared tunnel route dns remote-omp <host>`). */
export const NAMED_TUNNEL = 'remote-omp'

/** Per-chat button applies immediately; the bot-wide default takes about a minute to reach clients. */
export async function setMenuButton(api: BotApi, chatId: number, url: string): Promise<void> {
  const menu_button = { type: 'web_app', text: 'OMP', web_app: { url } }
  await api.call('setChatMenuButton', { chat_id: chatId, menu_button })
  await api.call('setChatMenuButton', { menu_button })
}

export interface TunnelWatchOptions {
  metricsPort: number
  /** A named tunnel's fixed hostname (TUNNEL_HOSTNAME); unset for a quick tunnel. */
  hostname?: string
  onUrl: (url: string) => void | Promise<void>
  log?: (m: string) => void
  probe?: (metricsPort: number, fixedHostname?: string) => Promise<TunnelProbe>
  checkEveryMs?: number
  searchEveryMs?: number
  retryMaxMs?: number
  /**
   * Restarts cloudflared. Called when it has been running but without a single edge connection for `stuckAfterMs`:
   * after a long network drop it stops retrying ("no free edge addresses left") and stays down even once the
   * network is back.
   */
  onStuck?: () => void | Promise<void>
  stuckAfterMs?: number
  now?: () => number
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
  const now = opts.now ?? Date.now
  const stuckAfter = opts.stuckAfterMs ?? 180_000
  /** Since when cloudflared has answered on its metrics port with no edge connection; null while connected or not running. */
  let downSince: number | null = null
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
    const p = await probe(opts.metricsPort, opts.hostname)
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
    // Running (its metrics answer) but connected nowhere: give it a few minutes to reconnect, then restart it.
    if (p.hostname !== null && p.ready === 0) {
      downSince ??= now()
      if (opts.onStuck && now() - downSince >= stuckAfter) {
        log(`tunnel running but disconnected for ${Math.round((now() - downSince) / 1000)}s; restarting it`)
        downSince = null
        await Promise.resolve(opts.onStuck()).catch(err => log(`tunnel restart failed: ${err instanceof Error ? err.message : String(err)}`))
      }
    } else downSince = null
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
