import { basename } from 'node:path'
import { describeForm, formatAskAnswer, formatFreeTextAnswer, parseAskForm, singleChoice } from '../../protocol/askForm'
import type { Ack, Command, SessionEvent } from '../../protocol/messages'
import { statusOf, type PendingRequest, type SessionRecord, type SessionRegistry } from '../registry'
import type { EditThrottle } from '../throttle'
import type { TopicStore } from '../topics'
import { TelegramError, type BotApi } from './api'
import { doneStatusText, escapeHtml, historyRecapText, htmlToPlain, redact, splitMessage, statusText, truncate, turnDoneText } from './format'
import type { InlineKeyboard, TgCallbackQuery, TgMessage, TgUpdate } from './types'

const isParseError = (err: unknown) => err instanceof TelegramError && err.code === 400 && /can't parse entities/i.test(err.description)

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const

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
  topics: TopicStore
  throttle: EditThrottle
  chatId: number
  sendCommand(sessionId: string, command: Command): Promise<Ack>
  setMenuTarget(sessionId: string): void
  now?: () => number
  log?: (m: string) => void
}

type CallbackAction =
  | { sessionId: string; type: 'command'; command: Command }
  | { sessionId: string; type: 'open' | 'full_reply' | 'models' | 'thinking' }
  | { sessionId: string; type: 'refine'; requestId: string }

interface SendOpts {
  html?: boolean
  notify?: boolean
  keyboard?: InlineKeyboard
}

const STATUS_DOT = { working: '🟢', idle: '⚪', waiting: '❓', offline: '⚫' } as const
const CALLBACK_CAP = 2000
const HELP = [
  'Reply here to prompt (or steer a running turn).',
  '/stop · /compact [focus] · /model [spec] · /think [level]',
  '/plan [on|off] · /goal <objective>|pause|resume|drop · /loop [prompt]|off',
  '/status · /remote_off',
].join('\n')

export class TelegramFront implements FrontLike {
  private readonly statusMsg = new Map<string, number>()
  private readonly approvalMsg = new Map<string, { sessionId: string; messageId: number; text: string }>()
  private readonly requestMsg = new Map<string, { sessionId: string; messageId: number; text: string; html: boolean }>()
  private readonly awaitingRefine = new Map<string, string>()
  private readonly callbacks = new Map<string, CallbackAction>()
  private callbackSeq = 0
  private readonly now: () => number
  private readonly log: (m: string) => void

  constructor(private readonly d: FrontDeps) {
    this.now = d.now ?? Date.now
    this.log = d.log ?? (m => console.log(`[front] ${m}`))
  }

  // ---------- outgoing ----------

  async sessionConnected(rec: SessionRecord): Promise<void> {
    const thread = await this.ensureTopic(rec)
    await this.expireStaleMessages(rec.info.sessionId, thread)
    await this.send(thread, `🟢 remote on · ${rec.info.cwd} · ${rec.model}`, { notify: false })
    if (rec.stale) {
      await this.send(thread, '⚠️ This OMP session runs older remote-omp code, so some features (like tool output) are missing. On the Mac: quit it, run omp -r, then /remote on.', { notify: false })
    }
  }

