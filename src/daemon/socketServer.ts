import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  encode,
  extDecoder,
  PROTOCOL_VERSION,
  type Ack,
  type Command,
  type RequestPayload,
  type SessionEvent,
  type SessionInfo,
} from '../protocol/messages'

export interface ConnectionHandlers {
  hello(conn: Conn, info: SessionInfo): void
  event(conn: Conn, ev: SessionEvent): void
  request(conn: Conn, requestId: string, payload: RequestPayload): void
  settled(conn: Conn, requestId: string, by: 'mac' | 'remote'): void
  closed(conn: Conn): void
}

export class Conn {
  sessionId: string | null = null
  private readonly acks = new Map<string, { resolve: (a: Ack) => void; timer: ReturnType<typeof setTimeout> }>()

  constructor(private readonly write: (text: string) => void) {}

  sendCommand(command: Command, timeoutMs = 15_000): Promise<Ack> {
    const commandId = randomUUID()
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.acks.delete(commandId)
        resolve({ ok: false, error: 'the session did not answer in time' })
      }, timeoutMs)
      this.acks.set(commandId, { resolve, timer })
      this.write(encode({ type: 'command', commandId, command }))
    })
  }

  resolveAck(commandId: string, ack: Ack): void {
    const p = this.acks.get(commandId)
    if (!p) return
    clearTimeout(p.timer)
    this.acks.delete(commandId)
    p.resolve(ack)
  }

  failAll(reason: string): void {
    for (const [id, p] of this.acks) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, error: reason })
      this.acks.delete(id)
    }
  }
}

export class SocketInputDecoder {
  private readonly text = new TextDecoder()
  private readonly lines = extDecoder()

  push(chunk: Uint8Array) {
    return this.lines.push(this.text.decode(chunk, { stream: true }))
  }
}

interface SocketData {
  conn: Conn
  decoder: SocketInputDecoder
}

export function startSocketServer(path: string, handlers: ConnectionHandlers, log: (m: string) => void): { stop(): void } {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  chmodSync(dirname(path), 0o700)
  if (existsSync(path)) unlinkSync(path)
  const server = Bun.listen<SocketData>({
    unix: path,
    socket: {
      open(s) {
        s.data = { conn: new Conn(text => void s.write(text)), decoder: new SocketInputDecoder() }
      },
      data(s, buf) {
        const { conn, decoder } = s.data
        const { messages, errors } = decoder.push(buf)
        for (const e of errors) log(`socket: ${e}`)
        for (const m of messages) {
          if (m.type === 'hello') {
            if (m.v !== PROTOCOL_VERSION) log(`socket: protocol v${m.v} from ${m.session.sessionId} (daemon speaks v${PROTOCOL_VERSION})`)
            conn.sessionId = m.session.sessionId
            handlers.hello(conn, m.session)
            continue
          }
          if (!conn.sessionId) {
            log(`socket: ${m.type} before hello ignored`)
            continue
          }
          if (m.type === 'event') handlers.event(conn, m.event)
          else if (m.type === 'request') handlers.request(conn, m.requestId, m.payload)
          else if (m.type === 'request_settled') handlers.settled(conn, m.requestId, m.by)
          else if (m.type === 'ack') conn.resolveAck(m.commandId, { ok: m.ok, error: m.error, data: m.data })
        }
      },
      close(s) {
        s.data.conn.failAll('session disconnected')
        handlers.closed(s.data.conn)
      },
    },
  })
  chmodSync(path, 0o600)
  return {
    stop() {
      server.stop(true)
      if (existsSync(path)) unlinkSync(path)
    },
  }
}
