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

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

export function formatCost(usd: number): string {
  return `$${usd.toFixed(2)}`
}

/** `waitingOn`: labels of background jobs still running, whose results the agent will pick up when they finish. */
export function finishedCard(title: string, durationMs: number, costUsd: number, summary: string, waitingOn: string[] = []): string {
  const head = `✅ <b>${escapeHtml(redact(title))}</b> finished · ${formatDuration(durationMs)} · ${formatCost(costUsd)}`
  const safeSummary = redact(summary).trim()
  const waiting = waitingOn.length === 0 ? ''
    : waitingOn.length === 1 ? `⏳ Waiting for background job: ${truncate(redact(waitingOn[0]!), 80)}`
      : `⏳ Waiting for ${waitingOn.length} background jobs`
  return [head, safeSummary, waiting].filter(Boolean).map((line, i) => i === 0 ? line : escapeHtml(line)).join('\n')
}

export function needsYouCard(title: string, what: string): string {
  return `🟡 <b>${escapeHtml(redact(title))}</b> needs you\n${escapeHtml(redact(what))}`
}

export function errorCard(title: string, message: string): string {
  return `🔴 <b>${escapeHtml(redact(title))}</b> error\n${escapeHtml(truncate(redact(message), 200))}`
}

const NAMED_HTML_ENTITIES: Record<string, string> = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' }

function decodeHtmlText(text: string): string {
  return text.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] !== '#') return NAMED_HTML_ENTITIES[name.toLowerCase()] ?? entity
    const hex = name[1]?.toLowerCase() === 'x'
    const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10)
    if (!Number.isInteger(point) || point < 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return entity
    return String.fromCodePoint(point)
  })
}

function plainHtmlText(html: string): string {
  return decodeHtmlText(html
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(?:p|label|legend|li|div|h[1-6])\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function attribute(tag: string, name: string): string {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? ''
}

function askDescription(html: string): string {
  const outsideFieldsets = html.replace(/<fieldset\b[^>]*>[\s\S]*?<\/fieldset>/gi, '')
  const paragraph = outsideFieldsets.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1]
  const paragraphText = paragraph ? plainHtmlText(paragraph) : ''
  if (paragraphText) return truncate(paragraphText, 160)

  const control = /<(input|textarea|select)\b[^>]*>/i.exec(html)
  if (control) {
    const before = html.slice(0, control.index)
    const lowerBefore = before.toLowerCase()
    const fieldsetStart = lowerBefore.lastIndexOf('<fieldset')
    const fieldsetEnd = lowerBefore.lastIndexOf('</fieldset>')
    if (fieldsetStart > fieldsetEnd) {
      const fieldset = html.slice(fieldsetStart, control.index)
      const legend = fieldset.match(/<legend\b[^>]*>([\s\S]*?)<\/legend>/i)?.[1]
      if (legend) return truncate(plainHtmlText(legend), 160)
    }

    const labelStart = lowerBefore.lastIndexOf('<label')
    const labelEnd = lowerBefore.lastIndexOf('</label>')
    const label = labelStart > labelEnd ? html.slice(labelStart, control.index).replace(/^<label\b[^>]*>/i, '') : ''
    const labelText = plainHtmlText(label)
    const type = attribute(control[0], 'type').toLowerCase()
    if (type === 'radio' || type === 'checkbox') return truncate(attribute(control[0], 'name') || labelText || 'Question', 160)
    return truncate(labelText || attribute(control[0], 'name') || 'Question', 160)
  }

  const label = html.match(/<label\b[^>]*>([\s\S]*?)<\/label>/i)?.[1]
  return truncate(plainHtmlText(label ?? '') || 'Question', 160)
}

export function needsYouText(rec: SessionRecord): string | null {
  const request = rec.requests.values().next().value
  if (request) {
    const payload = request.payload
    const text = payload.kind === 'plan' ? `Review plan: ${payload.title}` : askDescription(payload.html)
    return truncate(redact(text.replace(/\s+/g, ' ').trim()), 160)
  }
  const toolName = rec.approvals.values().next().value
  if (toolName) return redact(`Approve ${toolName} on the Mac`).replace(/\s+/g, ' ').trim()
  return null
}

/** Strips Telegram HTML back to readable plain text after Telegram rejects a card. */
export function htmlToPlain(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}
