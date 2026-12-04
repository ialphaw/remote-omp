import { randomUUID } from 'node:crypto'
import {
  PROTOCOL_VERSION,
  type Ack,
  type Command,
  type ExtToDaemon,
  type FinishedJob,
  type HistoryItem,
  type HistoryReason,
  type JobInfo,
  type PromptFile,
  type RequestPayload,
  type SessionChoice,
  type SessionEvent,
  type SessionInfo,
  type SubagentInfo,
  type TodoPhase,
  type ToolImage,
  type Usage,
} from '../protocol/messages'
import type { PlanReviewRequest } from './omp-types'

export interface Host {
  sessionInfo(): SessionInfo
  modes(): string
  isIdle(): boolean
  /** Whether OMP still holds queued messages the agent has not taken (`ctx.hasPendingMessages()`). */
  hasPendingMessages(): boolean
  /** `files`: what the phone attached (saved by the daemon); images go to the model inline when it can see them. */
  sendUserMessage(text: string, files?: PromptFile[]): void
  abort(): void
  setModel(spec: string): Promise<string>
  setThinking(level: string): void
  /** Resolves when OMP finishes compacting; rejects when it refuses or fails. */
  compact(focus?: string): Promise<void>
  setMode(request: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>
  resolvePlan(reviewId: string, choice: string, feedback?: string): boolean
  listModels(): string[]
  /** Sets the OMP session's name (what the TUI and the session list show). */
  rename(title: string): Promise<void>
  /** OMP's /btw: answers from the conversation so far without joining it; `onText` gets the answer as it streams. */
  sideQuestion(question: string, onText: (delta: string) => void): Promise<string>
  contextUsage(): Pick<Usage, 'contextPercent' | 'tokens' | 'contextWindow'>
  /** Entries of the session's current branch, oldest first (OMP `sessionManager.getBranch()`). */
  history(): unknown[]
  /** Cost of the session so far in USD (OMP `sessionManager.getUsageStatistics().cost`). */
  sessionCost(): number
  remoteOff(): void
  /** OMP's background and subagent (`task`) jobs, running and recently finished; null when OMP cannot say. */
  jobs(): JobSnapshot[] | null
  /** OMP's /new: this terminal starts a fresh session; resolves with its id. */
  newSession(): Promise<string>
  /** The folder's other saved sessions (what OMP's /resume lists), most recently used first. */
  listSessions(): SessionChoice[]
  /** OMP's /resume: this terminal switches to the saved session `id`; resolves with its id. */
  resumeSession(id: string): Promise<string>
}

export interface AgentMessageLike {
  role?: string
  content?: unknown
  stopReason?: string
  errorMessage?: string
  usage?: { cost?: { total?: number } }
}

export function assistantText(m: AgentMessageLike | undefined): string {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  if (!Array.isArray(m.content)) return ''
  return m.content
    .filter((b): b is { type: 'text'; text: string } => !!b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n')
}

/** Argument keys in the order that best tells you what a call does: concrete targets first, then human titles/intents. */
const SUMMARY_KEYS = ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'title', 'i', 'intent', 'op', 'code', 'input'] as const

export function summarizeToolArgs(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const o: Record<string, unknown> = { ...input }
  let pick = ''
  for (const key of SUMMARY_KEYS) {
    const v = o[key]
    if (typeof v !== 'string' || !v.trim()) continue
    // Code and patch bodies are multi-line; their first non-empty line is the readable part.
    pick = key === 'code' || key === 'input' ? (v.split('\n').find(l => l.trim()) ?? '') : v
    break
  }
  const s = pick.replace(/\s+/g, ' ').trim()
  return s.length > 120 ? `${s.slice(0, 117)}...` : s
}

const HISTORY_MAX = 200

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const b of content) if (b && typeof b === 'object' && 'type' in b && b.type === 'text' && 'text' in b && typeof b.text === 'string') parts.push(b.text)
  return parts.join('\n')
}

const DETAIL_MAX = 2_000
const OUTPUT_MAX = 4_000
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g

function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… ${text.length - max} more characters on the Mac`
}

/**
 * A reply the model gives without ending its turn: OMP agents answer a question asked mid-run by writing it to
 * `out://…` (the TUI shows it as a message). On the phone it is a message too, not a `write` tool call.
 */
