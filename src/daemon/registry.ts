import type { FinishedJob, JobInfo, RequestPayload, SessionEvent, SessionInfo, SubagentInfo, TodoPhase, ToolImage, Usage } from '../protocol/messages'
import { formatDuration, truncate } from './telegram/format'

/** Only the newest tool calls keep their images, so a long session cannot pile up hundreds of megabytes. */
const IMAGE_ITEMS_MAX = 30
const FINISHED_SUBAGENTS_MAX = 20
/** Events that are the conversation itself: a prompt, a reply, a tool call, a turn starting or ending, an error. */
const ACTIVITY = new Set<SessionEvent['kind']>(['run_start', 'user_message', 'queue', 'assistant_message', 'tool_start', 'tool_end', 'turn_done', 'error', 'compaction', 'approval_waiting'])
/** How long an offline session stays in the list (the phone can also swipe it away sooner). */
export const OFFLINE_KEEP_MS = 24 * 60 * 60 * 1000

function capImages(timeline: TimelineItem[]): void {
  let kept = 0
  for (let n = timeline.length - 1; n >= 0; n--) {
    const item = timeline[n]!
    if (!item.images) continue
    if (kept < IMAGE_ITEMS_MAX) kept++
    else delete item.images
  }
}

export type SessionStatus = 'working' | 'idle' | 'waiting' | 'offline'

export interface TimelineItem {
  /** Unique within the session for the daemon's lifetime; the Mini App keys expanded tool calls by it. */
  id: number
  at: number
  kind: 'user' | 'assistant' | 'tool' | 'notice' | 'btw'
  text: string
  isError?: boolean
  /** Tool items: OMP's call id, the full call, and the output (kept out of the polled timeline; fetched on expand). */
  toolCallId?: string
  detail?: string
  output?: string
  images?: ToolImage[]
  /** Status pills: a compaction running, done, or failed, and a background job that finished or failed. */
  badge?: 'compacting' | 'compacted' | 'compaction-failed' | 'job-done' | 'job-failed'
  /** Side questions (/btw): the question, its id, and whether the answer is still coming (`text` is the answer). */
  question?: string
  btwId?: string
  answering?: boolean
}

type NewItem = Omit<TimelineItem, 'id'>

export interface PendingRequest {
  requestId: string
  payload: RequestPayload
  createdAt: number
}

export type SubagentView = SubagentInfo & { timeline: string[] }

export interface SessionRecord {
  info: SessionInfo
  connected: boolean
  running: boolean
  compacting: boolean
  /** When the running compaction started (ms); null when none is running. */
  compactingSince: number | null
  /** How long the last finished compaction took (ms). */
  lastCompactionMs: number
  model: string
  thinking: string
  modes: string
  usage: Usage
  todos: TodoPhase[]
  currentTool: string | null
  runStartedAt: number | null
  lastActivity: number
  /** When it went offline; null while connected. Offline sessions are forgotten OFFLINE_KEEP_MS later. */
  offlineSince: number | null
  rev: number
  lastSummary: string
  viewedAt: number
  timeline: TimelineItem[]
  /** Last assigned TimelineItem id. */
  seq: number
  subagents: Map<string, SubagentView>
  /** Background jobs (async bash/eval) still running; the agent picks up each result when it finishes. */
  jobs: JobInfo[]
  /** Your messages sent while the agent worked that it has not read yet, oldest first (the extension's list). */
  queued: string[]
  requests: Map<string, PendingRequest>
  /** toolCallId -> toolName for approvals waiting on the Mac. */
  approvals: Map<string, string>
  lastTurnText: string
  /** The OMP process runs older remote-omp code than what is on disk (set by the Hub on hello). */
  stale: boolean
}

export function statusOf(r: SessionRecord): SessionStatus {
  if (!r.connected) return 'offline'
  if (r.requests.size > 0 || r.approvals.size > 0) return 'waiting'
  // A compaction can take many minutes on a long session; it counts as work in progress, not idle.
  return r.running || r.compacting ? 'working' : 'idle'
}

