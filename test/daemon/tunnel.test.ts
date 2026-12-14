import { expect, test } from 'bun:test'
import { probeTunnel, setMenuButton, tunnelCommand, watchTunnel, type TunnelProbe } from '../../src/daemon/tunnel'
import type { BotApi } from '../../src/daemon/telegram/api'

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!cond()) { if (Date.now() > end) throw new Error('timeout'); await Bun.sleep(5) }
}

test('reports a live tunnel once, then follows a hostname change', async () => {
  const probes: TunnelProbe[] = [
    { hostname: null, ready: 0 },
    { hostname: 'a.trycloudflare.com', ready: 0 },
    { hostname: 'a.trycloudflare.com', ready: 4 },
    { hostname: 'a.trycloudflare.com', ready: 4 },
    { hostname: 'b.trycloudflare.com', ready: 4 },
  ]
  const urls: string[] = []
  const w = watchTunnel({
    metricsPort: 1, onUrl: u => { urls.push(u) }, log: () => {},
    probe: async () => probes.shift() ?? { hostname: 'b.trycloudflare.com', ready: 4 },
    checkEveryMs: 5, searchEveryMs: 5,
  })
  await until(() => urls.length === 2)
  w.stop()
  expect(urls).toEqual(['https://a.trycloudflare.com/', 'https://b.trycloudflare.com/'])
  expect(w.currentUrl()).toBe('https://b.trycloudflare.com/')
})

test('retries onUrl failures until accepted', async () => {
  let attempts = 0
  const w = watchTunnel({
    metricsPort: 1, log: () => {},
    onUrl: () => { attempts++; if (attempts < 3) throw new Error('telegram down') },
    probe: async () => ({ hostname: 'c.trycloudflare.com', ready: 1 }),
    checkEveryMs: 1000, searchEveryMs: 1000, retryMaxMs: 5,
  })
  await until(() => attempts === 3)
  w.stop()
})

test('menu button is set for the chat and as the default', async () => {
  const calls: unknown[] = []
  const api = { call: async (m: string, p: unknown) => { calls.push([m, p]); return true } } as unknown as BotApi
  await setMenuButton(api, 42, 'https://x/')
  const menu_button = { type: 'web_app', text: 'OMP', web_app: { url: 'https://x/' } }
  expect(calls).toEqual([['setChatMenuButton', { chat_id: 42, menu_button }], ['setChatMenuButton', { menu_button }]])
})

test('tunnel command matches the documented one', () => {
  expect(tunnelCommand(4122, 4123)).toBe('cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:4123 --url http://127.0.0.1:4122')
})

test('a named tunnel cloudflared counts as connected but Cloudflare answers 530 for is reported disconnected', async () => {
  let publicStatus = 530
  const metrics = Bun.serve({ port: 0, fetch: () => Response.json({ status: 200, readyConnections: 2 }) })
  const site = Bun.serve({ port: 0, fetch: () => new Response('error code: 1033', { status: publicStatus }) })
  try {
    const url = `http://127.0.0.1:${site.port}/`
    const port = metrics.port!
    expect(await probeTunnel(port, 'omp.example.com', url)).toEqual({ hostname: 'omp.example.com', ready: 0 })
    publicStatus = 200
    expect(await probeTunnel(port, 'omp.example.com', url)).toEqual({ hostname: 'omp.example.com', ready: 2 })
    // Unreachable from here (no network): says nothing about the tunnel.
    expect(await probeTunnel(port, 'omp.example.com', 'http://127.0.0.1:9/')).toEqual({ hostname: 'omp.example.com', ready: 2 })
  } finally {
    metrics.stop(true)
    site.stop(true)
  }
})

test('a tunnel running but disconnected for minutes is restarted; connected, or not running at all, is left alone', async () => {
  let t = 0
  let p: TunnelProbe = { hostname: 'omp.example.com', ready: 2 }
  const restarts: number[] = []
  const w = watchTunnel({
    metricsPort: 1, hostname: 'omp.example.com', log: () => {}, onUrl: () => {},
    probe: async () => p, now: () => t, onStuck: () => { restarts.push(t) },
    checkEveryMs: 2, searchEveryMs: 2, stuckAfterMs: 1000,
  })
  const step = async (to: number) => { t = to; await Bun.sleep(15) }
  await step(100)
  // The network dropped: cloudflared answers, no edge connections.
  p = { hostname: 'omp.example.com', ready: 0 }
  await step(200)
  await step(900)
  expect(restarts).toEqual([])
  await step(1300)
  expect(restarts).toEqual([1300])
  // Still down after the restart: the next one waits a full window again.
  await step(1800)
  expect(restarts).toEqual([1300])
  // Not running at all (launchd restarts it): no restart from here; nor once reconnected.
  p = { hostname: null, ready: 0 }
  await step(5000)
  p = { hostname: 'omp.example.com', ready: 2 }
  await step(9000)
  w.stop()
  expect(restarts).toEqual([1300])
})

test('named tunnel: run command, and its fixed hostname is reported once connected (no /quicktunnel needed)', async () => {
  expect(tunnelCommand(4122, 4124, 'omp.example.com')).toBe('cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:4124 run --url http://127.0.0.1:4122 remote-omp')
  let ready = 0
  const asked: string[] = []
  const metrics = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      asked.push(path)
      if (path === '/ready') return Response.json({ status: ready ? 200 : 503, readyConnections: ready })
      return Response.json({ hostname: '' })
    },
  })
  try {
    expect(await probeTunnel(metrics.port!, 'omp.example.com')).toEqual({ hostname: 'omp.example.com', ready: 0 })
    ready = 4
    const urls: string[] = []
    // The public address answers from a local server: the test must not depend on the internet.
    const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') })
    const probe = (port: number, host?: string) => probeTunnel(port, host, `http://127.0.0.1:${site.port}/`)
    const w = watchTunnel({ metricsPort: metrics.port!, hostname: 'omp.example.com', probe, onUrl: u => { urls.push(u) }, log: () => {}, checkEveryMs: 5, searchEveryMs: 5 })
    await until(() => urls.length === 1)
    w.stop()
    site.stop(true)
    expect(urls).toEqual(['https://omp.example.com/'])
    expect(asked).not.toContain('/quicktunnel')
    // A quick tunnel's empty hostname (as a named tunnel's metrics report) is no address at all.
    expect(await probeTunnel(metrics.port!)).toEqual({ hostname: null, ready: 4 })
  } finally {
    metrics.stop(true)
  }
})