  async sessionEvent(rec: SessionRecord, ev: SessionEvent): Promise<void> {
    const id = rec.info.sessionId
    const thread = await this.ensureTopic(rec)
    switch (ev.kind) {
      case 'run_start': {
        const messageId = await this.send(thread, statusText(rec, this.now()), { notify: false })
        this.statusMsg.set(id, messageId)
        return
      }
      case 'tool_start':
      case 'tool_end':
      case 'todos':
      case 'usage':
      case 'subagent':
        if (this.statusMsg.has(id)) this.d.throttle.schedule(id, () => this.editStatus(rec, thread, statusText(rec, this.now())))
        return
      case 'turn_done': {
        this.d.throttle.cancel(id)
        if (this.statusMsg.has(id)) await this.editStatus(rec, thread, doneStatusText(ev))
        this.statusMsg.delete(id)
        await this.send(thread, turnDoneText(rec.info.title, ev), {
          html: true,
          notify: true,
          keyboard: [
            [this.button('🗜 Compact', { sessionId: id, type: 'command', command: { kind: 'compact' } }), this.button('🧠 Model', { sessionId: id, type: 'models' })],
            [this.button('📄 Full reply', { sessionId: id, type: 'full_reply' }), this.button('📱 Open', { sessionId: id, type: 'open' })],
          ],
        })
        return
      }
      case 'approval_waiting': {
        const text = `⏸ ${rec.info.title} · waiting for approval on Mac · ${ev.toolName}`
        const messageId = await this.send(thread, text, {
          notify: true,
          keyboard: [[this.button('⏹ Stop', { sessionId: id, type: 'command', command: { kind: 'abort' } })]],
        })
        this.approvalMsg.set(ev.toolCallId, { sessionId: id, messageId, text })
        return
      }
      case 'approval_resolved': {
        const m = this.approvalMsg.get(ev.toolCallId)
        if (!m) return
        this.approvalMsg.delete(ev.toolCallId)
        await this.edit(thread, m.messageId, `${m.text}\n${ev.approved ? '✔ approved on Mac' : '✗ denied on Mac'}`, { keyboard: [] })
        return
      }
      case 'error':
        await this.send(thread, `⚠️ ${rec.info.title} · ${truncate(ev.message, 1000)}`, { notify: true })
        return
      case 'compaction':
        if (ev.phase === 'end') await this.send(thread, '🗜 compacted', { notify: false })
        return
      case 'history': {
        if (ev.reason === 'reconnect') return
        const recap = historyRecapText(rec.info.title, ev.items)
        if (!recap) return
        await this.send(thread, recap, {
          html: true,
          notify: false,
          keyboard: [[this.button('📱 Open full history', { sessionId: id, type: 'open' })]],
        })
        return
      }
      default:
        return
    }
  }

  async request(rec: SessionRecord, req: PendingRequest): Promise<void> {
    const id = rec.info.sessionId
    const thread = await this.ensureTopic(rec)
    const p = req.payload
    if (p.kind === 'ask') {
      const form = await parseAskForm(p.html)
      const single = singleChoice(form)
      const text = `❓ <b>${escapeHtml(rec.info.title)}</b> asks:\n${escapeHtml(redact(truncate(describeForm(form), 3000)))}\n\n<i>Tap an option, reply with free text, or open the app.</i>`
      const keyboard: InlineKeyboard = single
        ? single.options.map(o => [this.button(truncate(o.label, 60), {
            sessionId: id, type: 'command',
            command: { kind: 'answer_ask', requestId: req.requestId, answer: formatAskAnswer({ [single.name]: o.value }) },
          })])
        : [[this.button('📱 Answer in app', { sessionId: id, type: 'open' })]]
      const messageId = await this.send(thread, text, { html: true, notify: true, keyboard })
      this.requestMsg.set(req.requestId, { sessionId: id, messageId, text, html: true })
      return
    }
    const text = `📋 <b>${escapeHtml(rec.info.title)}</b> · plan review: ${escapeHtml(p.title)}\n\n${escapeHtml(redact(truncate(p.planContent, 3000)))}`
    const keyboard: InlineKeyboard = p.choices.map(c => [
      c.id === 'refine'
        ? this.button(c.label, { sessionId: id, type: 'refine', requestId: req.requestId })
        : this.button(c.label, { sessionId: id, type: 'command', command: { kind: 'resolve_plan', requestId: req.requestId, choice: c.id } }),
    ])
    const messageId = await this.send(thread, text, { html: true, notify: true, keyboard })
    this.requestMsg.set(req.requestId, { sessionId: id, messageId, text, html: true })
  }

  async requestSettled(rec: SessionRecord, requestId: string, by: 'mac' | 'remote'): Promise<void> {
    const m = this.requestMsg.get(requestId)
    this.requestMsg.delete(requestId)
    if (this.awaitingRefine.get(rec.info.sessionId) === requestId) this.awaitingRefine.delete(rec.info.sessionId)
    if (!m) return
    const thread = await this.ensureTopic(rec)
    await this.edit(thread, m.messageId, `${m.text}\n\n${by === 'mac' ? '✔ answered on Mac' : '✔ answered from phone'}`, { html: m.html, keyboard: [] })
  }

