export const PROTOCOL_VERSION = 1

export interface SessionInfo {
  sessionId: string
  title: string
  cwd: string
  model: string
  thinking: string
  /** codeFingerprint() of the extension code this OMP process loaded; absent from extensions older than the check. */
  build?: string
}

/** A saved OMP session of the same folder, as OMP's /resume lists it. */
export interface SessionChoice {
  id: string
  title: string
  /** When the session file last changed (ms). */
  updatedAt: number
  /** Set by the daemon: the session is open in a terminal on the Mac right now. */
  open?: boolean
}

export interface Usage {
  costUsd: number
  contextPercent: number | null
  tokens?: number
  contextWindow?: number
}

export interface TodoTask {
  content: string
  status: string
}

export interface TodoPhase {
  name: string
  tasks: TodoTask[]
}

export interface SubagentInfo {
  id: string
  name: string
  parentId: string | null
  model: string
  status: 'running' | 'done' | 'failed'
  activity: string
  /** What it is doing, in words: its latest tool call's intent, the description the TUI shows next to its name. */
  intent: string
  startedAt: number
  endedAt: number | null
}

/**
 * A background job OMP runs outside the turn (async `bash`/`eval`): what the TUI shows as "Waiting for background
 * job bg_1". Its result comes back into the conversation as a follow-up when it finishes. Subagent (`task`) jobs are
 * not included; they arrive as `subagent` events.
 */
export interface JobInfo {
  id: string
  type: string
  label: string
  intent?: string
  /** OMP's short title for the job, as shown in the TUI status line ("BUILD: Run background build"). */
  caption?: string
  /** "Main" or the id of the subagent that started it. */
  owner: string
  startedAt: number
}

export interface FinishedJob extends JobInfo {
  status: 'completed' | 'failed' | 'cancelled'
  endedAt: number
}

/** An image a tool returned (e.g. `read` on a PNG), base64-encoded. */
export interface ToolImage {
  mimeType: string
  data: string
}

export interface HistoryItem {
  at: number
  kind: 'user' | 'assistant' | 'tool'
  text: string
  /** Tool items only: the call id, the full call, its output and images (all size-capped by the extension). */
  toolCallId?: string
  detail?: string
  output?: string
  images?: ToolImage[]
  isError?: boolean
}

/** Why history was sent: the user just turned remote on, the session changed, or the daemon reconnected. */
export type HistoryReason = 'remote_on' | 'switch' | 'reconnect'

export type SessionEvent =
  | { kind: 'run_start'; at: number }
  | { kind: 'user_message'; text: string }
  /**
   * Your messages the agent has not read yet (sent while it worked), oldest first; the whole list each time.
   * `unsent`: ones dropped because the run stopped before the agent took them.
   */
  | { kind: 'queue'; items: string[]; unsent?: string[] }
  /**
   * A side question (OMP's /btw): answered from the conversation so far, never added to it. Sent when asked, as the
   * answer streams in, and when done (`error` when it failed).
   */
  | { kind: 'btw'; id: string; question: string; answer: string; done: boolean; error?: string }
  | { kind: 'assistant_message'; text: string }
  | { kind: 'tool_start'; toolCallId: string; toolName: string; summary: string; detail: string }
  | { kind: 'tool_end'; toolCallId: string; toolName: string; isError: boolean; output: string; images?: ToolImage[] }
  | { kind: 'todos'; phases: TodoPhase[] }
  | { kind: 'usage'; usage: Usage }
  | { kind: 'state'; model: string; thinking: string; modes: string; /** The session's name; absent from older extensions. */ title?: string }
  | { kind: 'error'; message: string }
  | { kind: 'approval_waiting'; toolCallId: string; toolName: string }
  | { kind: 'approval_resolved'; toolCallId: string; approved: boolean }
  /** `end` carries context tokens before/after when known, or `error` when the compaction failed. */
  | { kind: 'compaction'; phase: 'start' | 'end'; tokensBefore?: number; tokensAfter?: number; error?: string }
  | { kind: 'subagent'; agent: SubagentInfo }
  | { kind: 'subagent_message'; id: string; text: string }
  /** Background jobs still running, and the ones that finished since the previous update. */
  | { kind: 'jobs'; running: JobInfo[]; finished: FinishedJob[] }
  | { kind: 'turn_done'; summary: string; fullText: string; costUsd: number; durationMs: number }
  | { kind: 'history'; reason: HistoryReason; items: HistoryItem[] }

export interface PlanChoice {
  id: string
  label: string
}

