export interface ModelLike {
  provider: string
  id: string
  /** What the model reads, e.g. ['text', 'image']. */
  input?: string[]
}

export type UserBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
/** What `pi.sendUserMessage` takes: text, or text and images. */
export type UserContent = string | UserBlock[]

export interface CtxLike {
  mode: string
  cwd: string
  agent?: { kind: string; id?: string; name?: string; parentId?: string }
  model?: ModelLike
  ui: {
    notify(message: string, level?: string): void
    setStatus?(key: string, text: string | undefined): void
    select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>
  }
  sessionManager: {
    getSessionId(): string
    /** Entries on the current branch, oldest first (spike-verified on 18.22). */
    getBranch?(): unknown[]
    /** Spike-verified shape includes `cost` (USD) and `subagentCost`. */
    getUsageStatistics?(): { cost?: number } | undefined
  }
  models: { list(): ModelLike[]; current(): ModelLike | undefined; resolve(spec: string): ModelLike | undefined }
  isIdle(): boolean
  /** Messages queued while the agent works that it has not taken yet. */
  hasPendingMessages?(): boolean
  /** OMP's /btw pipeline: one side turn on the conversation so far; nothing is added to the session. */
  runEphemeralTurn?(options: { promptText: string; onTextDelta?: (delta: string) => void | Promise<void>; signal?: AbortSignal }): Promise<{ replyText: string }>
  abort(): void
  compact(focus?: string): unknown
  getContextUsage?(): { percent?: number; tokens?: number; contextWindow?: number } | undefined
  sessionModes?: {
    getState(): Record<string, unknown>
    set(request: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>
  }
  resolvePlanReview(reviewId: string, choice: string, input?: { feedback?: string }): boolean
  getPendingPlanReview?(): PlanReviewRequest | undefined
  /** Background jobs of this session (verified on 18.22: running + the 5 most recent). */
  getAsyncJobSnapshot?(): AsyncJobSnapshot | null
}

/** `plan_review_requested` payload in OMP 18.22 (also what getPendingPlanReview returns); verified from the binary. */
export interface PlanReviewRequest {
  reviewId: string
  title?: string
  planContent?: string
  options?: { id: string; label: string; disabled?: boolean | string }[]
}

/**
 * One job in `getAsyncJobSnapshot()` (OMP 18.22 `async-job-views.ts`): id, type, status, label, intent, caption (the
 * TUI's short title), command, startTime, endTime, agentId, ownerId.
 */
export type AsyncJobView = Record<string, unknown>

export interface AsyncJobSnapshot {
  running?: AsyncJobView[]
  recent?: AsyncJobView[]
}

export type AnyEvent = any

export interface PiLike {
  on(event: string, handler: (event: AnyEvent, ctx: CtxLike) => unknown): void
  registerCommand(name: string, def: { description: string; handler: (args: string, ctx: CtxLike) => Promise<void> | void }): void
  sendUserMessage(content: UserContent): void
  setModel(model: ModelLike): Promise<boolean> | boolean
  setThinkingLevel(level: string): void
  getThinkingLevel(): string
  getSessionName?(): string | undefined
  setSessionName?(name: string): Promise<void> | void
}
