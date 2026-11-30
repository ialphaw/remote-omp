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
    const w = watchTunnel({ metricsPort: metrics.port!, hostname: 'omp.example.com', onUrl: u => { urls.push(u) }, log: () => {}, checkEveryMs: 5, searchEveryMs: 5 })
    await until(() => urls.length === 1)
    w.stop()
    expect(urls).toEqual(['https://omp.example.com/'])
    expect(asked).not.toContain('/quicktunnel')
    // A quick tunnel's empty hostname (as a named tunnel's metrics report) is no address at all.
    expect(await probeTunnel(metrics.port!)).toEqual({ hostname: null, ready: 4 })
  } finally {
    metrics.stop(true)
  }
})
