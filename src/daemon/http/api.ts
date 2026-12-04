import { realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { formatAskAnswer, parseAskForm, type AskValues } from '../../protocol/askForm'
import { COMMAND_KINDS, withAttachedNote, type Ack, type Command, type SessionChoice } from '../../protocol/messages'
import { statusOf, type SessionRecord, type SessionRegistry } from '../registry'
import { needsYouText, redact } from '../telegram/format'
import type { Transcriber } from '../stt'
import { AttachmentError, saveAttachments } from '../uploads'
import type { MacStatsSource } from '../macstats'
import type { AccountSwitch, UsageSource } from '../usage'
import { validateInitData } from './initData'

/** Commands only newer extension code answers: a session still on older code gets told to restart instead. */
const STALE_KINDS: ReadonlySet<string> = new Set(['rename', 'btw', 'new_session', 'list_sessions', 'resume_session'])

export interface ApiDeps {
  registry: SessionRegistry
  sendCommand(sessionId: string, command: Command): Promise<Ack>
  botToken: string
  allowedUserId: number
  menuTarget(): string | null
  staticDir: string
  /** Speech-to-text for the message box's 🎙 button; absent when it is switched off. */
  transcriber?: Transcriber
  nowSec?: () => number
  /** Timings the Mini App measures on the phone (taps, requests, page load), one JSON line each. */
  perfLog?: (line: string) => void
  /** Where photos and files sent with a prompt are saved (one folder per session). */
  uploadDir?: string
  /** Claude/Codex/… subscription limits for the Usage screen. */
  usage?: UsageSource
  /** Turns a Claude/Codex/… account on or off in OMP, from the Usage screen. */
  accounts?: AccountSwitch
  /** Temperatures, load, power, memory and battery of the Mac, for the home screen. */
  mac?: MacStatsSource
}

const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
}

function redactStrings(value: unknown): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(redactStrings)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStrings(item)]))
  }
  return value
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(redactStrings(body)), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

/** About 10 minutes of AAC/Opus speech; a dictated message is far less. */
const AUDIO_MAX_BYTES = 20 * 1024 * 1024
const PERF_MAX_EVENTS = 100

/** Picture types a reply can show; nothing else is served, so a path in a reply cannot read other files. */
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
}
const IMAGE_MAX_BYTES = 20 * 1024 * 1024

/**
 * A picture a reply points to (`<img src="docs/mockup.png">`, `![…](/tmp/chart.png)`): relative paths are in the
 * session's folder. Only image files; an SVG is sandboxed, so opened on its own it cannot run scripts. 404 with the
 * reason when it is not there (4xx, not 5xx: the tunnel replaces 5xx bodies).
 */