export class SessionRegistry {
  private readonly sessions = new Map<string, SessionRecord>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly timelineMax = 500,
  ) {}

  connect(info: SessionInfo): SessionRecord {
    const existing = this.sessions.get(info.sessionId)
    if (existing) {
      existing.info = info
      existing.model = info.model
      existing.thinking = info.thinking
      existing.connected = true
      existing.offlineSince = null
      existing.running = false
      existing.currentTool = null
      existing.requests.clear()
      existing.approvals.clear()
      existing.subagents.clear()
      existing.jobs = []
      existing.queued = []
      // A reconnect is not activity: the history it resends says when the session last did something.
      this.bump(existing)
      return existing
    }
    const rec: SessionRecord = {
      info,
      connected: true,
      running: false,
      compacting: false,
      compactingSince: null,
      lastCompactionMs: 0,
      model: info.model,
      thinking: info.thinking,
      modes: 'none',
      usage: { costUsd: 0, contextPercent: null },
      todos: [],
      currentTool: null,
      runStartedAt: null,
      lastActivity: this.now(),
      offlineSince: null,
      timeline: [],
      seq: 0,
      subagents: new Map(),
      jobs: [],
      queued: [],
      requests: new Map(),
      approvals: new Map(),
      lastTurnText: '',
      rev: 0,
      lastSummary: '',
      viewedAt: 0,
      stale: false,
    }
    this.sessions.set(info.sessionId, rec)
    this.bump(rec)
    return rec
  }

  disconnect(sessionId: string): SessionRecord | undefined {
    const rec = this.sessions.get(sessionId)
    if (!rec) return undefined
    rec.connected = false
    rec.offlineSince = this.now()
    rec.running = false
    rec.compacting = false
    rec.compactingSince = null
    rec.currentTool = null
    rec.runStartedAt = null
    rec.requests.clear()
    rec.approvals.clear()
    rec.jobs = []
    rec.queued = []
    this.bump(rec)
    return rec
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId)
  }

  /** All sessions, newest activity first. Drops sessions offline for over OFFLINE_KEEP_MS. */
  list(): SessionRecord[] {
    const now = this.now()
    for (const [id, r] of this.sessions) if (r.offlineSince !== null && now - r.offlineSince > OFFLINE_KEEP_MS) this.sessions.delete(id)
    return [...this.sessions.values()].sort((a, b) => b.lastActivity - a.lastActivity)
  }

  /** Removes an offline session (swiped away on the phone). A live one stays: false. */
  forget(sessionId: string): boolean {
    const rec = this.sessions.get(sessionId)
    if (!rec || rec.connected) return false
    return this.sessions.delete(sessionId)
  }

  setSummary(sessionId: string, text: string): void {
    const rec = this.sessions.get(sessionId)
    if (!rec) return
    rec.lastSummary = text
    this.bump(rec)
  }

  markViewed(sessionId: string): void {
    const rec = this.sessions.get(sessionId)
    if (!rec) return
    rec.viewedAt = this.now()
  }

  applyEvent(sessionId: string, ev: SessionEvent): SessionRecord | undefined {
    const rec = this.sessions.get(sessionId)
    if (!rec) return undefined
    const now = this.now()
    // Only the conversation counts as activity (it orders the session list and says "idle 5m"): status, usage,
    // todo, subagent and running-job updates do not, nor a reconnect.
    if (ACTIVITY.has(ev.kind)) rec.lastActivity = now
    switch (ev.kind) {
      case 'run_start':
        rec.running = true
        rec.runStartedAt = ev.at
        rec.currentTool = null
        break
      case 'user_message':
        this.push(rec, { at: now, kind: 'user', text: ev.text })
        break
      case 'queue':
        rec.queued = ev.items
        for (const text of ev.unsent ?? [])
          this.push(rec, { at: now, kind: 'notice', text: `Not sent: the run stopped before the agent read “${text.length > 80 ? `${text.slice(0, 79)}…` : text}”`, isError: true })
        break
      case 'btw': {
        // One item per question, filled in as the answer streams; not part of the conversation (OMP keeps no record).
        let item = rec.timeline.find(t => t.btwId === ev.id)
        if (!item) {
          this.push(rec, { at: now, kind: 'btw', text: '', question: ev.question, btwId: ev.id })
          item = rec.timeline.at(-1)!
        }
        item.text = ev.error ?? ev.answer
        item.isError = ev.error ? true : undefined
        item.answering = !ev.done
        break
      }
      case 'assistant_message':
        this.push(rec, { at: now, kind: 'assistant', text: ev.text })
        break
      case 'tool_start':
        // A tool only runs inside a turn. A session that reconnected mid-run (daemon restart, network drop) sent no
        // run_start, and would show idle (green) while it works.
        if (!rec.running) {
          rec.running = true
          rec.runStartedAt ??= now
        }
        rec.currentTool = ev.summary ? `${ev.toolName} ${ev.summary}` : ev.toolName
        this.push(rec, { at: now, kind: 'tool', text: rec.currentTool, toolCallId: ev.toolCallId, detail: ev.detail })
        break
      case 'tool_end': {
        rec.currentTool = null
        let item: TimelineItem | undefined
        for (let n = rec.timeline.length - 1; n >= 0 && !item; n--) if (rec.timeline[n]!.toolCallId === ev.toolCallId) item = rec.timeline[n]
        if (item) {
          item.output = ev.output
          if (ev.images?.length) {
            item.images = ev.images
            capImages(rec.timeline)
          }
          if (ev.isError) item.isError = true
        } else if (ev.isError) this.push(rec, { at: now, kind: 'tool', text: `${ev.toolName} failed`, isError: true, output: ev.output })
        break
      }
      case 'todos':
        rec.todos = ev.phases
        break
      case 'usage':
        rec.usage = ev.usage
        break
      case 'state':
        rec.model = ev.model
        rec.thinking = ev.thinking
        rec.modes = ev.modes
        if (ev.title) rec.info = { ...rec.info, title: ev.title }
        break
      case 'error':
        this.push(rec, { at: now, kind: 'notice', text: ev.message, isError: true })
        break
      case 'approval_waiting':
        rec.approvals.set(ev.toolCallId, ev.toolName)
        break
      case 'approval_resolved':
        rec.approvals.delete(ev.toolCallId)
        break
      case 'compaction': {
        if (ev.phase === 'start') {
          rec.compacting = true
          rec.compactingSince = now
          this.push(rec, { at: now, kind: 'notice', text: 'Compaction started', badge: 'compacting' })
          break
        }
        rec.lastCompactionMs = rec.compactingSince === null ? 0 : now - rec.compactingSince
        rec.compacting = false
        rec.compactingSince = null
        // One line per compaction: the "started" line turns into the result instead of a second line below it.
        const done = { text: compactionResult(ev, rec.lastCompactionMs), isError: Boolean(ev.error), badge: ev.error ? 'compaction-failed' as const : 'compacted' as const }
        const line = [...rec.timeline].reverse().find(t => t.badge === 'compacting')
        if (line) Object.assign(line, done)
        else this.push(rec, { at: now, kind: 'notice', ...done })
        break
      }
      case 'turn_done':
        rec.running = false
        rec.runStartedAt = null
        rec.currentTool = null
        rec.lastTurnText = ev.fullText
        break
      case 'history':
        // Replace, not append: the extension resends the whole branch on every hello.
        rec.timeline = ev.items.slice(-this.timelineMax).map(i => ({ ...i, id: ++rec.seq }))
        // The resent history carries OMP's own timestamps: the last one is when the session last did something.
        rec.lastActivity = Math.max(0, ...ev.items.map(i => i.at || 0)) || rec.lastActivity
        capImages(rec.timeline)
        break
      case 'subagent': {
        const prev = rec.subagents.get(ev.agent.id)
        rec.subagents.set(ev.agent.id, { ...ev.agent, timeline: prev?.timeline ?? [] })
        // Keep every running agent but only the newest finished ones, so a long session's list stays readable.
        const finished = [...rec.subagents.values()].filter(s => s.status !== 'running')
        for (const old of finished.slice(0, Math.max(0, finished.length - FINISHED_SUBAGENTS_MAX))) rec.subagents.delete(old.id)
        break
      }
      case 'subagent_message': {
        const s = rec.subagents.get(ev.id)
        if (!s) break
        s.timeline.push(ev.text)
        if (s.timeline.length > 50) s.timeline.splice(0, s.timeline.length - 50)
        break
      }
      case 'jobs':
        rec.jobs = ev.running
        for (const job of ev.finished) {
          this.push(rec, { at: now, kind: 'notice', text: jobResult(job), isError: job.status === 'failed', badge: job.status === 'failed' ? 'job-failed' : 'job-done' })
          rec.lastActivity = now
        }
        break
    }
    this.bump(rec)
    return rec
  }

  addRequest(sessionId: string, requestId: string, payload: RequestPayload): PendingRequest | undefined {
    const rec = this.sessions.get(sessionId)
    if (!rec) return undefined
    const req: PendingRequest = { requestId, payload, createdAt: this.now() }
    rec.requests.set(requestId, req)
    rec.lastActivity = req.createdAt
    this.bump(rec)
    return req
  }

  settleRequest(sessionId: string, requestId: string): PendingRequest | undefined {
    const rec = this.sessions.get(sessionId)
    const req = rec?.requests.get(requestId)
    if (!rec || !req) return undefined
    rec.requests.delete(requestId)
    this.bump(rec)
    return req
  }

  item(sessionId: string, id: number): TimelineItem | undefined {
    return this.sessions.get(sessionId)?.timeline.find(t => t.id === id)
  }

  private bump(rec: SessionRecord): void {
    rec.rev++
  }

  private push(rec: SessionRecord, item: NewItem): void {
    rec.timeline.push({ ...item, id: ++rec.seq })
    if (rec.timeline.length > this.timelineMax) rec.timeline.splice(0, rec.timeline.length - this.timelineMax)
  }
}

