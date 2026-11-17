import type { Ack, Command, RequestPayload, SessionEvent, SessionInfo } from '../protocol/messages'
import type { SessionRegistry } from './registry'
import type { Conn, ConnectionHandlers } from './socketServer'
import type { FrontLike } from './telegram/front'

export class Hub implements ConnectionHandlers {
  private readonly conns = new Map<string, Conn>()

  constructor(
    private readonly registry: SessionRegistry,
    private readonly front: FrontLike,
    private readonly log: (m: string) => void,
  ) {}

  hello(conn: Conn, info: SessionInfo): void {
    const prev = this.conns.get(info.sessionId)
    if (prev && prev !== conn) prev.failAll('replaced by a newer connection')
    this.conns.set(info.sessionId, conn)
    const rec = this.registry.connect(info)
    this.bg(this.front.sessionConnected(rec))
  }

  event(conn: Conn, ev: SessionEvent): void {
    const id = this.owned(conn)
    if (!id) return
    const rec = this.registry.applyEvent(id, ev)
    if (rec) this.bg(this.front.sessionEvent(rec, ev))
  }

  request(conn: Conn, requestId: string, payload: RequestPayload): void {
    const id = this.owned(conn)
    if (!id) return
    const req = this.registry.addRequest(id, requestId, payload)
    const rec = this.registry.get(id)
    if (req && rec) this.bg(this.front.request(rec, req))
  }

  settled(conn: Conn, requestId: string, by: 'mac' | 'remote'): void {
    const id = this.owned(conn)
    if (id) this.settle(id, requestId, by)
  }

  closed(conn: Conn): void {
    const id = conn.sessionId
    if (!id || this.conns.get(id) !== conn) return
    this.conns.delete(id)
    const rec = this.registry.disconnect(id)
    if (rec) this.bg(this.front.sessionOffline(rec))
  }

  async sendCommand(sessionId: string, command: Command): Promise<Ack> {
    const conn = this.conns.get(sessionId)
    if (!conn) return { ok: false, error: 'session offline' }
    const ack = await conn.sendCommand(command)
    if (ack.ok && (command.kind === 'answer_ask' || command.kind === 'resolve_plan')) this.settle(sessionId, command.requestId, 'remote')
    return ack
  }

  private settle(sessionId: string, requestId: string, by: 'mac' | 'remote'): void {
    const req = this.registry.settleRequest(sessionId, requestId)
    const rec = this.registry.get(sessionId)
    if (req && rec) this.bg(this.front.requestSettled(rec, requestId, by))
  }

  private owned(conn: Conn): string | null {
    const id = conn.sessionId
    return id && this.conns.get(id) === conn ? id : null
  }

  private bg(p: Promise<void>): void {
    p.catch(err => this.log(`front failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`))
  }
}
