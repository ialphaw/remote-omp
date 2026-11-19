import { basename } from 'node:path'
import type { SessionEvent } from '../../protocol/messages'
import { compactionResult, statusOf, type PendingRequest, type SessionRecord, type SessionRegistry } from '../registry'
import { TelegramError, type BotApi } from './api'
import { errorCard, escapeHtml, finishedCard, htmlToPlain, needsYouCard, needsYouText, redact, truncate } from './format'
import type { InlineButton, InlineKeyboard, TgCallbackQuery, TgUpdate } from './types'

const isParseError = (err: unknown) => err instanceof TelegramError && err.code === 400 && /can't parse entities/i.test(err.description)
const STATUS_DOT = { working: '🟢', idle: '⚪', waiting: '❓', offline: '⚫' } as const
const CALLBACK_CAP = 2000
const RECENTLY_VIEWED_MS = 60_000

export interface FrontLike {
  sessionConnected(rec: SessionRecord): Promise<void>
  sessionEvent(rec: SessionRecord, ev: SessionEvent): Promise<void>
  request(rec: SessionRecord, req: PendingRequest): Promise<void>
  requestSettled(rec: SessionRecord, requestId: string, by: 'mac' | 'remote'): Promise<void>
  sessionOffline(rec: SessionRecord): Promise<void>
}

export interface FrontDeps {
  api: BotApi
  registry: SessionRegistry
  chatId: number
  summarize(text: string): Promise<string>
  appUrl(): string | null
  setMenuTarget(sessionId: string): void
  now?: () => number
  log?: (m: string) => void
}

interface SendOptions {
  html?: boolean
  notify?: boolean
  keyboard?: InlineKeyboard
}

interface PendingCard {
  sessionId: string
  messageId: number
  text: string
}

export class TelegramFront implements FrontLike {
  private readonly approvalCards = new Map<string, PendingCard>()
  private readonly requestCards = new Map<string, PendingCard>()
  private readonly callbacks = new Map<string, string>()
  private callbackSeq = 0
  private readonly now: () => number
  private readonly log: (m: string) => void

  constructor(private readonly d: FrontDeps) {
    this.now = d.now ?? Date.now
    this.log = d.log ?? (m => console.log(`[front] ${m}`))
  }

  async sessionConnected(rec: SessionRecord): Promise<void> {
    await this.expirePendingCards(rec.info.sessionId)
  }

  async sessionEvent(rec: SessionRecord, ev: SessionEvent): Promise<void> {
    const id = rec.info.sessionId
    switch (ev.kind) {
      case 'turn_done': {
        const summary = await this.d.summarize(rec.lastTurnText || ev.summary)
        this.d.registry.setSummary(id, summary)
        await this.send(finishedCard(rec.info.title, ev.durationMs, ev.costUsd, summary, rec.jobs.map(j => j.label)), {
          html: true,
          notify: this.now() - rec.viewedAt >= RECENTLY_VIEWED_MS,
          keyboard: [[this.openButton(id, 'Open')]],
        })
        return
      }
      case 'approval_waiting': {
        const text = needsYouCard(rec.info.title, `Approve ${ev.toolName} on the Mac`)
        const messageId = await this.send(text, {
          html: true,
          notify: true,
          keyboard: [[this.openButton(id, 'Open')]],
        })
        this.approvalCards.set(ev.toolCallId, { sessionId: id, messageId, text })
        return
      }
      case 'approval_resolved': {
        const card = this.approvalCards.get(ev.toolCallId)
        if (!card) return
        this.approvalCards.delete(ev.toolCallId)
        const result = ev.approved ? '✔ approved on Mac' : '✗ denied on Mac'
        await this.edit(card.messageId, `${card.text}\n${result}`, { html: true, keyboard: [] })
        return
      }
      case 'error':
        await this.send(errorCard(rec.info.title, ev.message), {
          html: true,
          notify: true,
          keyboard: [[this.openButton(id, 'Open')]],
        })
        return
      case 'history':
        // Only when the user turns remote on: reconnects (e.g. every daemon restart) must not repeat the card.
        if (ev.reason === 'reconnect' || !rec.stale) return
        // <code> keeps Telegram from turning "/remote" into a tappable bot command.
        await this.send(`⚠️ <b>${escapeHtml(redact(rec.info.title))}</b> runs older remote-omp code. On the Mac: <code>omp -r</code>, then <code>/remote on</code>`, {
          html: true,
          notify: false,
          keyboard: [[this.openButton(id, 'Open')]],
        })
        return
      case 'compaction': {
        // Compaction of a long session can take many minutes: say when it is done (or failed) like a finished turn.
        if (ev.phase !== 'end') return
        const icon = ev.error ? '🔴' : '🗜'
        await this.send(`${icon} <b>${escapeHtml(redact(rec.info.title))}</b>\n${escapeHtml(redact(compactionResult(ev, rec.lastCompactionMs)))}`, {
          html: true,
          notify: Boolean(ev.error) || this.now() - rec.viewedAt >= RECENTLY_VIEWED_MS,
          keyboard: [[this.openButton(id, 'Open')]],
        })
        return
      }
      default:
        return
    }
  }

  async request(rec: SessionRecord, req: PendingRequest): Promise<void> {
    const id = rec.info.sessionId
    const what = needsYouText(rec) ?? 'Question'
    const text = needsYouCard(rec.info.title, what)
    const messageId = await this.send(text, {
      html: true,
      notify: true,
      keyboard: [[this.openButton(id, 'Open')]],
    })
    this.requestCards.set(req.requestId, { sessionId: id, messageId, text })
  }

