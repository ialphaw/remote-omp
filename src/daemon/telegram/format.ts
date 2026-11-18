import type { HistoryItem, SessionEvent, TodoPhase } from '../../protocol/messages'
import type { SessionRecord } from '../registry'

const WHOLE_SECRETS: RegExp[] = [
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
]
// Anchored at a word start and bounded on both sides of the keyword, so long identifier-like runs stay linear.
const KEY_VALUE = /(?<![A-Za-z0-9_])([A-Za-z0-9_]{0,40}?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[A-Za-z0-9_]{0,40}\s*[:=]\s*)(["']?)[^\s"']{6,}\2/gi
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+\/-]{8,}=*/gi

export function redact(text: string): string {
  let out = text
  for (const re of WHOLE_SECRETS) out = out.replace(re, '[redacted]')
  out = out.replace(KEY_VALUE, (_m, prefix: string) => `${prefix}[redacted]`)
  return out.replace(BEARER, '$1[redacted]')
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export function splitMessage(text: string, max = 4096): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > max) {
    const nl = rest.lastIndexOf('\n', max)
    const cut = nl > 0 ? nl : max
    parts.push(rest.slice(0, cut))
    rest = rest.slice(nl > 0 ? cut + 1 : cut)
  }
  if (rest) parts.push(rest)
  return parts
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

export function formatCost(usd: number): string {
  return `$${usd.toFixed(2)}`
}

export function todoProgress(phases: TodoPhase[]): string {
  const tasks = phases.flatMap(p => p.tasks)
  if (tasks.length === 0) return ''
  const done = tasks.filter(t => t.status === 'completed').length
  const active = tasks.find(t => t.status === 'in_progress')
  return `${done}/${tasks.length}${active ? ` · ${active.content}` : ''}`
}

/** Plain text (no HTML) for the per-turn status message. */
export function statusText(rec: SessionRecord, now: number): string {
  const lines = [`⏳ working · ${formatDuration(now - (rec.runStartedAt ?? now))}`]
  if (rec.currentTool) lines.push(`🔧 ${truncate(redact(rec.currentTool), 200)}`)
  const todos = todoProgress(rec.todos)
  if (todos) lines.push(`☑ ${truncate(redact(todos), 200)}`)
  const ctx = rec.usage.contextPercent === null ? '' : ` · ctx ${Math.round(rec.usage.contextPercent)}%`
  const running = [...rec.subagents.values()].filter(s => s.status === 'running').length
  if (running) lines.push(`🤖 ${running} subagent${running === 1 ? '' : 's'} running`)
  lines.push(`💲 ${formatCost(rec.usage.costUsd)}${ctx}`)
  return lines.join('\n')
}

type TurnDone = Extract<SessionEvent, { kind: 'turn_done' }>

export function doneStatusText(ev: TurnDone): string {
  return `✔ done · ${formatDuration(ev.durationMs)} · ${formatCost(ev.costUsd)}`
}

/** Inline markdown on already-escaped text → Telegram HTML (bold, italic, links, headings, bullets). */
function formatEscaped(esc: string): string {
  return esc
    .replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>')
    .replace(/^(\s*)[-*+]\s+/gm, '$1• ')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s"]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\w)/g, '$1<i>$2</i>')
}

function inlineToHtml(text: string): string {
  // Odd indexes are inline code spans; they stay literal.
  return text.split(/`([^`\n]+)`/).map((part, n) => (n % 2 ? `<code>${escapeHtml(part)}</code>` : formatEscaped(escapeHtml(part)))).join('')
}

/**
 * Converts the markdown agents write into Telegram's HTML subset. Crossing markup can still yield HTML Telegram
 * rejects; TelegramFront resends such messages as plain text.
 */
export function mdToTelegramHtml(text: string): string {
  const out: string[] = []
  const fence = /```[^\n]*\n([\s\S]*?)(?:\n```|$)/g
  let last = 0
  for (let m = fence.exec(text); m; m = fence.exec(text)) {
    out.push(inlineToHtml(text.slice(last, m.index)))
    out.push(`<pre>${escapeHtml(m[1] ?? '')}</pre>`)
    last = fence.lastIndex
  }
  out.push(inlineToHtml(text.slice(last)))
  return out.join('')
}

/** Strips Telegram HTML back to readable plain text (used when Telegram refuses to parse a message). */
export function htmlToPlain(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/** HTML for the notifying turn-done message. */
export function turnDoneText(title: string, ev: TurnDone): string {
  const body = ev.summary.trim() ? mdToTelegramHtml(redact(ev.summary)) : '<i>(no text reply)</i>'
  return `✅ <b>${escapeHtml(title)}</b> · turn done · ${formatDuration(ev.durationMs)} · ${formatCost(ev.costUsd)}\n\n${body}`
}

const RECAP_TURNS = 5
const RECAP_LIMIT = 4000

/**
 * HTML recap of the last few turns (your prompt plus the agent's final reply), or null when there is nothing to show.
 * Tool lines are left out: the full transcript lives in the Mini App.
 */
export function historyRecapText(title: string, items: HistoryItem[]): string | null {
  const turns: { prompt: string; reply: string }[] = []
  for (const item of items) {
    if (item.kind === 'user') turns.push({ prompt: item.text, reply: '' })
    else if (item.kind === 'assistant' && turns.length > 0) turns[turns.length - 1]!.reply = item.text
  }
  if (turns.length === 0) return null
  const render = (t: { prompt: string; reply: string }) =>
    `❯ <b>${escapeHtml(redact(truncate(t.prompt.replace(/\s+/g, ' '), 300)))}</b>\n${t.reply ? mdToTelegramHtml(redact(truncate(t.reply, 600))) : '<i>(no reply)</i>'}`
  let shown = turns.slice(-RECAP_TURNS)
  const build = () => {
    const head = `📜 <b>${escapeHtml(title)}</b> · ${shown.length === turns.length ? 'earlier in this session' : `last ${shown.length} of ${turns.length} turns`}`
    return `${head}\n\n${shown.map(render).join('\n\n')}`
  }
  let text = build()
  while (text.length > RECAP_LIMIT && shown.length > 1) {
    shown = shown.slice(1)
    text = build()
  }
  return text
}
