import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { codeFingerprint } from '../protocol/build'
import type { PromptFile } from '../protocol/messages'
import { remoteDir, socketPath } from '../protocol/paths'
import { Bridge, type BridgeState } from './bridge'
import { RemoteController, type Host, type JobSnapshot } from './controller'
import { listSessions, sessionFile } from './sessions'
import type { AsyncJobSnapshot, CmdCtxLike, CtxLike, PiLike, UserBlock, UserContent } from './omp-types'

/** Fingerprint of the code this process loaded; it never changes until OMP restarts. */
const BUILD = (() => {
  try {
    return codeFingerprint()
  } catch {
    return 'unknown'
  }
})()

const STATUS_KEY = 'remote-omp'
const STATUS_TEXT: Record<BridgeState, string | undefined> = {
  connected: '📱 remote',
  retrying: '📱 remote (connecting…)',
  closed: undefined,
}

const modelId = (m: { provider: string; id: string } | undefined) => (m ? `${m.provider}/${m.id}` : 'unknown')

const INLINE_IMAGE_TYPES: Record<string, true> = { 'image/jpeg': true, 'image/png': true, 'image/gif': true, 'image/webp': true }
const INLINE_IMAGE_MAX = 20 * 1024 * 1024

/**
 * The message for OMP: the text alone, or the text plus the phone's photos as images the model sees directly.
 * Only files the daemon saved under `uploadDir` are read; everything else stays a path in the text.
 */
export function userContent(text: string, files: PromptFile[] | undefined, seesImages: boolean, uploadDir = join(remoteDir(), 'uploads')): UserContent {
  if (!seesImages || !files?.length) return text
  let root: string
  try {
    root = realpathSync(uploadDir) + sep
  } catch {
    return text
  }
  const images: UserBlock[] = []
  for (const f of files) {
    if (!INLINE_IMAGE_TYPES[f.mimeType]) continue
    try {
      const real = realpathSync(f.path)
      if (!real.startsWith(root) || statSync(real).size > INLINE_IMAGE_MAX) continue
      images.push({ type: 'image', data: readFileSync(real).toString('base64'), mimeType: f.mimeType })
    } catch { /* gone or unreadable: the path in the text still says where it was */ }
  }
  return images.length ? [{ type: 'text', text }, ...images] : text
}

const JOB_STATUSES: Record<string, true> = { running: true, completed: true, failed: true, cancelled: true }

/**
 * Jobs from OMP's `ctx.getAsyncJobSnapshot()` (running + recent): background bash/eval jobs, and `task` jobs (one per
 * subagent, `agentId` = subagent id). Null when OMP gives no snapshot.
 */
export function readJobs(snapshot: AsyncJobSnapshot | null | undefined): JobSnapshot[] | null {
  if (!snapshot) return null
  const out: JobSnapshot[] = []
  for (const j of [...(snapshot.running ?? []), ...(snapshot.recent ?? [])]) {
    if (typeof j.id !== 'string' || typeof j.type !== 'string' || typeof j.status !== 'string' || !JOB_STATUSES[j.status]) continue
    out.push({
      id: j.id,
      type: j.type,
      label: typeof j.label === 'string' ? j.label : j.id,
      ...(typeof j.intent === 'string' && j.intent ? { intent: j.intent } : {}),
      ...(typeof j.caption === 'string' && j.caption ? { caption: j.caption } : {}),
      owner: typeof j.ownerId === 'string' ? j.ownerId : 'Main',
      startedAt: typeof j.startTime === 'number' ? j.startTime : Date.now(),
      status: j.status as JobSnapshot['status'],
      ...(typeof j.endTime === 'number' ? { endedAt: j.endTime } : {}),
      ...(typeof j.agentId === 'string' ? { agentId: j.agentId } : {}),
    })
  }
  return out
}
const JOBS_POLL_MS = 2_000

// Module-level: shared by the main session and every subagent session in this OMP process.
let remote: { ctl: RemoteController; bridge: Bridge; stopJobs: () => void } | null = null
let mainCtx: CtxLike | null = null
let mainPi: PiLike | null = null
/**
 * The context of the `/remote on` command. Only a command's context can start or switch sessions (OMP's /new and
 * /resume, with the TUI redrawn); it stays valid for this terminal after that command returns.
 */