  async sessionOffline(rec: SessionRecord): Promise<void> {
    const id = rec.info.sessionId
    const thread = await this.ensureTopic(rec)
    this.d.throttle.cancel(id)
    const status = this.statusMsg.get(id)
    if (status !== undefined) await this.edit(thread, status, '⚫ session offline', {})
    this.statusMsg.delete(id)
    await this.send(thread, '⚫ session offline', { notify: false })
  }

  // ---------- incoming ----------

  async handleUpdate(u: TgUpdate): Promise<void> {
    if (u.callback_query) return this.handleCallback(u.callback_query)
    const m = u.message
    if (!m || m.from?.id !== this.d.chatId || m.chat.type !== 'private' || typeof m.text !== 'string') return
    const sessionId = m.message_thread_id === undefined ? undefined : this.d.topics.sessionFor(m.message_thread_id)
    const text = m.text.trim()
    if (!sessionId) {
      await this.sendRoot(this.sessionsSummary())
      return
    }
    if (text.startsWith('/')) await this.handleSlash(sessionId, m, text)
    else await this.routeText(sessionId, m, text)
  }

  private async routeText(sessionId: string, m: TgMessage, text: string): Promise<void> {
    const rec = this.d.registry.get(sessionId)
    const thread = m.message_thread_id!
    if (!rec?.connected) {
      await this.send(thread, '⚫ session offline', { notify: false })
      return
    }
    const refine = this.awaitingRefine.get(sessionId)
    if (refine) {
      this.awaitingRefine.delete(sessionId)
      await this.run(sessionId, thread, { kind: 'resolve_plan', requestId: refine, choice: 'refine', feedback: text })
      return
    }
    const ask = [...rec.requests.values()].find(r => r.payload.kind === 'ask')
    if (ask) {
      await this.run(sessionId, thread, { kind: 'answer_ask', requestId: ask.requestId, answer: formatFreeTextAnswer(text) })
      return
    }
    const ack = await this.d.sendCommand(sessionId, { kind: 'prompt', text })
    if (ack.ok) await this.react(m.message_id)
    else await this.send(thread, `✗ ${ack.error ?? 'failed'}`, { notify: false })
  }

  private async handleSlash(sessionId: string, m: TgMessage, text: string): Promise<void> {
    const thread = m.message_thread_id!
    const [rawCmd = '', ...rest] = text.split(/\s+/)
    const cmd = rawCmd.replace(/@.*$/, '').toLowerCase()
    const arg = rest.join(' ').trim()
    const rec = this.d.registry.get(sessionId)
    switch (cmd) {
      case '/stop':
        return this.run(sessionId, thread, { kind: 'abort' }, '⏹ stopped')
      case '/compact':
        return this.run(sessionId, thread, arg ? { kind: 'compact', focus: arg } : { kind: 'compact' }, '🗜 compacting…')
      case '/model':
        return arg ? this.run(sessionId, thread, { kind: 'set_model', spec: arg }) : this.offerModels(sessionId, thread)
      case '/think':
        return arg ? this.run(sessionId, thread, { kind: 'set_thinking', level: arg }, `🧠 thinking ${arg}`) : this.offerThinking(sessionId, thread)
      case '/plan': {
        const on = arg ? arg === 'on' : !(rec?.modes ?? '').split(',').includes('plan')
        return this.run(sessionId, thread, { kind: 'mode', request: { mode: 'plan', action: on ? 'enter' : 'exit' } }, on ? '📝 plan mode on' : '📝 plan mode off')
      }
      case '/goal': {
        if (!arg) return void (await this.send(thread, 'usage: /goal <objective> | pause | resume | drop', { notify: false }))
        const request = ['pause', 'resume', 'drop'].includes(arg) ? { mode: 'goal', action: arg } : { mode: 'goal', action: 'enter', objective: arg }
        return this.run(sessionId, thread, { kind: 'mode', request }, '🎯 goal updated')
      }
      case '/loop': {
        const request = arg === 'off' ? { mode: 'loop', action: 'exit' } : arg ? { mode: 'loop', action: 'enter', prompt: arg } : { mode: 'loop', action: 'enter' }
        return this.run(sessionId, thread, { kind: 'mode', request }, arg === 'off' ? '🔁 loop off' : '🔁 loop on')
      }
      case '/status':
        return void (await this.send(thread, rec ? this.statusLine(rec) : 'unknown session', { notify: false }))
      case '/sessions':
        return void (await this.send(thread, this.sessionsSummary(), { notify: false }))
      case '/remote_off':
        return this.run(sessionId, thread, { kind: 'remote_off' }, '📴 remote off')
      default:
        return void (await this.send(thread, HELP, { notify: false }))
    }
  }