export type RequestPayload =
  | { kind: 'ask'; html: string }
  | { kind: 'plan'; reviewId: string; title: string; planContent: string; choices: PlanChoice[] }

/** A file sent from the phone with a prompt, saved on the Mac (under ~/.omp/remote/uploads) by the daemon. */
export interface PromptFile {
  path: string
  name: string
  mimeType: string
}

/** Starts the note the daemon appends to a prompt with files; the Mini App finds it to draw the files as chips. */
export const ATTACHED_MARK = '📎 Attached from the phone:'

/** The prompt text plus where each file is, so the agent can open them (any session, even one not yet restarted). */
export function withAttachedNote(text: string, files: PromptFile[]): string {
  if (!files.length) return text
  const note = [ATTACHED_MARK, ...files.map(f => `- ${f.path} (${f.mimeType})`)].join('\n')
  return text ? `${text}\n\n${note}` : note
}

export type Command =
  | { kind: 'prompt'; text: string; files?: PromptFile[] }
  | { kind: 'abort' }
  | { kind: 'set_model'; spec: string }
  | { kind: 'set_thinking'; level: string }
  | { kind: 'compact'; focus?: string }
  | { kind: 'mode'; request: Record<string, unknown> }
  | { kind: 'answer_ask'; requestId: string; answer: string }
  | { kind: 'resolve_plan'; requestId: string; choice: string; feedback?: string }
  | { kind: 'list_models' }
  | { kind: 'remote_off' }
  | { kind: 'rename'; title: string }
  /** A side question (OMP's /btw); the answer comes back as `btw` events. */
  | { kind: 'btw'; text: string }
  /** OMP's /new: the session's terminal starts a fresh session; acked with `{ sessionId }` of the new one. */
  | { kind: 'new_session' }
  /** The folder's other saved sessions (`{ sessions: SessionChoice[] }`), newest first. */
  | { kind: 'list_sessions' }
  /** OMP's /resume: the session's terminal switches to this saved session; acked with `{ sessionId }`. */
  | { kind: 'resume_session'; sessionId: string }

export const COMMAND_KINDS: ReadonlySet<string> = new Set([
  'prompt', 'abort', 'set_model', 'set_thinking', 'compact', 'mode', 'answer_ask', 'resolve_plan', 'list_models', 'remote_off', 'rename', 'btw',
  'new_session', 'list_sessions', 'resume_session',
])

export interface Ack {
  ok: boolean
  error?: string
  data?: unknown
}

export type ExtToDaemon =
  | { type: 'hello'; v: number; session: SessionInfo }
  | { type: 'event'; event: SessionEvent }
  | { type: 'request'; requestId: string; payload: RequestPayload }
  | { type: 'request_settled'; requestId: string; by: 'mac' | 'remote' }
  | ({ type: 'ack'; commandId: string } & Ack)
  | { type: 'bye' }

export type DaemonToExt = { type: 'command'; commandId: string; command: Command }

const EXT_TYPES: ReadonlySet<string> = new Set(['hello', 'event', 'request', 'request_settled', 'ack', 'bye'])
const DAEMON_TYPES: ReadonlySet<string> = new Set(['command'])
const MAX_LINE = 4 * 1024 * 1024

export function encode(msg: ExtToDaemon | DaemonToExt): string {
  return JSON.stringify(msg) + '\n'
}

export class LineDecoder<T extends { type: string }> {
  private buf = ''

  constructor(private readonly allowed: ReadonlySet<string>) {}

  push(chunk: string): { messages: T[]; errors: string[] } {
    this.buf += chunk
    const messages: T[] = []
    const errors: string[] = []
    let nl: number
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl)
      this.buf = this.buf.slice(nl + 1)
      if (!line.trim()) continue
      let parsed: { type?: unknown }
      try {
        parsed = JSON.parse(line) as { type?: unknown }
      } catch {
        errors.push('invalid JSON line')
        continue
      }
      if (typeof parsed?.type === 'string' && this.allowed.has(parsed.type)) messages.push(parsed as T)
      else errors.push(`unknown message type: ${String(parsed?.type)}`)
    }
    if (this.buf.length > MAX_LINE) {
      this.buf = ''
      errors.push('line too long; buffer dropped')
    }
    return { messages, errors }
  }
}

export const extDecoder = () => new LineDecoder<ExtToDaemon>(EXT_TYPES)
export const daemonDecoder = () => new LineDecoder<DaemonToExt>(DAEMON_TYPES)