  async requestSettled(rec: SessionRecord, requestId: string, by: 'mac' | 'remote'): Promise<void> {
    const card = this.requestCards.get(requestId)
    this.requestCards.delete(requestId)
    if (!card) return
    const result = by === 'mac' ? '✔ answered on Mac' : '✔ answered from phone'
    await this.edit(card.messageId, `${card.text}\n${result}`, { html: true, keyboard: [] })
  }

  async sessionOffline(rec: SessionRecord): Promise<void> {
    await this.expirePendingCards(rec.info.sessionId)
  }

  async handleUpdate(update: TgUpdate): Promise<void> {
    if (update.callback_query) {
      await this.handleCallback(update.callback_query)
      return
    }
    const message = update.message
    if (!message || message.from?.id !== this.d.chatId || message.chat.type !== 'private' || typeof message.text !== 'string') return
    await this.send(this.sessionsSummary(), { notify: false, keyboard: this.openButtons() })
  }

  private async handleCallback(query: TgCallbackQuery): Promise<void> {
    if (query.from.id !== this.d.chatId) return
    const sessionId = query.data ? this.callbacks.get(query.data) : undefined
    if (!sessionId) {
      await this.answerCallback(query.id, 'This button expired.')
      return
    }
    this.d.setMenuTarget(sessionId)
    await this.answerCallback(query.id, 'Tap the menu button to open it.')
  }

  private sessionsSummary(): string {
    const sessions = this.d.registry.list()
    if (sessions.length === 0) return 'No remote sessions. Run /remote on in an OMP session.'
    return redact(sessions.map(rec =>
      `${STATUS_DOT[statusOf(rec)]} ${rec.info.title} · ${basename(rec.info.cwd)} · ${rec.model}`,
    ).join('\n'))
  }

  private openButtons(): InlineKeyboard {
    return this.d.registry.list()
      .filter(rec => rec.connected)
      .slice(0, 8)
      .map(rec => [this.openButton(rec.info.sessionId, `Open · ${truncate(redact(rec.info.title), 52)}`)])
  }

  private openButton(sessionId: string, text: string): InlineButton {
    const safeText = truncate(redact(text), 64)
    const currentUrl = this.d.appUrl()
    if (currentUrl) {
      const base = currentUrl.endsWith('/') ? currentUrl : `${currentUrl}/`
      return { text: safeText, web_app: { url: `${base}?s=${encodeURIComponent(sessionId)}` } }
    }
    const key = (this.callbackSeq++).toString(36)
    this.callbacks.set(key, sessionId)
    if (this.callbacks.size > CALLBACK_CAP) {
      const oldest = this.callbacks.keys().next().value
      if (oldest !== undefined) this.callbacks.delete(oldest)
    }
    return { text: safeText, callback_data: key }
  }

  private async expirePendingCards(sessionId: string): Promise<void> {
    for (const [requestId, card] of this.requestCards) {
      if (card.sessionId !== sessionId) continue
      this.requestCards.delete(requestId)
      await this.edit(card.messageId, `${card.text}\n⚫ expired`, { html: true, keyboard: [] })
    }
    for (const [toolCallId, card] of this.approvalCards) {
      if (card.sessionId !== sessionId) continue
      this.approvalCards.delete(toolCallId)
      await this.edit(card.messageId, `${card.text}\n⚫ expired`, { html: true, keyboard: [] })
    }
  }

  private async send(text: string, options: SendOptions = {}): Promise<number> {
    const html = Boolean(options.html)
    try {
      const result = await this.d.api.call<{ message_id: number }>('sendMessage', {
        chat_id: this.d.chatId,
        text: redact(text),
        ...(html ? { parse_mode: 'HTML' } : {}),
        disable_notification: !options.notify,
        ...(options.keyboard ? { reply_markup: { inline_keyboard: options.keyboard } } : {}),
      })
      return result.message_id
    } catch (err) {
      if (!html || !isParseError(err)) throw err
      this.log('Telegram rejected the HTML; resending as plain text')
      return this.send(htmlToPlain(text), { ...options, html: false })
    }
  }

  private async edit(messageId: number, text: string, options: { html?: boolean; keyboard?: InlineKeyboard }): Promise<void> {
    const html = Boolean(options.html)
    try {
      await this.d.api.call('editMessageText', {
        chat_id: this.d.chatId,
        message_id: messageId,
        text: redact(text),
        ...(html ? { parse_mode: 'HTML' } : {}),
        ...(options.keyboard ? { reply_markup: { inline_keyboard: options.keyboard } } : {}),
      })
    } catch (err) {
      if (err instanceof TelegramError && err.description.includes('message is not modified')) return
      if (html && isParseError(err)) {
        await this.edit(messageId, htmlToPlain(text), { ...options, html: false })
        return
      }
      this.log(`edit failed (${err instanceof Error ? err.message : String(err)}); sending a new message`)
      await this.send(text, { html, notify: false, keyboard: options.keyboard })
    }
  }

  private async answerCallback(id: string, text?: string): Promise<void> {
    await this.d.api.call('answerCallbackQuery', { callback_query_id: id, ...(text ? { text: redact(text) } : {}) }).catch(() => {})
  }
}