  private async handleCallback(q: TgCallbackQuery): Promise<void> {
    if (q.from.id !== this.d.chatId) return
    const action = q.data ? this.callbacks.get(q.data) : undefined
    if (!action) {
      await this.answerCallback(q.id, 'This button expired.')
      return
    }
    const rec = this.d.registry.get(action.sessionId)
    const thread = this.d.topics.get(action.sessionId)
    if (!rec || thread === undefined) {
      await this.answerCallback(q.id, 'Unknown session.')
      return
    }
    switch (action.type) {
      case 'command': {
        const ack = await this.d.sendCommand(action.sessionId, action.command)
        await this.answerCallback(q.id, ack.ok ? '✓' : `✗ ${ack.error ?? 'failed'}`)
        return
      }
      case 'open':
        this.d.setMenuTarget(action.sessionId)
        await this.answerCallback(q.id, 'Tap the menu button (OMP) to open this session.')
        return
      case 'full_reply':
        await this.answerCallback(q.id)
        for (const part of splitMessage(redact(rec.lastTurnText || '(no text reply)'))) await this.send(thread, part, { notify: false })
        return
      case 'models':
        await this.answerCallback(q.id)
        return this.offerModels(action.sessionId, thread)
      case 'thinking':
        await this.answerCallback(q.id)
        return this.offerThinking(action.sessionId, thread)
      case 'refine':
        this.awaitingRefine.set(action.sessionId, action.requestId)
        await this.answerCallback(q.id)
        await this.send(thread, '✏️ Reply with your feedback for the plan.', { notify: false })
        return
    }
  }

  // ---------- helpers ----------

  private async run(sessionId: string, thread: number, command: Command, okText = '✓'): Promise<void> {
    const ack = await this.d.sendCommand(sessionId, command)
    const detail = (ack.data as { model?: string } | undefined)?.model
    await this.send(thread, ack.ok ? (detail ? `✓ model ${detail}` : okText) : `✗ ${ack.error ?? 'failed'}`, { notify: false })
  }

  private async offerModels(sessionId: string, thread: number): Promise<void> {
    const ack = await this.d.sendCommand(sessionId, { kind: 'list_models' })
    if (!ack.ok) return void (await this.send(thread, `✗ ${ack.error ?? 'failed'}`, { notify: false }))
    const models = ((ack.data as { models?: string[] } | undefined)?.models ?? []).slice(0, 10)
    await this.send(thread, '🧠 Pick a model (all models: /model <name> or the app):', {
      notify: false,
      keyboard: models.map(m => [this.button(m, { sessionId, type: 'command', command: { kind: 'set_model', spec: m } })]),
    })
  }

  private async offerThinking(sessionId: string, thread: number): Promise<void> {
    await this.send(thread, '🧠 Thinking level:', {
      notify: false,
      keyboard: [THINKING_LEVELS.map(l => this.button(l, { sessionId, type: 'command', command: { kind: 'set_thinking', level: l } }))],
    })
  }

  private statusLine(rec: SessionRecord): string {
    const s = statusOf(rec)
    if (s === 'working') return statusText(rec, this.now())
    return `${STATUS_DOT[s]} ${s} · ${rec.model} · thinking ${rec.thinking} · modes ${rec.modes}`
  }

  private sessionsSummary(): string {
    const list = this.d.registry.list()
    if (list.length === 0) return 'No remote sessions. Run /remote on in an OMP session.'
    return list.map(r => `${STATUS_DOT[statusOf(r)]} ${r.info.title} · ${basename(r.info.cwd)} · ${r.model}`).join('\n')
  }