const kTokens = (n: number) => `${Math.round(n / 1000)}K`

/** One line for the chat and the Telegram card: what the compaction did and how long it took. */
export function compactionResult(ev: { tokensBefore?: number; tokensAfter?: number; error?: string }, ms: number): string {
  const took = ms > 0 ? ` · ${formatDuration(ms)}` : ''
  if (ev.error) return `Compaction failed${took}: ${ev.error}`
  if (ev.tokensBefore && ev.tokensAfter !== undefined) {
    // OMP can finish without shrinking anything (e.g. nothing old enough to summarise); say so instead of "compacted".
    if (ev.tokensAfter >= ev.tokensBefore * 0.95) return `Compaction done${took} · context unchanged (${kTokens(ev.tokensAfter)})`
    return `Compaction done${took} · ${kTokens(ev.tokensBefore)} → ${kTokens(ev.tokensAfter)}`
  }
  return `Compaction done${took}`
}

/** One line for the chat when a background job ends: how it ended, how long it ran, and what it was. */
export function jobResult(job: FinishedJob): string {
  const what = job.status === 'completed' ? 'done' : job.status
  const took = job.endedAt > job.startedAt ? ` · ${formatDuration(job.endedAt - job.startedAt)}` : ''
  return `Background job ${what}${took} · ${truncate(job.label.replace(/\s+/g, ' ').trim(), 60)}`
}
