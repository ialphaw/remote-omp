import type { Ack, Command, RequestPayload, SessionEvent, SessionInfo } from '../protocol/messages'
import type { SessionRegistry } from './registry'
import type { Conn, ConnectionHandlers } from './socketServer'
import type { FrontLike } from './telegram/front'

export class Hub implements ConnectionHandlers {
  private readonly conns = new Map<string, Conn>()
  private readonly connSessions = new Map<Conn, string>()
  private readonly frontQueues = new Map<string, Promise<void>>()

  constructor(
    private readonly registry: SessionRegistry,
    private readonly front: FrontLike,
    private readonly log: (m: string) => void,
    /** Fingerprint of the extension code on disk now; read per hello so extension edits count without a daemon restart. */
    private readonly currentBuild: () => string | undefined = () => undefined,
  ) {}

  hello(conn: Conn, info: SessionInfo): void {
    const oldId = this.connSessions.get(conn)
    if (oldId && oldId !== info.sessionId) {
      if (this.conns.get(oldId) === conn) this.conns.delete(oldId)
      const oldRec = this.registry.disconnect(oldId)
      if (oldRec) this.bg(oldId, () => this.front.sessionOffline(oldRec))
    }

    const prev = this.conns.get(info.sessionId)
    if (prev && prev !== conn) prev.failAll('replaced by a newer connection')
    this.conns.set(info.sessionId, conn)
    this.connSessions.set(conn, info.sessionId)
    const rec = this.registry.connect(info)
    const build = this.currentBuild()
    rec.stale = build !== undefined && info.build !== build
    this.bg(info.sessionId, () => this.front.sessionConnected(rec))
  }

  event(conn: Conn, ev: SessionEvent): void {
    const id = this.owned(conn)
    if (!id) return
    const rec = this.registry.applyEvent(id, ev)
    if (rec) this.bg(id, () => this.front.sessionEvent(rec, ev))
  }

  request(conn: Conn, requestId: string, payload: RequestPayload): void {
    const id = this.owned(conn)
    if (!id) return
    const req = this.registry.addRequest(id, requestId, payload)
    const rec = this.registry.get(id)
    if (req && rec) this.bg(id, () => this.front.request(rec, req))
  }

  settled(conn: Conn, requestId: string, by: 'mac' | 'remote'): void {
    const id = this.owned(conn)
    if (id) this.settle(id, requestId, by)
  }

  closed(conn: Conn): void {
    const id = this.connSessions.get(conn)
    if (!id) return
    this.connSessions.delete(conn)
    if (this.conns.get(id) !== conn) return
    this.conns.delete(id)
    const rec = this.registry.disconnect(id)
    if (rec) this.bg(id, () => this.front.sessionOffline(rec))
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
    if (req && rec) this.bg(sessionId, () => this.front.requestSettled(rec, requestId, by))
  }

  private owned(conn: Conn): string | null {
    const id = this.connSessions.get(conn)
    return id && this.conns.get(id) === conn ? id : null
  }

  private bg(sessionId: string, action: () => Promise<void>): void {
    const previous = this.frontQueues.get(sessionId) ?? Promise.resolve()
    const next = previous.then(action).catch(err => {
      this.log(`front failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
    })
    this.frontQueues.set(sessionId, next)
    void next.then(() => {
      if (this.frontQueues.get(sessionId) === next) this.frontQueues.delete(sessionId)
    })
  }
}
