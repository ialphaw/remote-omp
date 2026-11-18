import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bridge, type BridgeState } from '../../src/extension/bridge'
import { encode, extDecoder, type ExtToDaemon } from '../../src/protocol/messages'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const sockPath = () => { const d = mkdtempSync(join(tmpdir(), 'romp-')); dirs.push(d); return join(d, 's.sock') }
const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!cond()) { if (Date.now() > end) throw new Error('timeout'); await Bun.sleep(10) }
}

function server(path: string) {
  const received: ExtToDaemon[] = []
  const sockets: { write(s: string): void; end(): void }[] = []
  const decoder = extDecoder()
  const srv = Bun.listen({
    unix: path,
    socket: {
      open(s) { sockets.push(s) },
      data(_s, buf) { received.push(...decoder.push(buf.toString()).messages) },
    },
  })
  return { srv, received, sockets }
}

describe('Bridge', () => {
  test('connects, sends, and receives commands', async () => {
    const path = sockPath()
    const s = server(path)
    const commands: unknown[] = []
    let connectedCalls = 0
    const b = new Bridge({ path, onCommand: (id, c) => commands.push([id, c]), onConnected: () => connectedCalls++, onState: () => {} })
    b.start()
    await until(() => b.connected)
    expect(connectedCalls).toBe(1)
    b.send({ type: 'bye' })
    await until(() => s.received.length === 1)
    s.sockets[0]!.write(encode({ type: 'command', commandId: 'c1', command: { kind: 'abort' } }))
    await until(() => commands.length === 1)
    expect(commands).toEqual([['c1', { kind: 'abort' }]])
    b.stop()
    s.srv.stop(true)
  })

  test('retries until the daemon appears', async () => {
    const path = sockPath()
    const states: BridgeState[] = []
    const b = new Bridge({ path, onCommand: () => {}, onConnected: () => {}, onState: st => states.push(st), retryEveryMs: 50 })
    b.start()
    await until(() => states.includes('retrying'))
    const s = server(path)
    await until(() => b.connected)
    b.stop()
    s.srv.stop(true)
  })

  test('keeps retrying past a long outage, backing off up to maxRetryMs', async () => {
    const path = sockPath()
    const dials: number[] = []
    const b = new Bridge({ path, onCommand: () => {}, onConnected: () => {}, onState: st => { if (st === 'retrying') dials.push(Date.now()) }, retryEveryMs: 10, maxRetryMs: 40 })
    b.start()
    await until(() => dials.length >= 6)
    const gaps = dials.slice(1).map((t, i) => t - dials[i]!)
    expect(gaps.slice(-2).every(g => g >= 35 && g < 200)).toBe(true)
    const s = server(path)
    await until(() => b.connected)
    b.stop()
    s.srv.stop(true)
  })

  test('reconnects after the daemon restarts', async () => {
    const path = sockPath()
    let s = server(path)
    let connectedCalls = 0
    const b = new Bridge({ path, onCommand: () => {}, onConnected: () => connectedCalls++, onState: () => {}, retryEveryMs: 50 })
    b.start()
    await until(() => connectedCalls === 1)
    s.srv.stop(true)
    rmSync(path, { force: true })
    await until(() => !b.connected)
    s = server(path)
    await until(() => connectedCalls === 2)
    b.stop()
    s.srv.stop(true)
  })
})
