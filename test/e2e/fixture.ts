import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandler } from '../../src/daemon/http/api'
import { SessionRegistry } from '../../src/daemon/registry'
import type { Transcriber } from '../../src/daemon/stt'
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
  const handler = createHandler({
    registry,
    botToken: TOKEN,
    allowedUserId: USER,
    staticDir: MINIAPP,
    menuTarget: () => null,
    transcriber,
    uploadDir,
    async sendCommand(sessionId, command) {
      commands.push([sessionId, command])
      // OMP echoes an accepted prompt back as the user's message.
      if (command.kind === 'prompt') registry.applyEvent(sessionId, { kind: 'user_message', text: command.text })
      // OMP renames the session and the extension reports the new name.
      if (command.kind === 'rename') registry.applyEvent(sessionId, { kind: 'state', model: 'anthropic/claude-opus', thinking: 'low', modes: 'none', title: command.title })
      return { ok: true }
    },
  })
  const initData = sign({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: USER, first_name: 'E2E' }) }, TOKEN)
  const telegramStub = `window.Telegram = { WebApp: {
    initData: ${JSON.stringify(initData)}, initDataUnsafe: {}, ready() {}, expand() {}, disableVerticalSwipes() {},
    setHeaderColor() {}, setBackgroundColor() {}, setBottomBarColor() {}, onEvent() {},
    BackButton: { show() {}, hide() {}, onClick() {} }, HapticFeedback: { impactOccurred() {}, notificationOccurred() {} },
  } }`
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
    addSession,
    stop: () => {
      server.stop(true)
      rmSync(uploadDir, { recursive: true, force: true })
    },
  }
}

export type Fixture = ReturnType<typeof startFixture>