export function midRunReply(toolName: string, input: unknown): string | null {
  if (toolName !== 'write' || !input || typeof input !== 'object') return null
  const { path, content } = input as { path?: unknown; content?: unknown }
  return typeof path === 'string' && path.startsWith('out://') && typeof content === 'string' && content.trim() ? content.trim() : null
}

/** The full call as you would read it in OMP: a shell command as-is, anything else as indented JSON (intent fields dropped). */
export function toolDetail(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const args: Record<string, unknown> = { ...input }
  if (typeof args.command === 'string') return cap(args.command, DETAIL_MAX)
  delete args.i
  delete args.intent
  return Object.keys(args).length ? cap(JSON.stringify(args, null, 2), DETAIL_MAX) : ''
}

/** A tool result's text content with terminal colour codes removed. */
export function toolOutput(result: unknown): string {
  const content = result && typeof result === 'object' && 'content' in result ? result.content : result
  return cap(textOf(content).replace(ANSI, '').replace(/\s+$/, ''), OUTPUT_MAX)
}

const IMAGES_MAX = 3
/** Base64 characters, about 1.5 MB of image. Bigger images stay on the Mac. */
const IMAGE_DATA_MAX = 2_000_000
const IMAGE_TYPES = /^image\/(png|jpeg|webp|gif)$/

/** Images in a tool result (`{ type: 'image', data, mimeType }` blocks), capped in count and size. */
export function toolImages(result: unknown): ToolImage[] {
  const content = result && typeof result === 'object' && 'content' in result ? result.content : result
  if (!Array.isArray(content)) return []
  const images: ToolImage[] = []
  for (const b of content) {
    if (images.length >= IMAGES_MAX) break
    if (!b || typeof b !== 'object' || !('type' in b) || b.type !== 'image') continue
    const data = 'data' in b && typeof b.data === 'string' ? b.data : ''
    const mimeType = 'mimeType' in b && typeof b.mimeType === 'string' ? b.mimeType : ''
    if (data && data.length <= IMAGE_DATA_MAX && IMAGE_TYPES.test(mimeType)) images.push({ mimeType, data })
  }
  return images
}

/** Turns OMP branch entries into transcript items: user prompts, assistant text, and one line per tool call, in order. */
export function historyFromEntries(entries: unknown[], limit = HISTORY_MAX): HistoryItem[] {
  const items: HistoryItem[] = []
  const toolsById = new Map<string, HistoryItem>()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !('type' in entry) || entry.type !== 'message' || !('message' in entry)) continue
    const message = entry.message
    if (!message || typeof message !== 'object' || !('role' in message) || !('content' in message)) continue
    const at = 'timestamp' in entry && typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) || 0 : 0
    if (message.role === 'user') {
      const text = textOf(message.content).trim()
      if (text) items.push({ at, kind: 'user', text })
      continue
    }
    if (message.role === 'toolResult') {
      const tool = 'toolCallId' in message && typeof message.toolCallId === 'string' ? toolsById.get(message.toolCallId) : undefined
      if (tool) {
        tool.output = toolOutput(message.content)
        const images = toolImages(message.content)
        if (images.length) tool.images = images
        if ('isError' in message && message.isError === true) tool.isError = true
      }
      continue
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    let buffer: string[] = []
    const flush = () => {
      const text = buffer.join('\n').trim()
      if (text) items.push({ at, kind: 'assistant', text })
      buffer = []
    }
    for (const block of message.content) {
      if (!block || typeof block !== 'object' || !('type' in block)) continue
      if (block.type === 'text' && 'text' in block && typeof block.text === 'string') buffer.push(block.text)
      else if (block.type === 'toolCall' && 'name' in block && typeof block.name === 'string') {
        flush()
        const args = 'arguments' in block ? block.arguments : undefined
        const reply = midRunReply(block.name, args)
        if (reply) {
          items.push({ at, kind: 'assistant', text: reply })
          continue
        }
        const item: HistoryItem = { at, kind: 'tool', text: `${block.name} ${summarizeToolArgs(args)}`.trim(), detail: toolDetail(args) }
        if ('id' in block && typeof block.id === 'string') {
          item.toolCallId = block.id
          toolsById.set(block.id, item)
        }
        items.push(item)
      }
    }
    flush()
  }
  const recent = items.slice(-limit)
  // The whole history goes to the daemon as one socket line (at most 4 MB); screenshots in tool results are most of
  // it, so only the newest ones up to HISTORY_IMAGE_BUDGET keep theirs. Over the limit, the daemon dropped the line
  // and the phone showed the session empty.
  let budget = HISTORY_IMAGE_BUDGET
  for (let i = recent.length - 1; i >= 0; i--) {
    const item = recent[i]!
    if (!item.images) continue
    const size = item.images.reduce((n, im) => n + im.data.length, 0)
    if (size <= budget) budget -= size
    else delete item.images
  }
  return recent
}