async function replyImage(cwd: string, wanted: string): Promise<Response> {
  if (!wanted) return json({ error: 'no path' }, 400)
  const type = IMAGE_TYPES[extname(wanted.split(/[?#]/)[0]!).toLowerCase()]
  if (!type) return json({ error: 'not an image file' }, 415)
  const file = isAbsolute(wanted) ? wanted : resolve(cwd, wanted.split(/[?#]/)[0]!)
  try {
    const real = await realpath(file)
    // A link named .png that points at something else is refused too.
    if (!IMAGE_TYPES[extname(real).toLowerCase()]) return json({ error: 'not an image file' }, 415)
    const info = await stat(real)
    if (!info.isFile()) return json({ error: 'not a file' }, 404)
    if (info.size > IMAGE_MAX_BYTES) return json({ error: 'image too large' }, 413)
    return new Response(Bun.file(real), { headers: {
      'content-type': type, 'cache-control': 'private, max-age=300',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    } })
  } catch {
    return json({ error: 'not found on the Mac' }, 404)
  }
}

function summary(r: SessionRecord) {
  return {
    sessionId: r.info.sessionId,
    title: r.info.title,
    project: basename(r.info.cwd),
    cwd: r.info.cwd,
    model: r.model,
    thinking: r.thinking,
    modes: r.modes,
    status: statusOf(r),
    costUsd: r.usage.costUsd,
    contextPercent: r.usage.contextPercent,
    tokens: r.usage.tokens,
    contextWindow: r.usage.contextWindow,
    lastActivity: r.lastActivity,
    currentTool: r.currentTool ? redact(r.currentTool) : null,
    runStartedAt: r.runStartedAt,
    compacting: r.compacting,
    compactingSince: r.compactingSince,
    stale: r.stale,
    lastSummary: r.lastSummary,
    needsYou: needsYouText(r),
    agentsRunning: [...r.subagents.values()].filter(s => s.status === 'running').length,
    jobsRunning: r.jobs.length,
  }
}

async function detail(r: SessionRecord) {
  const requests = await Promise.all(
    [...r.requests.values()].map(async q =>
      q.payload.kind === 'ask'
        ? { requestId: q.requestId, kind: 'ask' as const, form: await parseAskForm(q.payload.html) }
        : { requestId: q.requestId, kind: 'plan' as const, title: q.payload.title, planContent: redact(q.payload.planContent), choices: q.payload.choices },
    ),
  )
  return {
    ...summary(r),
    rev: r.rev,
    // Tool bodies stay out of the 2.5 s poll; the Mini App fetches one when you expand it.
    timeline: r.timeline.map(t => ({ id: t.id, at: t.at, kind: t.kind, text: redact(t.text), isError: t.isError, badge: t.badge, hasBody: Boolean(t.detail || t.output || t.images?.length), ...(t.kind === 'btw' ? { question: redact(t.question ?? ''), answering: Boolean(t.answering) } : {}) })),
    todos: r.todos,
    approvals: [...r.approvals.entries()].map(([toolCallId, toolName]) => ({ toolCallId, toolName })),
    requests,
    subagents: [...r.subagents.values()].map(s => ({ ...s, timeline: s.timeline.map(redact) })),
    jobs: r.jobs,
    /** Messages sent while the agent worked that it has not read yet; the chat shows them as queued. */
    queued: r.queued.map(redact),
  }
}

export function createHandler(deps: ApiDeps): (req: Request) => Promise<Response> {
  return async req => {
    const url = new URL(req.url)
    const path = url.pathname
    const asset = STATIC[path]
    if (req.method === 'GET' && asset) {
      return new Response(Bun.file(join(deps.staticDir, asset.file)), { headers: { 'content-type': asset.type, 'cache-control': 'no-store' } })
    }
    if (!path.startsWith('/api/')) return new Response('not found', { status: 404 })

    const auth = validateInitData(req.headers.get('x-telegram-init-data') ?? '', deps.botToken, deps.allowedUserId, deps.nowSec?.())
    if (!auth.ok) return json({ error: auth.reason }, 401)

    if (req.method === 'GET' && path === '/api/sessions') {
      return json({ target: deps.menuTarget(), sessions: deps.registry.list().map(summary) })
    }
    // The Mac's temperatures and load (macmon). 422 on failure (the reason survives the tunnel).
    if (req.method === 'GET' && path === '/api/mac') {
      if (!deps.mac) return json({ error: 'Mac readings are off' }, 501)
      try {
        return json(await deps.mac.read())
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 422)
      }
    }
    // The Usage screen: how much of each subscription's 5-hour and weekly limits is spent. 422 (not 5xx) on failure,
    // so the reason survives the Cloudflare tunnel.
    if (req.method === 'GET' && path === '/api/usage') {
      if (!deps.usage) return json({ error: 'usage is off on the Mac' }, 501)
      try {
        return json(await deps.usage.report(url.searchParams.get('fresh') === '1'))
      } catch (err) {
        return json({ error: `could not read usage: ${err instanceof Error ? err.message : String(err)}` }, 422)
      }
    }
    // The Usage screen's switch: turn an account on or off in OMP, then answer with fresh numbers.
    const account = path.match(/^\/api\/usage\/accounts\/(\d+)$/)
    if (req.method === 'POST' && account) {
      if (!deps.accounts || !deps.usage) return json({ ok: false, error: 'account switching is off on the Mac' }, 501)
      const body = (await req.json().catch(() => null)) as { enabled?: unknown } | null
      if (typeof body?.enabled !== 'boolean') return json({ ok: false, error: 'expected {enabled: true|false}' }, 400)
      try {
        const id = Number(account[1])
        const result = deps.accounts.setEnabled(id, body.enabled)
        if (!result.ok) return json(result, 409)
        // Turning on makes OMP refresh the login; a dead one fails and OMP turns the account off again a moment
        // later. The first report can still show it on without numbers, so look once more before answering.
        const find = (u: Awaited<ReturnType<UsageSource['report']>>) => u.accounts.find(a => a.id === id)
        let usage = await deps.usage.report(true)
        if (body.enabled && find(usage)?.state === 'stale') usage = await deps.usage.report(true)
        const now = find(usage)
        const warning = body.enabled && now && !now.enabled
          ? now.needsLogin ? `its sign-in expired, so OMP turned it off again; run omp login ${now.provider} on the Mac` : `OMP turned it off again: ${now.note}`
          : undefined
        return json({ ok: true, usage, warning })
      } catch (err) {
        return json({ ok: false, error: `could not change the account: ${err instanceof Error ? err.message : String(err)}` }, 422)
      }
    }
    // 🎙 in the message box: the recording comes back as text for the box, to read over before sending.
    // Failures are 4xx/501: Cloudflare's tunnel swaps an origin 502/503 for its own page, losing the reason.
    if (req.method === 'POST' && path === '/api/transcribe') {
      if (!deps.transcriber) return json({ error: 'speech-to-text is off on the Mac' }, 501)
      const audio = new Uint8Array(await req.arrayBuffer())
      if (audio.byteLength === 0) return json({ error: 'empty recording' }, 400)
      if (audio.byteLength > AUDIO_MAX_BYTES) return json({ error: 'recording too long' }, 413)
      try {
        const { text } = await deps.transcriber.transcribe(audio, req.headers.get('content-type') ?? '')
        return json({ text: text.trim() })
      } catch (err) {
        return json({ error: `could not transcribe: ${err instanceof Error ? err.message : String(err)}` }, 422)
      }
    }
    // The phone reports how long things took there; the Mac cannot see network or render time otherwise.
    if (req.method === 'POST' && path === '/api/perf') {
      const body = await req.json().catch(() => null) as { events?: unknown } | null
      const events = Array.isArray(body?.events) ? body.events.slice(0, PERF_MAX_EVENTS) : null
      if (!events) return json({ error: 'expected {events: [...]}' }, 400)
      const at = new Date().toISOString()
      for (const e of events) if (e && typeof e === 'object') deps.perfLog?.(redact(JSON.stringify({ at, ...e })).slice(0, 2_000))
      return json({ ok: true })
    }
    const m = path.match(/^\/api\/sessions\/([^/]+)(?:\/(command|ask|items|file)(?:\/([^/]+))?)?$/)
    if (!m) return json({ error: 'not found' }, 404)
    const sessionId = decodeURIComponent(m[1]!)
    const rec = deps.registry.get(sessionId)
    if (rec && req.method === 'GET' && m[2] === 'file') return replyImage(rec.info.cwd, url.searchParams.get('path') ?? '')
    if (!rec) return json({ error: 'unknown session' }, 404)
    if (req.method === 'DELETE' && !m[2]) {
      return deps.registry.forget(sessionId) ? json({ ok: true }) : json({ error: 'only offline sessions can be removed' }, 409)
    }
    if (req.method === 'GET' && !m[2]) {
      deps.registry.markViewed(sessionId)
      if (url.searchParams.has('since') && Number(url.searchParams.get('since')) === rec.rev) {
        return json({ unchanged: true, rev: rec.rev })
      }
      return json(await detail(rec))
    }
    if (req.method === 'GET' && m[2] === 'items' && m[3]) {
      const item = deps.registry.item(sessionId, Number(m[3]))
      if (!item) return json({ error: 'unknown item' }, 404)
      return json({ detail: redact(item.detail ?? ''), output: redact(item.output ?? ''), images: item.images ?? [], isError: Boolean(item.isError) })
    }
    if (req.method === 'POST' && m[2] === 'command') {
      const body = (await req.json().catch(() => null)) as { command?: { kind?: unknown; text?: unknown; attachments?: unknown } } | null
      const kind = body?.command?.kind
      if (typeof kind !== 'string' || !COMMAND_KINDS.has(kind)) return json({ error: 'invalid command' }, 400)
      // Sessions started before these existed answer them with nothing; say what to do instead of "failed".
      if (STALE_KINDS.has(kind) && rec.stale) return json({ ok: false, error: 'restart this session on the Mac first (omp -r, then /remote on)' })
      const { attachments, ...command } = body!.command as Command & { attachments?: unknown }
      // Photos and files from the phone: saved here, their paths appended to the prompt, and passed to the session.
      if (command.kind === 'prompt' && attachments !== undefined) {
        if (!deps.uploadDir) return json({ ok: false, error: 'attachments are off on the Mac' }, 501)
        if (typeof command.text !== 'string') return json({ error: 'invalid command' }, 400)
        try {
          const files = await saveAttachments(deps.uploadDir, sessionId, attachments)
          return json(await deps.sendCommand(sessionId, { kind: 'prompt', text: withAttachedNote(command.text.trim(), files), files }))
        } catch (err) {
          if (err instanceof AttachmentError) return json({ ok: false, error: err.message }, 400)
          throw err
        }
      }
      // Only the daemon names files on the Mac: paths a client sends are dropped.
      if (command.kind === 'prompt') return json(await deps.sendCommand(sessionId, { kind: 'prompt', text: command.text }))
      if (command.kind === 'list_sessions') {
        // Which of them a terminal on the Mac has open right now: resuming one there too opens it twice.
        const ack = await deps.sendCommand(sessionId, command)
        const sessions = (ack.data as { sessions?: SessionChoice[] } | undefined)?.sessions
        if (!ack.ok || !Array.isArray(sessions)) return json(ack)
        return json({ ...ack, data: { sessions: sessions.map(s => ({ ...s, title: redact(s.title), ...(deps.registry.get(s.id)?.connected ? { open: true } : {}) })) } })
      }
      return json(await deps.sendCommand(sessionId, command as Command))
    }
    if (req.method === 'POST' && m[2] === 'ask' && m[3]) {
      const body = (await req.json().catch(() => null)) as { values?: AskValues } | null
      if (!body?.values || typeof body.values !== 'object') return json({ error: 'invalid values' }, 400)
      return json(await deps.sendCommand(sessionId, { kind: 'answer_ask', requestId: decodeURIComponent(m[3]), answer: formatAskAnswer(body.values) }))
    }
    return json({ error: 'not found' }, 404)
  }
}
