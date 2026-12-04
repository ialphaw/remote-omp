import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandler } from '../../src/daemon/http/api'
import { SessionRegistry } from '../../src/daemon/registry'
import type { Transcriber } from '../../src/daemon/stt'
import { buildUsage, type RawHistory, type RawLive, type UsageSource } from '../../src/daemon/usage'
import { codeFingerprint } from '../../src/protocol/build'
import type { Command } from '../../src/protocol/messages'
import { sign } from '../daemon/http/sign'

const TOKEN = '123:e2e'
const USER = 42
const MINIAPP = join(import.meta.dir, '..', '..', 'src', 'miniapp')

/**
 * The real daemon HTTP handler and the real Mini App files, with sessions held in a SessionRegistry the test feeds
 * directly. Only Telegram is faked: its script is replaced by a stub carrying correctly signed initData.
 */
export function startFixture() {
  const registry = new SessionRegistry()
  const commands: [string, Command][] = []
  /** Saved sessions the fake Mac can resume. */
  const savedTitles: Record<string, string> = { 'saved-1': 'Payments retry bug' }
  const transcribed: { bytes: number; type: string }[] = []
  /** Where the fake Mac saves photos and files sent with prompts. */
  const uploadDir = mkdtempSync(join(tmpdir(), 'romp-e2e-uploads-'))
  /** What the fake Mac hears in the next recording. */
  const speech = { text: 'dictated from the phone' }
  const transcriber: Transcriber = {
    async transcribe(audio, mime) {
      transcribed.push({ bytes: audio.byteLength, type: mime })
      return { text: speech.text }
    },
  }
  /** OMP's usage report: Claude close to running out of its 5-hour limit, Codex fine, a second Claude turned off. */
  const usageCalls: boolean[] = []
  /** Accounts turned on/off from the phone; the work account starts off. */
  const switches: [number, boolean][] = []
  let workOn = false
  let oldCause = 'manually disabled by user'
  const HOUR = 3_600_000
  const usageLive = (now: number): RawLive => ({
    generatedAt: now,
    reports: [
      { provider: 'anthropic', fetchedAt: now, resetCredits: { availableCount: 2 }, metadata: { email: 'me@example.com', limitReached: false, credentialId: 18 }, limits: [
        { id: 'anthropic:5h', label: 'Claude 5 Hour', window: { label: '5 Hour', durationMs: 5 * HOUR, resetsAt: now + HOUR }, amount: { usedFraction: 0.82 }, status: 'ok' },
        { id: 'anthropic:7d', label: 'Claude 7 Day', window: { label: '7 Day', durationMs: 168 * HOUR, resetsAt: now + 50 * HOUR }, amount: { usedFraction: 0.31 }, status: 'ok' },
      ] },
      { provider: 'openai-codex', fetchedAt: now, metadata: { email: 'me@example.com', planType: 'plus', credentialId: 2 }, limits: [
        { id: 'openai-codex:secondary', label: '7 days', window: { label: '7 days', durationMs: 168 * HOUR, resetsAt: now + 100 * HOUR }, amount: { usedFraction: 0.2 }, status: 'ok' },
      ] },
      ...workOn ? [{ provider: 'anthropic', fetchedAt: now, metadata: { email: 'work@example.com', credentialId: 17 }, limits: [
        { id: 'anthropic:5h', label: 'Claude 5 Hour', window: { label: '5 Hour', durationMs: 5 * HOUR, resetsAt: null }, amount: { usedFraction: 0 }, status: 'ok' },
      ] }] : [],
    ],
    disabledCredentials: [
      ...workOn ? [] : [{ id: 17, provider: 'anthropic', email: 'work@example.com', cause: 'manually disabled by user' }],
      { id: 21, provider: 'anthropic', email: 'old@example.com', cause: oldCause },
    ],
  })
  const usageHistory = (now: number): RawHistory => ({ entries: [
    ...[30, 20, 10].map((ago, i) => ({ recordedAt: now - ago * HOUR, provider: 'anthropic', email: 'me@example.com', limitId: 'anthropic:7d', usedFraction: 0.1 * (i + 1), resetsAt: now + 50 * HOUR })),
    { recordedAt: now - 2 * HOUR, provider: 'anthropic', email: 'work@example.com', limitId: 'anthropic:7d', windowLabel: '7 Day', usedFraction: 0.64, resetsAt: now + 20 * HOUR },
  ] })
  const usage: UsageSource = {
    async report(fresh) {
      usageCalls.push(fresh)
      return buildUsage(usageLive(Date.now()), usageHistory(Date.now()))
    },
  }
  const handler = createHandler({
    registry,
    botToken: TOKEN,
    allowedUserId: USER,
    staticDir: MINIAPP,
    menuTarget: () => null,
    transcriber,
    uploadDir,
    usage,
    // The Mac's readings: hot enough to colour the CPU tile.
    mac: { read: async () => ({ cpuTemp: 96.4, gpuTemp: 63.9, cpuPct: 21.7, gpuPct: 33, watts: 6.74, memPct: 79.2, swapBytes: 9.5e9, battery: 80, plugged: true, charging: false, at: Date.now() }) },
    accounts: {
      setEnabled(id, enabled) {
        switches.push([id, enabled])
        // A login OMP finds dead when it is turned on: OMP switches it straight back off.
        if (id === 21) { oldCause = 'oauth refresh failed: invalid_grant'; return { ok: true } }
        if (id !== 17) return { ok: false, error: 'only the work account switches in this test' }
        workOn = enabled
        return { ok: true }
      },
    },
    async sendCommand(sessionId, command) {
      commands.push([sessionId, command])
      // OMP echoes an accepted prompt back as the user's message; a busy agent queues it until it reads it.
      if (command.kind === 'prompt') {
        const rec = registry.get(sessionId)
        if (rec?.running) registry.applyEvent(sessionId, { kind: 'queue', items: [...rec.queued, command.text] })
        else registry.applyEvent(sessionId, { kind: 'user_message', text: command.text })
      }
      // OMP renames the session and the extension reports the new name.
      if (command.kind === 'rename') registry.applyEvent(sessionId, { kind: 'state', model: 'anthropic/claude-opus', thinking: 'low', modes: 'none', title: command.title })
      // A side question: the extension reports it at once, then the answer as it streams in.
      if (command.kind === 'btw') {
        const q = { kind: 'btw' as const, id: `btw-${commands.length}`, question: command.text }
        registry.applyEvent(sessionId, { ...q, answer: '', done: false })
        setTimeout(() => registry.applyEvent(sessionId, { ...q, answer: 'It is **BOX-12**.', done: true }), 600)
      }
      // /new and /resume: the terminal leaves this session (offline here) and says hello as the other one.
      if (command.kind === 'new_session' || command.kind === 'resume_session') {
        const to = command.kind === 'new_session' ? `${sessionId}-new` : command.sessionId
        const cwd = registry.get(sessionId)?.info.cwd ?? '/work'
        registry.disconnect(sessionId)
        registry.connect({ sessionId: to, title: command.kind === 'new_session' ? 'New session' : savedTitles[to] ?? to, cwd, model: 'anthropic/claude-opus', thinking: 'low', build: codeFingerprint() })
        if (command.kind === 'resume_session') registry.applyEvent(to, { kind: 'history', reason: 'switch', items: [{ at: Date.now(), kind: 'assistant', text: `Back in ${savedTitles[to] ?? to}.` }] })
        return { ok: true, data: { sessionId: to } }
      }
      // The folder's saved sessions; "s1" is also open in another terminal (connected here).
      if (command.kind === 'list_sessions') {
        return { ok: true, data: { sessions: [
          { id: 'saved-1', title: savedTitles['saved-1'], updatedAt: Date.now() - 2 * 3600_000 },
          { id: 's1', title: 'Atlas Desk', updatedAt: Date.now() - 5 * 86_400_000 },
        ] } }
      }
      return { ok: true }
    },
  })
  const initData = sign({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: USER, first_name: 'E2E' }) }, TOKEN)
  const telegramStub = `window.Telegram = { WebApp: {
    initData: ${JSON.stringify(initData)}, initDataUnsafe: {}, ready() {}, expand() {}, disableVerticalSwipes() {},
    setHeaderColor() {}, setBackgroundColor() {}, setBottomBarColor() {}, onEvent() {},
    BackButton: { show() {}, hide() {}, onClick() {} }, HapticFeedback: { impactOccurred() {}, notificationOccurred() {} },
    // Telegram's confirm popup: records the question and answers with window.__confirmAnswer (default yes).
    showConfirm(message, done) { (window.__confirms = window.__confirms || []).push(message); done(window.__confirmAnswer ?? true) },
  } }
  // What Telegram for iOS injects at document end into every Mini App (Telegram-iOS WebAppWebView.swift).
  document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style')
    style.textContent = '*{-webkit-touch-callout:none;} :not(input):not(textarea):not([contenteditable="true"]){-webkit-user-select:none;}'
    document.head.appendChild(style)
  })`
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/telegram-stub.js') return new Response(telegramStub, { headers: { 'content-type': 'text/javascript' } })
      if (path === '/' || path === '/index.html') {
        const html = (await Bun.file(join(MINIAPP, 'index.html')).text()).replace('https://telegram.org/js/telegram-web-app.js', '/telegram-stub.js')
        return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      }
      return handler(req)
    },
  })

  /** A live session with `messages` replies (enough to scroll) and one finished tool call. */
  function addSession(id: string, title: string, messages = 30) {
    registry.connect({ sessionId: id, title, cwd: `/work/${title}`, model: 'anthropic/claude-opus', thinking: 'low', build: codeFingerprint() })
    registry.applyEvent(id, { kind: 'user_message', text: 'Look at the deploy and tell me what is wrong.' })
    registry.applyEvent(id, { kind: 'tool_start', toolCallId: 't1', toolName: 'bash', summary: 'kubectl get pods', detail: 'kubectl get pods -n box' })
    registry.applyEvent(id, { kind: 'tool_end', toolCallId: 't1', toolName: 'bash', isError: false, output: 'api-7f9 Running\nworker-2c1 CrashLoopBackOff' })
    for (let i = 1; i <= messages; i++) {
      registry.applyEvent(id, { kind: 'assistant_message', text: `Reply ${i}: the worker restarts because its config map is missing a key. Line two of reply ${i}.` })
    }
  }

  return {
    url: `http://127.0.0.1:${server.port}/`,
    registry,
    commands,
    transcribed,
    speech,
    uploadDir,
    usageCalls,
    switches,
    addSession,
    stop: () => {
      server.stop(true)
      rmSync(uploadDir, { recursive: true, force: true })
    },
  }
}

export type Fixture = ReturnType<typeof startFixture>