/** Base64 bytes of tool screenshots a resent history may carry in total (the socket line limit is 4 MB). */
const HISTORY_IMAGE_BUDGET = 2_000_000
const SUMMARY_MAX = 800
/** A streaming side answer (/btw) goes to the phone at most this often. */
const BTW_STREAM_MS = 400
/** After a compaction, how long a message OMP held during it may take to reach the agent before it counts as unsent. */
const COMPACTION_HANDOFF_MS = 10_000
const PLAN_MAX = 20_000

interface PendingAsk {
  payload: RequestPayload
  resolve: (answer: string) => void
  cancel: () => void
}

interface PendingPlan {
  reviewId: string
  payload: RequestPayload
}

/** One job as OMP's AsyncJobManager reports it; `agentId` is set on `task` (subagent) jobs. */
export type JobSnapshot = JobInfo & { status: 'running' | FinishedJob['status']; endedAt?: number; agentId?: string }

const JOB_LABEL_MAX = 300
/** A subagent younger than this is not ended for lacking a job: its job may not be listed yet. */
const SUBAGENT_GRACE_MS = 10_000
/** OMP's id for the main agent (`ctx.agent.parentId` of top-level subagents, `ownerId` of their jobs). */
const MAIN_AGENT = 'Main'

export class RemoteController {
  private runStartedAt: number | null = null
  private runCost = 0
  private sessionCost = 0
  private readonly asks = new Map<string, PendingAsk>()
  private readonly plans = new Map<string, PendingPlan>()
  private readonly subagents = new Map<string, SubagentInfo>()
  /** Context tokens when the current compaction started; null when none is running. */
  private compactingFrom: number | null = null
  /** Background jobs last reported as running, by id; their signature avoids resending an unchanged list. */
  private jobsRunning = new Map<string, JobInfo>()
  /** The daemon starts each session with no jobs, so an empty list never needs sending. */
  private jobsSignature = '[]'
  /** The session name last sent to the daemon. */
  private lastTitle: string | null = null
  /** Tool calls that were mid-run replies (`write` to out://), shown as messages instead of tool rows. */
  private replyCalls = new Set<string>()
  /**
   * Messages sent while the agent was busy (from the phone or typed in the TUI) that it has not read yet, oldest
   * first. OMP queues them; each joins the conversation (a user `message_end`) when the agent takes it.
   */
  private queued: string[] = []
  /** When the last compaction ended: OMP hands a message held during it to the agent just after. */
  private compactionEndedAt = Number.NEGATIVE_INFINITY
  private btwSeq = 0