  private button(text: string, action: CallbackAction) {
    const key = (this.callbackSeq++).toString(36)
    this.callbacks.set(key, action)
    if (this.callbacks.size > CALLBACK_CAP) {
      const oldest = this.callbacks.keys().next().value
      if (oldest !== undefined) this.callbacks.delete(oldest)
    }
    return { text, callback_data: key }
  }

  private async expireStaleMessages(sessionId: string, thread: number): Promise<void> {
    for (const [requestId, message] of this.requestMsg) {
      if (message.sessionId !== sessionId) continue
      this.requestMsg.delete(requestId)
      await this.edit(thread, message.messageId, `${message.text}\n\n⚫ expired (reconnected)`, {
        html: message.html,
        keyboard: [],
      })
    }
    for (const [toolCallId, message] of this.approvalMsg) {
      if (message.sessionId !== sessionId) continue
      this.approvalMsg.delete(toolCallId)
      await this.edit(thread, message.messageId, `${message.text}\n⚫ expired (reconnected)`, { keyboard: [] })
    }
  }

  private async ensureTopic(rec: SessionRecord): Promise<number> {
    const existing = this.d.topics.get(rec.info.sessionId)
    if (existing !== undefined) return existing
    const name = truncate(`${basename(rec.info.cwd)} · ${rec.info.title}`, 128)
    const topic = await this.d.api.call<{ message_thread_id: number }>('createForumTopic', { chat_id: this.d.chatId, name })
    this.d.topics.set(rec.info.sessionId, topic.message_thread_id)
    return topic.message_thread_id
  }

  private async send(thread: number, text: string, o: SendOpts): Promise<number> {
    try {
      const r = await this.d.api.call<{ message_id: number }>('sendMessage', {
        chat_id: this.d.chatId,
        message_thread_id: thread,
        text: o.html ? text : redact(text),
        ...(o.html ? { parse_mode: 'HTML' } : {}),
        disable_notification: !o.notify,
        ...(o.keyboard ? { reply_markup: { inline_keyboard: o.keyboard } } : {}),
      })
      return r.message_id
    } catch (err) {
      // Markdown converted from agent text can still nest tags in a way Telegram refuses; never lose the message.
      if (!o.html || !isParseError(err)) throw err
      this.log('Telegram rejected the HTML; resending as plain text')
      return this.send(thread, htmlToPlain(text), { ...o, html: false })
    }
  }

  private async sendRoot(text: string): Promise<void> {
    await this.d.api.call('sendMessage', { chat_id: this.d.chatId, text: redact(text) })
  }

  private async edit(thread: number, messageId: number, text: string, o: { html?: boolean; keyboard?: InlineKeyboard }): Promise<number> {
    try {
      await this.d.api.call('editMessageText', {
        chat_id: this.d.chatId,
        message_id: messageId,
        text: o.html ? text : redact(text),
        ...(o.html ? { parse_mode: 'HTML' } : {}),
        ...(o.keyboard ? { reply_markup: { inline_keyboard: o.keyboard } } : {}),
      })
      return messageId
    } catch (err) {
      if (err instanceof TelegramError && err.description.includes('message is not modified')) return messageId
      if (o.html && isParseError(err)) return this.edit(thread, messageId, htmlToPlain(text), { ...o, html: false })
      this.log(`edit failed (${err instanceof Error ? err.message : String(err)}); sending a new message`)
      return this.send(thread, text, { html: o.html, notify: false, keyboard: o.keyboard })
    }
  }

  private async editStatus(rec: SessionRecord, thread: number, text: string): Promise<void> {
    const id = rec.info.sessionId
    const messageId = this.statusMsg.get(id)
    if (messageId === undefined) return
    const now = await this.edit(thread, messageId, text, {})
    if (this.statusMsg.has(id)) this.statusMsg.set(id, now)
  }

  private async react(messageId: number): Promise<void> {
    await this.d.api
      .call('setMessageReaction', { chat_id: this.d.chatId, message_id: messageId, reaction: [{ type: 'emoji', emoji: '👀' }] })
      .catch(err => this.log(`reaction failed: ${err instanceof Error ? err.message : String(err)}`))
  }

  private async answerCallback(id: string, text?: string): Promise<void> {
    await this.d.api.call('answerCallbackQuery', { callback_query_id: id, ...(text ? { text } : {}) }).catch(() => {})
  }
}
