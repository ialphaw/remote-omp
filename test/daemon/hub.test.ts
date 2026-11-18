import { describe, expect, test } from 'bun:test'
import { Hub } from '../../src/daemon/hub'
import { SessionRegistry } from '../../src/daemon/registry'
import { Conn } from '../../src/daemon/socketServer'
import type { FrontLike } from '../../src/daemon/telegram/front'
import { daemonDecoder } from '../../src/protocol/messages'

const info = { sessionId: 's1', title: 't', cwd: '/c', model: 'm', thinking: 'h' }

function fakeFront() {
  const calls: string[] = []
  const front: FrontLike = {
    sessionConnected: async r => { calls.push(`connected:${r.info.sessionId}`) },
    sessionEvent: async (_r, ev) => { calls.push(`event:${ev.kind}`) },
    request: async (_r, req) => { calls.push(`request:${req.requestId}`) },
    requestSettled: async (_r, id, by) => { calls.push(`settled:${id}:${by}`) },
    sessionOffline: async r => { calls.push(`offline:${r.info.sessionId}`) },
  }
  return { front, calls }
}

function wiredConn() {
  const out: string[] = []
  const conn = new Conn(s => out.push(s))
  const commands = () => out.flatMap(s => daemonDecoder().push(s).messages)
  return { conn, commands }
}

const tick = () => new Promise(r => setTimeout(r, 0))

describe('Hub', () => {
  test('marks a session stale when its extension build differs from the code on disk', () => {
    const registry = new SessionRegistry()
    const hub = new Hub(registry, fakeFront().front, () => {}, () => 'abc123')
    const a = wiredConn().conn
    const b = wiredConn().conn
    hub.hello(a, { ...info, sessionId: 'old', build: 'zzz999' })
    hub.hello(b, { ...info, sessionId: 'new', build: 'abc123' })
    hub.hello(wiredConn().conn, { ...info, sessionId: 'ancient' })
    expect([registry.get('old')?.stale, registry.get('new')?.stale, registry.get('ancient')?.stale]).toEqual([true, false, true])
  })

  test('routes hello, events, requests and close to registry and front', async () => {
    const registry = new SessionRegistry()
    const { front, calls } = fakeFront()
    const hub = new Hub(registry, front, () => {})
    const { conn } = wiredConn()
    conn.sessionId = 's1'
    hub.hello(conn, info)
    hub.event(conn, { kind: 'run_start', at: 1 })
    hub.request(conn, 'q1', { kind: 'ask', html: '' })
    hub.settled(conn, 'q1', 'mac')
    hub.settled(conn, 'q1', 'mac')
    hub.closed(conn)
    await tick()
    expect(calls).toEqual(['connected:s1', 'event:run_start', 'request:q1', 'settled:q1:mac', 'offline:s1'])
    expect(registry.get('s1')?.connected).toBe(false)
  })

  test('sendCommand correlates acks; offline sessions fail fast', async () => {
    const hub = new Hub(new SessionRegistry(), fakeFront().front, () => {})
    expect(await hub.sendCommand('nope', { kind: 'abort' })).toEqual({ ok: false, error: 'session offline' })
    const { conn, commands } = wiredConn()
    conn.sessionId = 's1'
    hub.hello(conn, info)
    const pending = hub.sendCommand('s1', { kind: 'abort' })
    const sent = commands()[0]!
    conn.resolveAck(sent.commandId, { ok: true })
    expect(await pending).toEqual({ ok: true })
  })

  test('a successful remote answer settles the request as remote', async () => {
    const registry = new SessionRegistry()
    const { front, calls } = fakeFront()
    const hub = new Hub(registry, front, () => {})
    const { conn, commands } = wiredConn()
    conn.sessionId = 's1'
    hub.hello(conn, info)
    hub.request(conn, 'q1', { kind: 'ask', html: '' })
    const pending = hub.sendCommand('s1', { kind: 'answer_ask', requestId: 'q1', answer: 'x' })
    conn.resolveAck(commands()[0]!.commandId, { ok: true })
    await pending
    await tick()
    expect(calls).toContain('settled:q1:remote')
    expect(registry.get('s1')?.requests.size).toBe(0)
  })

  test('closing a connection fails its pending commands', async () => {
    const hub = new Hub(new SessionRegistry(), fakeFront().front, () => {})
    const { conn } = wiredConn()
    conn.sessionId = 's1'
    hub.hello(conn, info)
    const pending = hub.sendCommand('s1', { kind: 'abort' })
    conn.failAll('session disconnected')
    hub.closed(conn)
    expect(await pending).toEqual({ ok: false, error: 'session disconnected' })
  })

  test('a stale connection closing does not mark a reconnected session offline', async () => {
    const registry = new SessionRegistry()
    const { front, calls } = fakeFront()
    const hub = new Hub(registry, front, () => {})
    const a = wiredConn().conn
    const b = wiredConn().conn
    a.sessionId = 's1'
    b.sessionId = 's1'
    hub.hello(a, info)
    hub.hello(b, info)
    hub.closed(a)
    await tick()
    expect(calls).not.toContain('offline:s1')
    expect(registry.get('s1')?.connected).toBe(true)
  })
  test('switching sessions disconnects and unmaps the previous session', async () => {
    const registry = new SessionRegistry()
    const { front, calls } = fakeFront()
    const hub = new Hub(registry, front, () => {})
    const { conn } = wiredConn()
    conn.sessionId = 's1'
    hub.hello(conn, info)

    conn.sessionId = 's2'
    hub.hello(conn, { ...info, sessionId: 's2' })
    await tick()

    expect(registry.get('s1')?.connected).toBe(false)
    expect(calls).toContain('offline:s1')
    expect(await hub.sendCommand('s1', { kind: 'abort' })).toEqual({ ok: false, error: 'session offline' })
  })
})