  constructor(
    private readonly host: Host,
    private readonly send: (m: ExtToDaemon) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Introduces the session to the daemon: identity, state, the branch history, and cost so far.
   * `reason` lets the daemon decide whether to post a recap (it skips one on plain reconnects).
   */
  hello(reason: HistoryReason = 'reconnect'): void {
    // A switch (OMP's /new or /resume) leaves the previous session behind, and what was queued in it.
    if (reason === 'switch') {
      this.queued = []
      this.compactingFrom = null
    }
    this.send({ type: 'hello', v: PROTOCOL_VERSION, session: this.host.sessionInfo() })
    this.emitState()
    this.sessionCost = this.host.sessionCost()
    const entries = this.host.history()
    this.event({ kind: 'history', reason, items: historyFromEntries(entries) })
    // The todo list lives in the branch: the latest `todo` tool result has the whole list. Without this the phone
    // would only see todos changed after /remote on.
    const todos = latestTodos(entries)
    if (todos) this.event({ kind: 'todos', phases: todos })
    this.event({ kind: 'usage', usage: { costUsd: this.sessionCost, ...this.host.contextUsage() } })
    // The daemon starts a (re)connected session with no jobs, so only a non-empty list needs sending.
    this.jobsSignature = '[]'
    this.syncJobs()
    // Same for the queue: messages typed while it was disconnected still wait.
    if (this.queued.length) this.event({ kind: 'queue', items: [...this.queued] })
    // Connected mid-run (the daemon restarted, or remote turned on while the agent works): it is working now.
    if (!this.host.isIdle()) {
      this.runStartedAt ??= this.now()
      this.event({ kind: 'run_start', at: this.runStartedAt })
    }
  }

  /**
   * Reports background jobs: the running list whenever it changes, plus each job that stopped running since the last
   * report (so the phone can say "done" or "failed"). Called on a timer and before a turn's end.
   * Also ends subagents OMP no longer runs: a subagent that is cancelled or killed can end without `agent_end`, and
   * would otherwise count as running forever. Each subagent runs as a `task` job whose agentId is the subagent id.
   */
  syncJobs(): void {
    const all = this.host.jobs()
    if (!all) return
    const tasks = all.filter(j => j.type === 'task')
    this.adoptRunningSubagents(tasks)
    this.endVanishedSubagents(tasks)
    const jobs = all.filter(j => j.type !== 'task')
    const byId = new Map(jobs.map(j => [j.id, j]))
    const info = (j: JobSnapshot): JobInfo => ({
      id: j.id, type: j.type, label: cap(j.label, JOB_LABEL_MAX), owner: j.owner, startedAt: j.startedAt,
      ...(j.intent ? { intent: j.intent } : {}), ...(j.caption ? { caption: j.caption } : {}),
    })
    const running = jobs.filter(j => j.status === 'running').map(info)
    const finished: FinishedJob[] = []
    for (const [id, was] of this.jobsRunning) {
      const now = byId.get(id)
      if (now?.status === 'running') continue
      // A job OMP no longer lists finished long enough ago to be dropped; call it completed.
      finished.push({ ...was, status: now?.status ?? 'completed', endedAt: now?.endedAt ?? this.now() })
    }
    this.jobsRunning = new Map(running.map(j => [j.id, j]))
    const signature = JSON.stringify(running)
    if (signature === this.jobsSignature && finished.length === 0) return
    this.jobsSignature = signature
    this.event({ kind: 'jobs', running, finished })
  }

  /**
   * Subagents started before /remote on (or before OMP reloaded the extension) sent no `agent_start` here; their
   * running `task` jobs still name them, so the phone sees them too. Their model and activity fill in at their next tool call.
   */
  private adoptRunningSubagents(tasks: JobSnapshot[]): void {
    for (const t of tasks) {
      const id = t.agentId ?? t.id
      if (t.status !== 'running' || t.owner !== MAIN_AGENT || this.subagents.has(id)) continue
      const info: SubagentInfo = {
        id, name: 'task', parentId: MAIN_AGENT, model: '', status: 'running', activity: '',
        intent: t.intent ?? '', startedAt: t.startedAt, endedAt: null,
      }
      this.subagents.set(id, info)
      this.event({ kind: 'subagent', agent: { ...info } })
    }
  }

  private endVanishedSubagents(tasks: JobSnapshot[]): void {
    const now = this.now()
    for (const s of [...this.subagents.values()]) {
      // The main session's snapshot lists only jobs it owns: nested subagents' jobs belong to their parent subagent.
      if (s.parentId !== MAIN_AGENT) continue
      const job = tasks.find(t => (t.agentId ?? t.id) === s.id)
      if (job?.status === 'running') continue
      // Just started: OMP may not list its job yet.
      if (!job && now - s.startedAt < SUBAGENT_GRACE_MS) continue
      s.status = job?.status === 'failed' || job?.status === 'cancelled' ? 'failed' : 'done'
      s.activity = ''
      s.endedAt = job?.endedAt ?? now
      this.event({ kind: 'subagent', agent: { ...s } })
      this.subagents.delete(s.id)
    }
  }

  resendPending(): void {
    for (const [requestId, p] of this.asks) this.send({ type: 'request', requestId, payload: p.payload })
    for (const [requestId, p] of this.plans) this.send({ type: 'request', requestId, payload: p.payload })
  }

  async handleCommand(commandId: string, command: Command): Promise<void> {
    let ack: Ack
    try {
      ack = await this.run(command)
    } catch (err) {
      ack = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    this.send({ type: 'ack', commandId, ...ack })
  }

  private async run(c: Command): Promise<Ack> {
    switch (c.kind) {
      case 'prompt': {
        const busy = this.busy()
        this.host.sendUserMessage(c.text, c.files)
        this.userMessage(c.text, busy)
        return { ok: true, data: { steered: busy, queued: busy } }
      }
      case 'abort':
        this.host.abort()
        return { ok: true }
      case 'set_model': {
        const model = await this.host.setModel(c.spec)
        this.emitState()
        return { ok: true, data: { model } }
      }
      case 'set_thinking':
        this.host.setThinking(c.level)
        this.emitState()
        return { ok: true }
      case 'compact':
        // Acked right away (compaction can take minutes); progress and the outcome arrive as compaction events.
        this.onCompaction('start')
        this.host.compact(c.focus).then(
          () => this.onCompaction('end'),
          err => this.onCompaction('end', err instanceof Error ? err.message : String(err)),
        )
        return { ok: true }
      case 'mode': {
        const r = await this.host.setMode(c.request)
        this.emitState()
        return r.ok ? { ok: true, data: { message: r.message } } : { ok: false, error: r.message ?? 'mode change refused' }
      }
      case 'answer_ask': {
        const p = this.asks.get(c.requestId)
        if (!p) return { ok: false, error: 'question is no longer pending' }
        this.asks.delete(c.requestId)
        p.resolve(c.answer)
        return { ok: true }
      }
      case 'resolve_plan': {
        const p = this.plans.get(c.requestId)
        if (!p) return { ok: false, error: 'plan review is no longer pending' }
        if (!this.host.resolvePlan(p.reviewId, c.choice, c.feedback)) return { ok: false, error: `choice "${c.choice}" is not available` }
        this.plans.delete(c.requestId)
        return { ok: true }
      }
      case 'list_models':
        return { ok: true, data: { models: this.host.listModels() } }
      case 'remote_off':
        this.host.remoteOff()
        return { ok: true }
      case 'rename': {
        const title = c.title.trim().slice(0, 120)
        if (!title) return { ok: false, error: 'the name is empty' }
        await this.host.rename(title)
        this.emitState()
        return { ok: true, data: { title } }
      }
      case 'btw': {
        const question = c.text.trim()
        if (!question) return { ok: false, error: 'the question is empty' }
        const id = `btw-${this.now()}-${++this.btwSeq}`
        this.sideQuestion(id, question)
        return { ok: true, data: { id } }
      }
      case 'new_session':
        return { ok: true, data: { sessionId: await this.host.newSession() } }
      case 'list_sessions':
        return { ok: true, data: { sessions: this.host.listSessions() } }
      case 'resume_session':
        if (typeof c.sessionId !== 'string' || !c.sessionId) return { ok: false, error: 'no session given' }
        return { ok: true, data: { sessionId: await this.host.resumeSession(c.sessionId) } }
    }
  }

  /**
   * Whether a message now would wait: the agent is working, or OMP is compacting (it holds the message until the
   * compaction ends, then the agent reads it), even though OMP calls itself idle then.
   */
  private busy(): boolean {
    return !this.host.isIdle() || this.compactingFrom !== null
  }

  /**
   * Answers a side question the way OMP's /btw does: from the conversation so far, while the agent keeps working,
   * without adding either to the session. The answer streams to the phone, at most every BTW_STREAM_MS.
   */
  private sideQuestion(id: string, question: string): void {
    const emit = (answer: string, done: boolean, error?: string) =>
      this.event({ kind: 'btw', id, question, answer, done, ...(error ? { error } : {}) })
    emit('', false)
    let answer = ''
    let sentAt = this.now()
    this.host.sideQuestion(question, delta => {
      answer += delta
      if (this.now() - sentAt < BTW_STREAM_MS) return
      sentAt = this.now()
      emit(answer, false)
    }).then(
      reply => emit(reply.trim() || answer.trim(), true),
      err => emit(answer, true, `Could not answer: ${err instanceof Error ? err.message : String(err)}`),
    )
  }

  emitState(): void {
    const s = this.host.sessionInfo()
    this.lastTitle = s.title
    this.event({ kind: 'state', model: s.model, thinking: s.thinking, modes: this.host.modes(), title: s.title })
  }

  /**
   * A rename on the Mac (OMP's /rename, or its automatic title) reaches extensions as no event, so the name is
   * checked on the same timer as the jobs and sent when it changed.
   */
  syncTitle(): void {
    if (this.host.sessionInfo().title !== this.lastTitle) this.emitState()
  }

  onRunStart(): void {
    this.runStartedAt = this.now()
    this.runCost = 0
    this.event({ kind: 'run_start', at: this.runStartedAt })
  }

  /**
   * What you type in the TUI, shown on the phone as your message. Not slash commands (`/btw`, `/rename`, `/compact`…):
   * OMP runs those itself and they never join the conversation (a `/btw` answer stays in the TUI's side panel), so
   * on the phone they were a message with no reply. A path such as `/Users/me/x` is still a message.
   */
  onUserInput(text: string): void {
    if (!text.trim() || /^\/[a-z][\w:-]*(\s|$)/i.test(text.trim())) return
    this.userMessage(text, this.busy())
  }

  /**
   * A message you sent. While the agent works, OMP queues it and the agent reads it later (a steer at its next step,
   * a TUI follow-up when the run ends), so it waits on the phone as "queued" until it joins the conversation.
   */
  private userMessage(text: string, busy: boolean): void {
    if (!busy) {
      this.event({ kind: 'user_message', text })
      return
    }
    this.queued.push(text)
    this.event({ kind: 'queue', items: [...this.queued] })
  }

  /**
   * A user message joined the conversation (OMP `message_end`): when it is a queued one, the agent has now read it,
   * so it moves from the queue into the chat at this point. Others (the prompt that started the run, an expanded
   * skill) are already shown or never were.
   */
  onMessageEnd(message: AgentMessageLike | undefined): void {
    if (message?.role !== 'user' || !this.queued.length) return
    const text = textOf(message.content).trim()
    const n = this.queued.findIndex(q => q.trim() === text)
    if (n < 0) return
    const [taken] = this.queued.splice(n, 1)
    this.event({ kind: 'user_message', text: taken! })
    this.event({ kind: 'queue', items: [...this.queued] })
  }

  /**
   * Queued messages the agent will never read: the run stopped first (Esc, or abort from the phone) and OMP holds
   * none, since it puts them back in the TUI's input box. Checked when a run ends and on the jobs timer.
   */
  settleQueue(): void {
    if (!this.queued.length || !this.host.isIdle() || this.host.hasPendingMessages()) return
    // A message held during a compaction is in no OMP queue; it goes to the agent once the compaction ends.
    if (this.compactingFrom !== null || this.now() - this.compactionEndedAt < COMPACTION_HANDOFF_MS) return
    const unsent = this.queued
    this.queued = []
    this.event({ kind: 'queue', items: [], unsent })
  }

  onTurnEnd(message: AgentMessageLike | undefined): void {
    if (message?.role !== 'assistant') return
    const cost = message.usage?.cost?.total ?? 0
    this.runCost += cost
    this.sessionCost += cost
    const text = assistantText(message).trim()
    if (text) this.event({ kind: 'assistant_message', text })
    this.event({ kind: 'usage', usage: { costUsd: this.sessionCost, ...this.host.contextUsage() } })
  }

  onAgentEnd(messages: AgentMessageLike[] | undefined): void {
    const all = messages ?? []
    // Only this run: agent_end can carry earlier messages too (seen after a plan-mode turn), and a turn that ended
    // with tool calls only must not reuse the previous turn's reply as its summary.
    const lastUser = all.map(m => m.role).lastIndexOf('user')
    const list = lastUser >= 0 ? all.slice(lastUser + 1) : all
    const lastAssistant = [...list].reverse().find(m => m.role === 'assistant')
    if (lastAssistant?.stopReason === 'error') this.onError(lastAssistant.errorMessage ?? 'model request failed')
    const withText = [...list].reverse().find(m => m.role === 'assistant' && assistantText(m).trim())
    const fullText = withText ? assistantText(withText).trim() : ''
    const durationMs = this.runStartedAt === null ? 0 : this.now() - this.runStartedAt
    this.runStartedAt = null
    const summary = fullText.length > SUMMARY_MAX ? `${fullText.slice(0, SUMMARY_MAX - 3)}...` : fullText
    // A job started in this turn must be known before the "finished" card goes out, so the card can mention it.
    this.syncJobs()
    this.settleQueue()
    this.event({ kind: 'turn_done', summary, fullText, costUsd: this.runCost, durationMs })
  }

  onToolStart(toolCallId: string, toolName: string, input: unknown): void {
    const reply = midRunReply(toolName, input)
    if (reply) {
      this.replyCalls.add(toolCallId)
      this.event({ kind: 'assistant_message', text: reply })
      return
    }
    this.event({ kind: 'tool_start', toolCallId, toolName, summary: summarizeToolArgs(input), detail: toolDetail(input) })
  }

  onToolEnd(toolCallId: string, toolName: string, isError: boolean, result?: unknown): void {
    // A mid-run reply is already on the phone as a message; only a failed one needs saying.
    if (this.replyCalls.delete(toolCallId) && !isError) return
    const images = toolImages(result)
    this.event({ kind: 'tool_end', toolCallId, toolName, isError, output: toolOutput(result), ...(images.length ? { images } : {}) })
  }

  onTodos(details: unknown): void {
    const phases = (details as { phases?: unknown } | undefined)?.phases
    if (Array.isArray(phases)) this.event({ kind: 'todos', phases: phases as TodoPhase[] })
  }

  onApprovalRequested(e: { toolCallId: string; toolName: string }): void {
    this.event({ kind: 'approval_waiting', toolCallId: e.toolCallId, toolName: e.toolName })
  }

  onApprovalResolved(e: { toolCallId: string; approved: boolean }): void {
    this.event({ kind: 'approval_resolved', toolCallId: e.toolCallId, approved: e.approved })
  }

  /**
   * OMP reports compaction through several events (session_before_compact, session_compact, auto_compaction_*), and a
   * remote compact also learns the outcome from its promise; repeats are ignored so the phone sees one start and one end.
   */
  onCompaction(phase: 'start' | 'end', error?: string): void {
    if (phase === 'start') {
      if (this.compactingFrom !== null) return
      this.compactingFrom = this.host.contextUsage().tokens ?? 0
      this.event({ kind: 'compaction', phase: 'start' })
      return
    }
    if (this.compactingFrom === null) return
    const usage = this.host.contextUsage()
    const before = this.compactingFrom
    this.compactingFrom = null
    this.compactionEndedAt = this.now()
    this.event(error
      ? { kind: 'compaction', phase: 'end', error }
      : { kind: 'compaction', phase: 'end', ...(before ? { tokensBefore: before } : {}), ...(usage.tokens !== undefined ? { tokensAfter: usage.tokens } : {}) })
    this.event({ kind: 'usage', usage: { costUsd: this.sessionCost, ...usage } })
  }

  onError(message: string): void {
    this.event({ kind: 'error', message })
  }

  /**
   * Holds the agent's ask call until the phone or the Mac answers. `waitDialog` must open a TUI dialog that
   * closes when `signal` aborts; extension UI waits pause the 30 s tool_call budget.
   */
  async interceptAsk(
    html: string,
    waitDialog: (signal: AbortSignal) => Promise<string | undefined>,
  ): Promise<{ block: true; reason: string } | undefined> {
    const requestId = randomUUID()
    const payload: RequestPayload = { kind: 'ask', html }
    const ac = new AbortController()
    let resolveLocal!: (value: { from: 'mac' }) => void
    const local = new Promise<{ from: 'mac' }>(resolve => { resolveLocal = resolve })
    const remote = new Promise<{ from: 'remote'; answer: string }>(resolve => {
      this.asks.set(requestId, {
        payload,
        resolve: answer => resolve({ from: 'remote', answer }),
        cancel: () => {
          ac.abort()
          resolveLocal({ from: 'mac' })
        },
      })
    })
    this.send({ type: 'request', requestId, payload })
    void waitDialog(ac.signal).then(() => resolveLocal({ from: 'mac' }))
    const first = await Promise.race([remote, local])
    if (first.from === 'remote') {
      this.asks.delete(requestId)
      ac.abort()
      return { block: true, reason: `The user answered remotely (via Telegram):\n${first.answer}` }
    }
    this.asks.delete(requestId)
    this.send({ type: 'request_settled', requestId, by: 'mac' })
    return undefined
  }

  cancelPendingAsks(): void {
    for (const [requestId, ask] of this.asks) {
      this.asks.delete(requestId)
      ask.cancel()
    }
  }

  hasPlanReview(reviewId: string): boolean {
    for (const plan of this.plans.values()) if (plan.reviewId === reviewId) return true
    return false
  }

  onPlanReviewRequested(e: PlanReviewRequest): void {
    const requestId = randomUUID()
    const payload: RequestPayload = {
      kind: 'plan',
      reviewId: e.reviewId,
      title: e.title ?? 'Plan review',
      planContent: (e.planContent ?? '').slice(0, PLAN_MAX),
      // "save" only makes sense on the Mac; disabled options (e.g. keep context when it is too full) are not offered.
      choices: (e.options ?? []).filter(c => c.id !== 'save' && !c.disabled).map(c => ({ id: c.id, label: c.label })),
    }
    this.plans.set(requestId, { reviewId: e.reviewId, payload })
    this.send({ type: 'request', requestId, payload })
  }

  onPlanReviewResolved(e: { reviewId: string; by?: string }): void {
    for (const [requestId, p] of this.plans) {
      if (p.reviewId !== e.reviewId) continue
      this.plans.delete(requestId)
      if (e.by !== 'extension') this.send({ type: 'request_settled', requestId, by: 'mac' })
    }
  }

  onSubagentStart(agent: { id: string; name: string; parentId?: string }, model: string): void {
    const info: SubagentInfo = {
      id: agent.id,
      name: agent.name,
      parentId: agent.parentId ?? null,
      model,
      status: 'running',
      activity: '',
      intent: '',
      startedAt: this.now(),
      endedAt: null,
    }
    this.subagents.set(agent.id, info)
    this.event({ kind: 'subagent', agent: { ...info } })
  }

  onSubagentTool(id: string, toolName: string, input: unknown, intent?: string, model?: string): void {
    const s = this.subagents.get(id)
    if (!s) return
    if (!s.model && model) s.model = model
    s.activity = `${toolName} ${summarizeToolArgs(input)}`.trim()
    // A call without an intent keeps the last one, as the TUI does.
    if (intent?.trim()) s.intent = intent.trim()
    this.event({ kind: 'subagent', agent: { ...s } })
  }

  onSubagentTurnEnd(id: string, message: AgentMessageLike | undefined): void {
    if (!this.subagents.has(id) || message?.role !== 'assistant') return
    const text = assistantText(message).trim()
    if (text) this.event({ kind: 'subagent_message', id, text })
  }

  onSubagentEnd(id: string, messages: AgentMessageLike[] | undefined): void {
    const s = this.subagents.get(id)
    if (!s) return
    const last = [...(messages ?? [])].reverse().find(m => m.role === 'assistant')
    s.status = last?.stopReason === 'error' ? 'failed' : 'done'
    s.activity = ''
    s.endedAt = this.now()
    this.event({ kind: 'subagent', agent: { ...s } })
    this.subagents.delete(id)
  }

  private event(event: SessionEvent): void {
    this.send({ type: 'event', event })
  }
}

/** Phases from the most recent `todo` tool result in the branch, or null when the session never used the todo tool. */
export function latestTodos(entries: unknown[]): TodoPhase[] | null {
  for (let n = entries.length - 1; n >= 0; n--) {
    const message = (entries[n] as { type?: string; message?: { role?: string; toolName?: string; details?: { phases?: unknown } } })
    if (message?.type !== 'message' || message.message?.role !== 'toolResult' || message.message.toolName !== 'todo') continue
    const phases = message.message.details?.phases
    if (Array.isArray(phases)) return phases as TodoPhase[]
  }
  return null
}