let sessionCtl: CmdCtxLike | null = null

type MainCtxLike = CtxLike & { agent: { kind: 'main' } }
export const isMain = (c: CtxLike | undefined): c is MainCtxLike =>
  !!c && c.agent?.kind === 'main' && (c.mode === 'tui' || (process.env.REMOTE_OMP_ALLOW_RPC === '1' && c.mode === 'rpc'))
export const live = () => remote?.ctl ?? null
export function forwardPendingPlanReview(ctl: RemoteController, c: CtxLike): void {
  const review = c.getPendingPlanReview?.()
  if (review && !ctl.hasPlanReview(review.reviewId)) ctl.onPlanReviewRequested(review)
}


function need(): { c: CtxLike; p: PiLike } {
  if (!mainCtx || !mainPi) throw new Error('session context not ready')
  return { c: mainCtx, p: mainPi }
}

function needSessionControl(): CmdCtxLike {
  if (!sessionCtl) throw new Error('turn remote on again in this terminal (/remote on) to switch sessions from the phone')
  return sessionCtl
}

const sessionDir = () => {
  const dir = need().c.sessionManager.getSessionDir?.()
  if (!dir) throw new Error('this OMP does not say where its sessions are saved')
  return dir
}

const host: Host = {
  sessionInfo: () => {
    const { c, p } = need()
    return {
      sessionId: c.sessionManager.getSessionId(),
      title: p.getSessionName?.() || basename(c.cwd),
      cwd: c.cwd,
      model: modelId(c.models.current()),
      thinking: p.getThinkingLevel(),
      build: BUILD,
    }
  },
  modes: () => {
    const s = need().c.sessionModes?.getState() ?? {}
    const active = ['plan', 'goal', 'vibe', 'loop'].filter(k => {
      const v = s[k] as unknown
      const status = typeof v === 'string' ? v : (v as { status?: string } | undefined)?.status
      return status === 'active'
    })
    return active.join(',') || 'none'
  },
  isIdle: () => need().c.isIdle(),
  hasPendingMessages: () => need().c.hasPendingMessages?.() ?? false,
  // Models without image input get the paths only (in the text), not image blocks they would reject.
  sendUserMessage: (text, files) => {
    const { c, p } = need()
    p.sendUserMessage(userContent(text, files, c.models.current()?.input?.includes('image') ?? false))
  },
  abort: () => need().c.abort(),
  setModel: async spec => {
    const { c, p } = need()
    const model = c.models.resolve(spec)
    if (!model) throw new Error(`no model matches "${spec}"`)
    const ok = await p.setModel(model)
    if (ok === false) throw new Error(`could not switch to ${modelId(model)} (missing credentials?)`)
    return modelId(model)
  },
  setThinking: level => need().p.setThinkingLevel(level),
  compact: async focus => {
    const { c } = need()
    await (focus ? c.compact(focus) : c.compact())
  },
  setMode: async request => {
    const modes = need().c.sessionModes
    if (!modes) return { ok: false, message: 'mode control needs the interactive TUI' }
    const r = await modes.set(request)
    return { ok: r.ok, message: r.message }
  },
  resolvePlan: (reviewId, choice, feedback) => need().c.resolvePlanReview(reviewId, choice, feedback ? { feedback } : undefined),
  listModels: () => need().c.models.list().map(modelId),
  rename: async title => {
    const { p } = need()
    if (!p.setSessionName) throw new Error('this OMP cannot rename sessions')
    await p.setSessionName(title)
  },
  // Same pipeline as OMP's /btw (its tool catalog kept, for the prompt cache); nothing joins the session.
  sideQuestion: async (question, onText) => {
    const { c } = need()
    if (!c.runEphemeralTurn) throw new Error('this OMP cannot answer side questions (update OMP)')
    const { replyText } = await c.runEphemeralTurn({ promptText: question, onTextDelta: onText })
    return replyText
  },
  contextUsage: () => {
    const usage = need().c.getContextUsage?.()
    const tokens = typeof usage?.tokens === 'number' ? usage.tokens : undefined
    const contextWindow = typeof usage?.contextWindow === 'number' ? usage.contextWindow : undefined
    const contextPercent = typeof usage?.percent === 'number'
      ? usage.percent
      : tokens !== undefined && contextWindow !== undefined && contextWindow > 0
        ? (100 * tokens) / contextWindow
        : null
    return {
      contextPercent,
      ...(tokens === undefined ? {} : { tokens }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    }
  },
  history: () => need().c.sessionManager.getBranch?.() ?? [],
  sessionCost: () => {
    const cost = need().c.sessionManager.getUsageStatistics?.()?.cost
    return typeof cost === 'number' && Number.isFinite(cost) ? cost : 0
  },
  remoteOff: () => {
    setTimeout(() => {
      try {
        turnOff()
      } catch (err) {
        console.error('[remote-omp] remote off failed', err)
      }
    }, 50)
  },
  jobs: () => readJobs(need().c.getAsyncJobSnapshot?.()),
  newSession: async () => {
    const r = await needSessionControl().newSession()
    if (r?.cancelled) throw new Error('the Mac did not start a new session')
    return need().c.sessionManager.getSessionId()
  },
  listSessions: () => listSessions(sessionDir(), need().c.sessionManager.getSessionId()),
  resumeSession: async id => {
    const file = sessionFile(sessionDir(), id)
    if (!file) throw new Error('that session is no longer saved on the Mac')
    const r = await needSessionControl().switchSession(file)
    if (r?.cancelled) throw new Error('the Mac did not switch sessions')
    return need().c.sessionManager.getSessionId()
  },
}

function turnOn(c: CtxLike): string {
  if (remote) return 'remote is already on'
  let firstConnect = true
  const ctl = new RemoteController(host, m => {
    remote?.bridge.send(m)
  })
  const bridge = new Bridge({
    path: socketPath(),
    onCommand: (id, command) => {
      void ctl.handleCommand(id, command)
    },
    onConnected: () => {
      ctl.hello(firstConnect ? 'remote_on' : 'reconnect')
      firstConnect = false
      ctl.resendPending()
      forwardPendingPlanReview(ctl, need().c)
    },
    onState: state => c.ui.setStatus?.(STATUS_KEY, STATUS_TEXT[state]),
  })
  // OMP has no event for a background job starting or ending, nor for a rename on the Mac, so both are polled
  // while remote is on.
  const jobsTimer = setInterval(() => {
    if (!remote?.bridge.connected) return
    remote.ctl.syncJobs()
    remote.ctl.syncTitle()
    remote.ctl.settleQueue()
  }, JOBS_POLL_MS)
  jobsTimer.unref?.()
  remote = { ctl, bridge, stopJobs: () => clearInterval(jobsTimer) }
  bridge.start()
  return 'remote on — connecting to the daemon'
}

function turnOff(): void {
  const r = remote
  remote = null
  r?.ctl.cancelPendingAsks()
  r?.stopJobs()
  r?.bridge.send({ type: 'bye' })
  r?.bridge.stop()
  mainCtx?.ui.setStatus?.(STATUS_KEY, undefined)
}

export default function remoteOmp(pi: PiLike) {
  const track = (c: CtxLike | undefined) => {
    if (isMain(c)) {
      mainCtx = c
      mainPi = pi
    }
  }
  const main = (c: CtxLike | undefined) => {
    track(c)
    return isMain(c) ? live() : null
  }
  /** Subagent sessions of this process (advisor excluded) while remote is on. */
  const sub = (c: CtxLike | undefined) => {
    const a = c?.agent
    return a?.kind === 'sub' && a.id && a.id !== 'advisor' ? { ctl: live(), id: a.id, name: a.name ?? 'task', parentId: a.parentId } : null
  }

  pi.registerCommand('remote', {
    description: 'Control this session from Telegram: /remote on | off | status',
    handler: async (args, c) => {
      track(c)
      if (!isMain(c)) {
        c.ui.notify('/remote works only in the main interactive session', 'warning')
        return
      }
      const arg = args.trim().toLowerCase()
      if (arg === '' || arg === 'on') {
        sessionCtl = c as CmdCtxLike
        c.ui.notify(turnOn(c), 'info')
      } else if (arg === 'off') {
        turnOff()
        c.ui.notify('remote off', 'info')
      } else if (arg === 'status') c.ui.notify(remote ? (remote.bridge.connected ? 'remote on (connected)' : 'remote on (connecting…)') : 'remote off', 'info')
      else c.ui.notify('usage: /remote on | off | status', 'warning')
    },
  })

  pi.on('session_start', (_e, c) => track(c))
  pi.on('session_switch', (_e, c) => main(c)?.hello('switch'))
  pi.on('session_shutdown', (_e, c) => {
    if (isMain(c)) turnOff()
  })

  pi.on('input', (e, c) => {
    if (e?.source === 'interactive' && typeof e.text === 'string') main(c)?.onUserInput(e.text)
    return undefined
  })
  // A user message joined the conversation: a queued one (sent while the agent worked) has now been read.
  pi.on('message_end', (e, c) => {
    main(c)?.onMessageEnd(e?.message)
  })
  pi.on('agent_start', (_e, c) => {
    main(c)?.onRunStart()
    const s = sub(c)
    s?.ctl?.onSubagentStart({ id: s.id, name: s.name, parentId: s.parentId }, modelId(c?.model))
  })
  pi.on('turn_end', (e, c) => {
    main(c)?.onTurnEnd(e?.message)
    const s = sub(c)
    s?.ctl?.onSubagentTurnEnd(s.id, e?.message)
  })
  pi.on('agent_end', (e, c) => {
    main(c)?.onAgentEnd(e?.messages)
    const s = sub(c)
    s?.ctl?.onSubagentEnd(s.id, e?.messages)
  })
  pi.on('tool_execution_start', (e, c) => {
    main(c)?.onToolStart(String(e?.toolCallId ?? ''), String(e?.toolName ?? ''), e?.args)
    const s = sub(c)
    s?.ctl?.onSubagentTool(s.id, String(e?.toolName ?? ''), e?.args, typeof e?.intent === 'string' ? e.intent : undefined, modelId(c?.model))
  })
  // Spike-verified: `result` is `{ content: [{ type: 'text', text }], details }`; a `todo` call's details carry the whole list.
  pi.on('tool_execution_end', (e, c) => {
    const ctl = main(c)
    if (!ctl) return
    ctl.onToolEnd(String(e?.toolCallId ?? ''), String(e?.toolName ?? ''), e?.isError === true, e?.result)
    if (e?.toolName === 'todo') ctl.onTodos(e?.result?.details)
  })
  pi.on('tool_call', async (e, c) => {
    const ctl = main(c)
    if (!ctl || e?.toolName !== 'ask') return undefined
    const html = e?.input?.html
    if (typeof html !== 'string') return undefined
    return ctl.interceptAsk(html, signal => c.ui.select('⏳ Waiting for your answer on the phone', ['Answer here instead'], { signal }))
  })
  pi.on('tool_approval_requested', (e, c) => main(c)?.onApprovalRequested({ toolCallId: String(e.toolCallId), toolName: String(e.toolName) }))
  pi.on('tool_approval_resolved', (e, c) => main(c)?.onApprovalResolved({ toolCallId: String(e.toolCallId), approved: e.approved === true }))
  pi.on('session_before_compact', (_e, c) => { main(c)?.onCompaction('start') })
  pi.on('auto_compaction_start', (_e, c) => main(c)?.onCompaction('start'))
  pi.on('auto_compaction_end', (_e, c) => main(c)?.onCompaction('end'))
  pi.on('session_compact', (_e, c) => main(c)?.onCompaction('end'))
  pi.on('plan_review_requested', (e, c) => main(c)?.onPlanReviewRequested(e))
  pi.on('plan_review_resolved', (e, c) => main(c)?.onPlanReviewResolved(e))
  pi.on('mode_changed', (_e, c) => main(c)?.emitState())
}
