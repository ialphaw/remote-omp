# remote-omp Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Control opted-in live OMP TUI sessions from Telegram (chat topics + Mini App): prompts, steering, stop, model/thinking, compact, modes, plan review, answering the agent's `ask`, and notifications.

**Architecture:** An OMP extension inside each TUI process (dormant until `/remote on`) speaks newline-delimited JSON over a Unix socket to one local daemon. The daemon owns the Telegram bot (long-polling, one DM topic per session), a `127.0.0.1` HTTP server for the Mini App, and a watcher that points the bot's menu button at the user's cloudflared quick tunnel.

**Tech Stack:** TypeScript, Bun 1.4 (runtime, `bun test`, `Bun.listen`, `Bun.serve`, `HTMLRewriter`), Telegram Bot API 9.4 (private-chat topics), vanilla JS Mini App with `telegram-web-app.js`.

**Spec:** `docs/superpowers/specs/2026-11-17-remote-omp-design.md`

## Global Constraints

- OMP version: 18.22.0. Extension API usage limited to what the spec's "API spike results" lists plus the spike-verified event fields and subagent behaviour quoted in Task 4 Step 6 and Task 12.
- Extension acts only when `ctx.mode === "tui"` and `ctx.agent.kind === "main"` (override for tests: env `REMOTE_OMP_ALLOW_RPC=1` also accepts `ctx.mode === "rpc"`).
- Extension must never block or crash the session: all raw timers wrapped in try/catch; `tool_call` waits only while a `ctx.ui.select` dialog is open.
- Socket: `~/.omp/remote/daemon.sock`, mode `0600`; directory `~/.omp/remote` mode `0700`.
- Secrets: `~/.omp/remote/.env` mode `0600` with `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_ID`; optional `HTTP_PORT` (default `4122`), `TUNNEL_METRICS_PORT` (default `4123`).
- Telegram: act only on updates whose `from.id === TELEGRAM_ALLOWED_USER_ID` in a `private` chat. Status-message edits ≤ 1 per 3 s per session. Messages ≤ 4096 chars. All outbound text passes `redact()`.
- HTTP server binds `127.0.0.1` only; every `/api/*` request requires valid Telegram `initData` (HMAC, `auth_date` ≤ 24 h, allowed user id).
- Notification messages never embed tunnel URLs; [Open] sets the daemon's menu target and the user opens the Mini App via the menu button.
- Tool approvals are notify-only. Agent `ask` is intercepted (block + reason).
- Tunnel command the user runs: `cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:4123 --url http://127.0.0.1:4122`.

## File Structure

```
package.json, tsconfig.json, .gitignore, README.md
src/protocol/messages.ts      wire types, encode, LineDecoder
src/protocol/paths.ts         ~/.omp/remote paths
src/protocol/askForm.ts       ask HTML form -> field model; answer formatting
src/extension/omp-types.ts    minimal structural types for pi/ctx
src/extension/controller.ts   RemoteController: commands -> Host calls, events -> protocol, ask/plan requests
src/extension/bridge.ts       Unix-socket client with retry
src/extension/index.ts        OMP extension factory: /remote command, event wiring, Host adapter
src/daemon/registry.ts        SessionRegistry, SessionRecord, statusOf
src/daemon/topics.ts          TopicStore (session id <-> topic thread id), persisted
src/daemon/throttle.ts        EditThrottle
src/daemon/telegram/types.ts  minimal Bot API types
src/daemon/telegram/api.ts    BotApi with 429 retry
src/daemon/telegram/format.ts redact, escape, split, status/notification text
src/daemon/telegram/front.ts  TelegramFront: outgoing notifications + update routing
src/daemon/telegram/poller.ts getUpdates loop
src/daemon/socketServer.ts    Unix socket server, Conn (command/ack correlation)
src/daemon/hub.ts             Hub: wires connections, registry, front; settles remote answers
src/daemon/config.ts          .env + env loading
src/daemon/http/initData.ts   Telegram initData validation
src/daemon/http/api.ts        Mini App HTTP handler
src/daemon/tunnel.ts          cloudflared quick-tunnel watcher
src/daemon/main.ts            daemon entry point
src/miniapp/index.html, app.js, style.css
scripts/install-extension.sh, scripts/install-daemon.sh
test/... mirrors src/
```

---

### Task 1: Scaffold and wire protocol

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `src/protocol/messages.ts`, `src/protocol/paths.ts`
- Test: `test/protocol/messages.test.ts`

**Interfaces:**
- Produces: all wire types (`SessionInfo`, `Usage`, `TodoTask`, `TodoPhase`, `SessionEvent`, `PlanChoice`, `RequestPayload`, `Command`, `ExtToDaemon`, `DaemonToExt`, `Ack`), `PROTOCOL_VERSION`, `encode(msg)`, `LineDecoder<T>`, `extDecoder()`, `daemonDecoder()`, `remoteDir(home?)`, `socketPath(home?)`.

- [ ] **Step 1: Scaffold**

`package.json`:
```json
{
  "name": "remote-omp",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "bun test",
    "typecheck": "tsc --noEmit",
    "daemon": "bun run src/daemon/main.ts"
  },
  "devDependencies": {
    "@types/bun": "latest",
    "typescript": "^5.6.0"
  }
}
```

`tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "noUncheckedIndexedAccess": true,
    "types": ["bun"],
    "lib": ["ES2022", "DOM"]
  },
  "include": ["src", "test"],
  "exclude": ["src/miniapp"]
}
```

`.gitignore`:
```
node_modules/
.env
*.log
```

Run: `bun install`
Expected: installs `@types/bun`, `typescript`.

- [ ] **Step 2: Write the failing test** `test/protocol/messages.test.ts`

```ts
import { describe, expect, test } from 'bun:test'
import { daemonDecoder, encode, extDecoder } from '../../src/protocol/messages'

describe('wire protocol', () => {
  test('round-trips a hello through encode and the ext decoder', () => {
    const msg = { type: 'hello' as const, v: 1, session: { sessionId: 's1', title: 't', cwd: '/x', model: 'a/b', thinking: 'high' } }
    const { messages, errors } = extDecoder().push(encode(msg))
    expect(errors).toEqual([])
    expect(messages).toEqual([msg])
  })

  test('buffers partial lines until the newline arrives', () => {
    const d = extDecoder()
    const line = encode({ type: 'bye' })
    expect(d.push(line.slice(0, 5)).messages).toEqual([])
    expect(d.push(line.slice(5)).messages).toEqual([{ type: 'bye' }])
  })

  test('decodes several messages from one chunk', () => {
    const chunk = encode({ type: 'bye' }) + encode({ type: 'ack', commandId: 'c', ok: true })
    expect(extDecoder().push(chunk).messages).toHaveLength(2)
  })

  test('rejects unknown types and invalid JSON without throwing', () => {
    const { messages, errors } = extDecoder().push('{"type":"command","commandId":"x"}\nnot json\n')
    expect(messages).toEqual([])
    expect(errors).toEqual(['unknown message type: command', 'invalid JSON line'])
  })

  test('daemon decoder accepts only commands', () => {
    const cmd = { type: 'command' as const, commandId: 'c1', command: { kind: 'abort' as const } }
    expect(daemonDecoder().push(encode(cmd)).messages).toEqual([cmd])
    expect(daemonDecoder().push(encode({ type: 'bye' })).errors).toEqual(['unknown message type: bye'])
  })

  test('drops an oversized unterminated buffer', () => {
    const d = extDecoder()
    const { errors } = d.push('x'.repeat(4 * 1024 * 1024 + 1))
    expect(errors).toEqual(['line too long; buffer dropped'])
    expect(d.push(encode({ type: 'bye' })).messages).toEqual([{ type: 'bye' }])
  })
})
```

- [ ] **Step 3: Run test to verify it fails**

Run: `bun test test/protocol/messages.test.ts`
Expected: FAIL — cannot resolve `../../src/protocol/messages`.

- [ ] **Step 4: Implement** `src/protocol/messages.ts`

```ts
export const PROTOCOL_VERSION = 1

export interface SessionInfo {
  sessionId: string
  title: string
  cwd: string
  model: string
  thinking: string
}

export interface Usage {
  costUsd: number
  contextPercent: number | null
}

export interface TodoTask {
  content: string
  status: string
}

export interface TodoPhase {
  name: string
  tasks: TodoTask[]
}

export type SessionEvent =
  | { kind: 'run_start'; at: number }
  | { kind: 'user_message'; text: string }
  | { kind: 'assistant_message'; text: string }
  | { kind: 'tool_start'; toolCallId: string; toolName: string; summary: string }
  | { kind: 'tool_end'; toolCallId: string; toolName: string; isError: boolean }
  | { kind: 'todos'; phases: TodoPhase[] }
  | { kind: 'usage'; usage: Usage }
  | { kind: 'state'; model: string; thinking: string; modes: string }
  | { kind: 'error'; message: string }
  | { kind: 'approval_waiting'; toolCallId: string; toolName: string }
  | { kind: 'approval_resolved'; toolCallId: string; approved: boolean }
  | { kind: 'compaction'; phase: 'start' | 'end' }
  | { kind: 'turn_done'; summary: string; fullText: string; costUsd: number; durationMs: number }

export interface PlanChoice {
  id: string
  label: string
}

export type RequestPayload =
  | { kind: 'ask'; html: string }
  | { kind: 'plan'; reviewId: string; title: string; planContent: string; choices: PlanChoice[] }

export type Command =
  | { kind: 'prompt'; text: string }
  | { kind: 'abort' }
  | { kind: 'set_model'; spec: string }
  | { kind: 'set_thinking'; level: string }
  | { kind: 'compact'; focus?: string }
  | { kind: 'mode'; request: Record<string, unknown> }
  | { kind: 'answer_ask'; requestId: string; answer: string }
  | { kind: 'resolve_plan'; requestId: string; choice: string; feedback?: string }
  | { kind: 'list_models' }
  | { kind: 'remote_off' }

export const COMMAND_KINDS: ReadonlySet<string> = new Set([
  'prompt', 'abort', 'set_model', 'set_thinking', 'compact', 'mode', 'answer_ask', 'resolve_plan', 'list_models', 'remote_off',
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
```

`src/protocol/paths.ts`:
```ts
import { homedir } from 'node:os'
import { join } from 'node:path'

export const remoteDir = (home: string = homedir()) => join(home, '.omp', 'remote')
export const socketPath = (home: string = homedir()) => join(remoteDir(home), 'daemon.sock')
```

- [ ] **Step 5: Run tests and typecheck**

Run: `bun test test/protocol/messages.test.ts && bunx tsc --noEmit`
Expected: 6 pass, no type errors.

- [ ] **Step 6: Commit**

```bash
git add package.json bun.lock tsconfig.json .gitignore src/protocol test/protocol
git commit -m "feat: wire protocol types and line decoder"
```

---

### Task 2: Ask form parsing

**Files:**
- Create: `src/protocol/askForm.ts`
- Test: `test/protocol/askForm.test.ts`

**Interfaces:**
- Produces: `AskFieldKind`, `AskOption {value,label,checked}`, `AskField {name,kind,label,options,value,required}`, `AskForm {intro,fields}`, `AskValues`, `parseAskForm(html): Promise<AskForm>`, `singleChoice(form): AskField | null`, `formatAskAnswer(values): string`, `formatFreeTextAnswer(text): string`, `describeForm(form): string`.

- [ ] **Step 1: Write the failing test** `test/protocol/askForm.test.ts`

```ts
import { describe, expect, test } from 'bun:test'
import { describeForm, formatAskAnswer, formatFreeTextAnswer, parseAskForm, singleChoice } from '../../src/protocol/askForm'

const RADIO = `<form>
  <p>Sessions live in memory.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file</label>
    <label><input type="radio" name="store" value="redis"> Redis</label>
  </fieldset>
</form>`

const MIXED = `<form>
  <fieldset><legend>Pick</legend>
    <label><input type="checkbox" name="parts" value="a"> Part A</label>
    <label><input type="checkbox" name="parts" value="b" checked> Part B</label>
  </fieldset>
  <label>Lifetime (days) <input type="number" name="ttl" value="30" required></label>
  <label>Notes <textarea name="notes"></textarea></label>
  <label>Env <select name="env"><option value="dev">Development</option><option selected>prod</option></select></label>
</form>`

describe('parseAskForm', () => {
  test('parses a radio group with legend, labels, checked state and intro', async () => {
    const form = await parseAskForm(RADIO)
    expect(form.intro).toEqual(['Sessions live in memory.'])
    expect(form.fields).toEqual([
      {
        name: 'store', kind: 'radio', label: 'Session store', value: '', required: false,
        options: [
          { value: 'sqlite', label: 'SQLite: one file', checked: true },
          { value: 'redis', label: 'Redis', checked: false },
        ],
      },
    ])
  })

  test('parses checkbox, number, textarea and select fields', async () => {
    const form = await parseAskForm(MIXED)
    expect(form.fields.map(f => [f.name, f.kind, f.label])).toEqual([
      ['parts', 'checkbox', 'Pick'],
      ['ttl', 'number', 'Lifetime (days)'],
      ['notes', 'textarea', 'Notes'],
      ['env', 'select', 'Env'],
    ])
    expect(form.fields[1]).toMatchObject({ value: '30', required: true })
    expect(form.fields[3]!.options).toEqual([
      { value: 'dev', label: 'Development', checked: false },
      { value: 'prod', label: 'prod', checked: true },
    ])
  })
})

describe('helpers', () => {
  test('singleChoice returns the only radio/select field', async () => {
    expect(singleChoice(await parseAskForm(RADIO))?.name).toBe('store')
    expect(singleChoice(await parseAskForm(MIXED))).toBeNull()
  })

  test('answer formats match the ask tool result style', () => {
    expect(formatAskAnswer({ store: 'redis' })).toBe('User answers: {"store":"redis"}')
    expect(formatFreeTextAnswer('use redis')).toBe('User answers (free text): use redis')
  })

  test('describeForm lists intro and fields with options', async () => {
    expect(describeForm(await parseAskForm(RADIO))).toBe('Sessions live in memory.\n• Session store: SQLite: one file / Redis')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/protocol/askForm.test.ts`
Expected: FAIL — cannot resolve `../../src/protocol/askForm`.

- [ ] **Step 3: Implement** `src/protocol/askForm.ts`

The label of a field is the label text seen *before* the control (so a `<select>` label excludes its option texts); for radio/checkbox options the label is the full label text.

```ts
export type AskFieldKind = 'radio' | 'checkbox' | 'select' | 'text' | 'textarea' | 'number'

export interface AskOption {
  value: string
  label: string
  checked: boolean
}

export interface AskField {
  name: string
  kind: AskFieldKind
  label: string
  options: AskOption[]
  value: string
  required: boolean
}

export interface AskForm {
  intro: string[]
  fields: AskField[]
}

export type AskValues = Record<string, string | string[]>

const clean = (s: string) => s.replace(/\s+/g, ' ').trim()

interface LabelState {
  text: string
  /** Text length when a non-option control appeared; label = text before it. */
  cutAt: number | null
  option: AskOption | null
  field: AskField | null
}

export async function parseAskForm(html: string): Promise<AskForm> {
  const form: AskForm = { intro: [], fields: [] }
  const byName = new Map<string, AskField>()
  let inFieldset = false
  let legend: string | null = null
  let label: LabelState | null = null
  let para: { text: string } | null = null
  let select: AskField | null = null
  let option: AskOption | null = null

  const field = (name: string, kind: AskFieldKind): AskField => {
    let f = byName.get(name)
    if (!f) {
      const fromLegend = inFieldset && legend ? clean(legend) : ''
      f = { name, kind, label: fromLegend || name, options: [], value: '', required: false }
      byName.set(name, f)
      form.fields.push(f)
    }
    return f
  }

  const claimLabel = (f: AskField) => {
    if (!label) return
    label.field = f
    label.cutAt = label.text.length
  }

  const rewriter = new HTMLRewriter()
    .on('fieldset', {
      element(el) {
        inFieldset = true
        legend = null
        el.onEndTag(() => {
          inFieldset = false
          legend = null
        })
      },
    })
    .on('legend', {
      element() {
        legend = ''
      },
      text(t) {
        legend = (legend ?? '') + t.text
      },
    })
    .on('p', {
      element(el) {
        if (inFieldset) return
        para = { text: '' }
        el.onEndTag(() => {
          const s = para ? clean(para.text) : ''
          if (s) form.intro.push(s)
          para = null
        })
      },
      text(t) {
        if (para) para.text += t.text
      },
    })
    .on('label', {
      element(el) {
        label = { text: '', cutAt: null, option: null, field: null }
        el.onEndTag(() => {
          const l = label
          label = null
          if (!l) return
          if (l.option) l.option.label = clean(l.text) || l.option.value
          else if (l.field) {
            const before = clean(l.text.slice(0, l.cutAt ?? l.text.length))
            if (before && !(l.field.kind === 'radio' || l.field.kind === 'checkbox')) l.field.label = before
          }
        })
      },
      text(t) {
        if (label) label.text += t.text
      },
    })
    .on('input', {
      element(el) {
        const name = el.getAttribute('name')
        if (!name) return
        const type = (el.getAttribute('type') ?? 'text').toLowerCase()
        const required = el.hasAttribute('required')
        if (type === 'radio' || type === 'checkbox') {
          const f = field(name, type)
          f.required ||= required
          const value = el.getAttribute('value') ?? 'on'
          const opt: AskOption = { value, label: value, checked: el.hasAttribute('checked') }
          f.options.push(opt)
          if (label) label.option = opt
          return
        }
        const f = field(name, type === 'number' ? 'number' : 'text')
        f.required ||= required
        f.value = el.getAttribute('value') ?? ''
        claimLabel(f)
      },
    })
    .on('textarea', {
      element(el) {
        const name = el.getAttribute('name')
        if (!name) return
        const f = field(name, 'textarea')
        f.required ||= el.hasAttribute('required')
        claimLabel(f)
      },
    })
    .on('select', {
      element(el) {
        const name = el.getAttribute('name')
        if (!name) return
        const f = field(name, 'select')
        f.required ||= el.hasAttribute('required')
        claimLabel(f)
        select = f
        el.onEndTag(() => {
          select = null
        })
      },
    })
    .on('option', {
      element(el) {
        if (!select) return
        const o: AskOption = { value: el.getAttribute('value') ?? '', label: '', checked: el.hasAttribute('selected') }
        select.options.push(o)
        option = o
        el.onEndTag(() => {
          if (option) {
            option.label = clean(option.label) || option.value
            if (!option.value) option.value = option.label
          }
          option = null
        })
      },
      text(t) {
        if (option) option.label += t.text
      },
    })

  await rewriter.transform(new Response(html)).text()
  return form
}

export function singleChoice(form: AskForm): AskField | null {
  if (form.fields.length !== 1) return null
  const f = form.fields[0]!
  const choice = f.kind === 'radio' || f.kind === 'select'
  return choice && f.options.length > 0 && f.options.length <= 8 ? f : null
}

export function formatAskAnswer(values: AskValues): string {
  return `User answers: ${JSON.stringify(values)}`
}

export function formatFreeTextAnswer(text: string): string {
  return `User answers (free text): ${text}`
}

export function describeForm(form: AskForm): string {
  const lines = [...form.intro]
  for (const f of form.fields) {
    const opts = f.options.length ? `: ${f.options.map(o => o.label).join(' / ')}` : ''
    lines.push(`• ${f.label}${opts}`)
  }
  return lines.join('\n')
}
```

- [ ] **Step 4: Run tests**

Run: `bun test test/protocol/askForm.test.ts`
Expected: all pass. If the `env` select label or option-label assertions fail because Bun's `HTMLRewriter` delivers text chunks differently than assumed, fix the implementation (not the expectations): labels must equal `Env`, `Development`, `prod`.

- [ ] **Step 5: Commit**

```bash
git add src/protocol/askForm.ts test/protocol/askForm.test.ts
git commit -m "feat: parse agent ask forms for remote rendering"
```

---

### Task 3: Extension controller (commands, events, ask and plan requests)

**Files:**
- Create: `src/extension/controller.ts`
- Test: `test/extension/controller.test.ts`

**Interfaces:**
- Consumes: protocol types from Task 1.
- Produces:
  - `interface Host { sessionInfo(): SessionInfo; modes(): string; isIdle(): boolean; sendUserMessage(text: string): void; abort(): void; setModel(spec: string): Promise<string>; setThinking(level: string): void; compact(focus?: string): void; setMode(request: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>; resolvePlan(reviewId: string, choice: string, feedback?: string): boolean; listModels(): string[]; contextPercent(): number | null; remoteOff(): void }`
  - `interface AgentMessageLike { role?: string; content?: unknown; stopReason?: string; errorMessage?: string; usage?: { cost?: { total?: number } } }`
  - `assistantText(m): string`, `summarizeToolArgs(input: unknown): string`
  - `class RemoteController(host, send, now?)` with: `hello()`, `resendPending()`, `handleCommand(commandId, command): Promise<void>`, `emitState()`, `onRunStart()`, `onUserInput(text)`, `onTurnEnd(message)`, `onAgentEnd(messages)`, `onToolStart(toolCallId, toolName, input)`, `onToolEnd(toolCallId, toolName, isError)`, `onTodos(details)`, `onApprovalRequested({toolCallId, toolName})`, `onApprovalResolved({toolCallId, approved})`, `onCompaction(phase)`, `onError(message)`, `interceptAsk(html, waitDialog)`, `onPlanReviewRequested(e)`, `onPlanReviewResolved(e)`.

- [ ] **Step 1: Write the failing test** `test/extension/controller.test.ts`

```ts
import { beforeEach, describe, expect, test } from 'bun:test'
import { RemoteController, type Host } from '../../src/extension/controller'
import type { ExtToDaemon } from '../../src/protocol/messages'

function fakeHost(overrides: Partial<Host> = {}) {
  const calls: unknown[][] = []
  const host: Host = {
    sessionInfo: () => ({ sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'anthropic/opus', thinking: 'high' }),
    modes: () => 'none',
    isIdle: () => true,
    sendUserMessage: t => { calls.push(['sendUserMessage', t]) },
    abort: () => { calls.push(['abort']) },
    setModel: async s => { calls.push(['setModel', s]); return 'anthropic/haiku' },
    setThinking: l => { calls.push(['setThinking', l]) },
    compact: f => { calls.push(['compact', f]) },
    setMode: async r => { calls.push(['setMode', r]); return { ok: true, message: 'plan on' } },
    resolvePlan: (id, c, f) => { calls.push(['resolvePlan', id, c, f]); return true },
    listModels: () => ['a/x', 'b/y'],
    contextPercent: () => 42,
    remoteOff: () => { calls.push(['remoteOff']) },
    ...overrides,
  }
  return { host, calls }
}

let sent: ExtToDaemon[]
const send = (m: ExtToDaemon) => { sent.push(m) }
const acks = () => sent.filter(m => m.type === 'ack')
const events = () => sent.flatMap(m => (m.type === 'event' ? [m.event] : []))

beforeEach(() => { sent = [] })

describe('commands', () => {
  test('prompt sends a user message, reports steering state, and acks', async () => {
    const { host, calls } = fakeHost({ isIdle: () => false })
    const c = new RemoteController(host, send)
    await c.handleCommand('c1', { kind: 'prompt', text: 'fix it' })
    expect(calls).toEqual([['sendUserMessage', 'fix it']])
    expect(events()).toEqual([{ kind: 'user_message', text: 'fix it' }])
    expect(acks()).toEqual([{ type: 'ack', commandId: 'c1', ok: true, data: { steered: true } }])
  })

  test('set_model reports the resolved id and emits state', async () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    await c.handleCommand('c2', { kind: 'set_model', spec: 'haiku' })
    expect(acks()[0]).toEqual({ type: 'ack', commandId: 'c2', ok: true, data: { model: 'anthropic/haiku' } })
    expect(events()).toContainEqual({ kind: 'state', model: 'anthropic/opus', thinking: 'high', modes: 'none' })
  })

  test('host errors become failed acks', async () => {
    const { host } = fakeHost({ setModel: async () => { throw new Error('no model matches "zzz"') } })
    await new RemoteController(host, send).handleCommand('c3', { kind: 'set_model', spec: 'zzz' })
    expect(acks()).toEqual([{ type: 'ack', commandId: 'c3', ok: false, error: 'no model matches "zzz"' }])
  })

  test('refused mode change becomes a failed ack', async () => {
    const { host } = fakeHost({ setMode: async () => ({ ok: false, message: 'busy' }) })
    await new RemoteController(host, send).handleCommand('c4', { kind: 'mode', request: { mode: 'plan', action: 'enter' } })
    expect(acks()[0]).toMatchObject({ ok: false, error: 'busy' })
  })

  test('abort, thinking, compact, list_models, remote_off map to host calls', async () => {
    const { host, calls } = fakeHost()
    const c = new RemoteController(host, send)
    await c.handleCommand('a', { kind: 'abort' })
    await c.handleCommand('b', { kind: 'set_thinking', level: 'low' })
    await c.handleCommand('c', { kind: 'compact', focus: 'tests' })
    await c.handleCommand('d', { kind: 'list_models' })
    await c.handleCommand('e', { kind: 'remote_off' })
    expect(calls).toEqual([['abort'], ['setThinking', 'low'], ['compact', 'tests'], ['remoteOff']])
    expect(acks().find(a => a.type === 'ack' && a.commandId === 'd')).toMatchObject({ ok: true, data: { models: ['a/x', 'b/y'] } })
  })
})

describe('turn events', () => {
  test('agent_end produces turn_done with last assistant text, cost and duration', () => {
    let now = 1000
    const { host } = fakeHost()
    const c = new RemoteController(host, send, () => now)
    c.onRunStart()
    c.onTurnEnd({ role: 'assistant', content: [{ type: 'text', text: 'step one' }], usage: { cost: { total: 0.25 } } })
    c.onTurnEnd({ role: 'assistant', content: [{ type: 'text', text: 'All done.' }, { type: 'toolCall' }], usage: { cost: { total: 0.5 } } })
    now = 5000
    c.onAgentEnd([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] },
    ])
    const done = events().find(e => e.kind === 'turn_done')
    expect(done).toEqual({ kind: 'turn_done', summary: 'All done.', fullText: 'All done.', costUsd: 0.75, durationMs: 4000 })
    expect(events()).toContainEqual({ kind: 'usage', usage: { costUsd: 0.75, contextPercent: 42 } })
  })

  test('summary is truncated to 800 chars', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onRunStart()
    c.onAgentEnd([{ role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1000) }] }])
    const done = events().find(e => e.kind === 'turn_done')
    expect(done?.kind === 'turn_done' && done.summary.length).toBe(800)
  })

  test('an errored final assistant message emits an error event', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onRunStart()
    c.onAgentEnd([{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' }])
    expect(events()).toContainEqual({ kind: 'error', message: '529 overloaded' })
  })

  test('todo tool details become a todos event; other shapes are ignored', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onTodos({ phases: [{ name: 'P', tasks: [{ content: 'a', status: 'completed' }] }] })
    c.onTodos({ nope: true })
    expect(events()).toEqual([{ kind: 'todos', phases: [{ name: 'P', tasks: [{ content: 'a', status: 'completed' }] }] }])
  })

  test('tool start carries a short argument summary', () => {
    const { host } = fakeHost()
    new RemoteController(host, send).onToolStart('t1', 'bash', { command: 'bun test' })
    expect(events()).toEqual([{ kind: 'tool_start', toolCallId: 't1', toolName: 'bash', summary: 'bun test' }])
  })
})

describe('ask interception', () => {
  test('a remote answer closes the Mac dialog and blocks with the answer', async () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    let aborted = false
    const result = c.interceptAsk('<form></form>', signal => new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = true; resolve(undefined) })
    }))
    const req = sent.find(m => m.type === 'request')
    expect(req).toMatchObject({ type: 'request', payload: { kind: 'ask', html: '<form></form>' } })
    const requestId = req?.type === 'request' ? req.requestId : ''
    await c.handleCommand('c9', { kind: 'answer_ask', requestId, answer: 'User answers: {"a":"1"}' })
    expect(await result).toEqual({ block: true, reason: 'The user answered remotely (via Telegram):\nUser answers: {"a":"1"}' })
    expect(aborted).toBe(true)
  })

  test('"Answer here instead" lets the native ask run and settles as mac', async () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    const result = await c.interceptAsk('<form></form>', async () => 'Answer here instead')
    expect(result).toBeUndefined()
    const req = sent.find(m => m.type === 'request')
    const requestId = req?.type === 'request' ? req.requestId : ''
    expect(sent).toContainEqual({ type: 'request_settled', requestId, by: 'mac' })
    await c.handleCommand('late', { kind: 'answer_ask', requestId, answer: 'x' })
    expect(acks().at(-1)).toMatchObject({ ok: false, error: 'question is no longer pending' })
  })

  test('resendPending re-sends open requests after a reconnect', async () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    void c.interceptAsk('<form>q</form>', () => new Promise(() => {}))
    sent = []
    c.resendPending()
    expect(sent).toMatchObject([{ type: 'request', payload: { kind: 'ask', html: '<form>q</form>' } }])
  })
})

describe('plan review', () => {
  test('forwards the review without the save choice and resolves by choice id', async () => {
    const { host, calls } = fakeHost()
    const c = new RemoteController(host, send)
    c.onPlanReviewRequested({
      reviewId: 'r1', title: 'Plan', planContent: '# do it',
      choices: [{ id: 'execute', label: 'Execute' }, { id: 'save', label: 'Save' }, { id: 'refine', label: 'Refine' }],
    })
    const req = sent.find(m => m.type === 'request')
    expect(req).toMatchObject({ payload: { kind: 'plan', reviewId: 'r1', choices: [{ id: 'execute', label: 'Execute' }, { id: 'refine', label: 'Refine' }] } })
    const requestId = req?.type === 'request' ? req.requestId : ''
    await c.handleCommand('p1', { kind: 'resolve_plan', requestId, choice: 'refine', feedback: 'smaller steps' })
    expect(calls).toContainEqual(['resolvePlan', 'r1', 'refine', 'smaller steps'])
    expect(acks().at(-1)).toMatchObject({ ok: true })
  })

  test('a review resolved on the Mac settles as mac', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onPlanReviewRequested({ reviewId: 'r2', choices: [] })
    const req = sent.find(m => m.type === 'request')
    const requestId = req?.type === 'request' ? req.requestId : ''
    c.onPlanReviewResolved({ reviewId: 'r2', by: 'local' })
    expect(sent).toContainEqual({ type: 'request_settled', requestId, by: 'mac' })
  })
})

describe('approvals', () => {
  test('approval events are forwarded', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onApprovalRequested({ toolCallId: 't', toolName: 'bash' })
    c.onApprovalResolved({ toolCallId: 't', approved: true })
    expect(events()).toEqual([
      { kind: 'approval_waiting', toolCallId: 't', toolName: 'bash' },
      { kind: 'approval_resolved', toolCallId: 't', approved: true },
    ])
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/extension/controller.test.ts`
Expected: FAIL — cannot resolve `../../src/extension/controller`.

- [ ] **Step 3: Implement** `src/extension/controller.ts`

```ts
import { randomUUID } from 'node:crypto'
import {
  PROTOCOL_VERSION,
  type Ack,
  type Command,
  type ExtToDaemon,
  type RequestPayload,
  type SessionEvent,
  type SessionInfo,
  type TodoPhase,
} from '../protocol/messages'

export interface Host {
  sessionInfo(): SessionInfo
  modes(): string
  isIdle(): boolean
  sendUserMessage(text: string): void
  abort(): void
  setModel(spec: string): Promise<string>
  setThinking(level: string): void
  compact(focus?: string): void
  setMode(request: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>
  resolvePlan(reviewId: string, choice: string, feedback?: string): boolean
  listModels(): string[]
  contextPercent(): number | null
  remoteOff(): void
}

export interface AgentMessageLike {
  role?: string
  content?: unknown
  stopReason?: string
  errorMessage?: string
  usage?: { cost?: { total?: number } }
}

export function assistantText(m: AgentMessageLike | undefined): string {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  if (!Array.isArray(m.content)) return ''
  return m.content
    .filter((b): b is { type: 'text'; text: string } => !!b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n')
}

export function summarizeToolArgs(input: unknown): string {
  const o = (input ?? {}) as Record<string, unknown>
  const pick = [o.command, o.path, o.file_path, o.pattern, o.query, o.url, o.i].find(v => typeof v === 'string')
  const s = typeof pick === 'string' ? pick.replace(/\s+/g, ' ').trim() : ''
  return s.length > 120 ? `${s.slice(0, 117)}...` : s
}

const SUMMARY_MAX = 800
const PLAN_MAX = 20_000

interface PendingAsk {
  payload: RequestPayload
  resolve: (answer: string) => void
}

interface PendingPlan {
  reviewId: string
  payload: RequestPayload
}

export class RemoteController {
  private runStartedAt: number | null = null
  private runCost = 0
  private sessionCost = 0
  private readonly asks = new Map<string, PendingAsk>()
  private readonly plans = new Map<string, PendingPlan>()

  constructor(
    private readonly host: Host,
    private readonly send: (m: ExtToDaemon) => void,
    private readonly now: () => number = Date.now,
  ) {}

  hello(): void {
    this.send({ type: 'hello', v: PROTOCOL_VERSION, session: this.host.sessionInfo() })
    this.emitState()
  }

  resendPending(): void {
    for (const [requestId, p] of this.asks) this.send({ type: 'request', requestId, payload: p.payload })
    for (const [requestId, p] of this.plans) this.send({ type: 'request', requestId, payload: p.payload })
  }

  async handleCommand(commandId: string, command: Command): Promise<void> {
    let ack: Ack
    try {
      ack = await this.run(command)
    } catch (err) {
      ack = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    this.send({ type: 'ack', commandId, ...ack })
  }

  private async run(c: Command): Promise<Ack> {
    switch (c.kind) {
      case 'prompt': {
        const steered = !this.host.isIdle()
        this.host.sendUserMessage(c.text)
        this.event({ kind: 'user_message', text: c.text })
        return { ok: true, data: { steered } }
      }
      case 'abort':
        this.host.abort()
        return { ok: true }
      case 'set_model': {
        const model = await this.host.setModel(c.spec)
        this.emitState()
        return { ok: true, data: { model } }
      }
      case 'set_thinking':
        this.host.setThinking(c.level)
        this.emitState()
        return { ok: true }
      case 'compact':
        this.host.compact(c.focus)
        return { ok: true }
      case 'mode': {
        const r = await this.host.setMode(c.request)
        this.emitState()
        return r.ok ? { ok: true, data: { message: r.message } } : { ok: false, error: r.message ?? 'mode change refused' }
      }
      case 'answer_ask': {
        const p = this.asks.get(c.requestId)
        if (!p) return { ok: false, error: 'question is no longer pending' }
        this.asks.delete(c.requestId)
        p.resolve(c.answer)
        return { ok: true }
      }
      case 'resolve_plan': {
        const p = this.plans.get(c.requestId)
        if (!p) return { ok: false, error: 'plan review is no longer pending' }
        if (!this.host.resolvePlan(p.reviewId, c.choice, c.feedback)) return { ok: false, error: `choice "${c.choice}" is not available` }
        this.plans.delete(c.requestId)
        return { ok: true }
      }
      case 'list_models':
        return { ok: true, data: { models: this.host.listModels() } }
      case 'remote_off':
        this.host.remoteOff()
        return { ok: true }
    }
  }

  emitState(): void {
    const s = this.host.sessionInfo()
    this.event({ kind: 'state', model: s.model, thinking: s.thinking, modes: this.host.modes() })
  }

  onRunStart(): void {
    this.runStartedAt = this.now()
    this.runCost = 0
    this.event({ kind: 'run_start', at: this.runStartedAt })
  }

  onUserInput(text: string): void {
    if (text.trim()) this.event({ kind: 'user_message', text })
  }

  onTurnEnd(message: AgentMessageLike | undefined): void {
    if (message?.role !== 'assistant') return
    const cost = message.usage?.cost?.total ?? 0
    this.runCost += cost
    this.sessionCost += cost
    const text = assistantText(message).trim()
    if (text) this.event({ kind: 'assistant_message', text })
    this.event({ kind: 'usage', usage: { costUsd: this.sessionCost, contextPercent: this.host.contextPercent() } })
  }

  onAgentEnd(messages: AgentMessageLike[] | undefined): void {
    const list = messages ?? []
    const lastAssistant = [...list].reverse().find(m => m.role === 'assistant')
    if (lastAssistant?.stopReason === 'error') this.onError(lastAssistant.errorMessage ?? 'model request failed')
    const withText = [...list].reverse().find(m => m.role === 'assistant' && assistantText(m).trim())
    const fullText = withText ? assistantText(withText).trim() : ''
    const durationMs = this.runStartedAt === null ? 0 : this.now() - this.runStartedAt
    this.runStartedAt = null
    const summary = fullText.length > SUMMARY_MAX ? `${fullText.slice(0, SUMMARY_MAX - 3)}...` : fullText
    this.event({ kind: 'turn_done', summary, fullText, costUsd: this.runCost, durationMs })
  }

  onToolStart(toolCallId: string, toolName: string, input: unknown): void {
    this.event({ kind: 'tool_start', toolCallId, toolName, summary: summarizeToolArgs(input) })
  }

  onToolEnd(toolCallId: string, toolName: string, isError: boolean): void {
    this.event({ kind: 'tool_end', toolCallId, toolName, isError })
  }

  onTodos(details: unknown): void {
    const phases = (details as { phases?: unknown } | undefined)?.phases
    if (Array.isArray(phases)) this.event({ kind: 'todos', phases: phases as TodoPhase[] })
  }

  onApprovalRequested(e: { toolCallId: string; toolName: string }): void {
    this.event({ kind: 'approval_waiting', toolCallId: e.toolCallId, toolName: e.toolName })
  }

  onApprovalResolved(e: { toolCallId: string; approved: boolean }): void {
    this.event({ kind: 'approval_resolved', toolCallId: e.toolCallId, approved: e.approved })
  }

  onCompaction(phase: 'start' | 'end'): void {
    this.event({ kind: 'compaction', phase })
  }

  onError(message: string): void {
    this.event({ kind: 'error', message })
  }

  /**
   * Holds the agent's ask call until the phone or the Mac answers. `waitDialog` must open a TUI dialog that
   * closes when `signal` aborts; extension UI waits pause the 30 s tool_call budget.
   */
  async interceptAsk(
    html: string,
    waitDialog: (signal: AbortSignal) => Promise<string | undefined>,
  ): Promise<{ block: true; reason: string } | undefined> {
    const requestId = randomUUID()
    const payload: RequestPayload = { kind: 'ask', html }
    const ac = new AbortController()
    const remote = new Promise<{ from: 'remote'; answer: string }>(resolve => {
      this.asks.set(requestId, { payload, resolve: answer => resolve({ from: 'remote', answer }) })
    })
    this.send({ type: 'request', requestId, payload })
    const local = waitDialog(ac.signal).then(() => ({ from: 'mac' as const }))
    const first = await Promise.race([remote, local])
    if (first.from === 'remote') {
      ac.abort()
      return { block: true, reason: `The user answered remotely (via Telegram):\n${first.answer}` }
    }
    this.asks.delete(requestId)
    this.send({ type: 'request_settled', requestId, by: 'mac' })
    return undefined
  }

  onPlanReviewRequested(e: { reviewId: string; title?: string; planContent?: string; choices?: { id: string; label: string }[] }): void {
    const requestId = randomUUID()
    const payload: RequestPayload = {
      kind: 'plan',
      reviewId: e.reviewId,
      title: e.title ?? 'Plan review',
      planContent: (e.planContent ?? '').slice(0, PLAN_MAX),
      choices: (e.choices ?? []).filter(c => c.id !== 'save').map(c => ({ id: c.id, label: c.label })),
    }
    this.plans.set(requestId, { reviewId: e.reviewId, payload })
    this.send({ type: 'request', requestId, payload })
  }

  onPlanReviewResolved(e: { reviewId: string; by?: string }): void {
    for (const [requestId, p] of this.plans) {
      if (p.reviewId !== e.reviewId) continue
      this.plans.delete(requestId)
      if (e.by !== 'extension') this.send({ type: 'request_settled', requestId, by: 'mac' })
    }
  }

  private event(event: SessionEvent): void {
    this.send({ type: 'event', event })
  }
}
```

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test test/extension/controller.test.ts && bunx tsc --noEmit`
Expected: all pass, no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/extension/controller.ts test/extension/controller.test.ts
git commit -m "feat: extension controller for remote commands, events, ask and plan requests"
```

---

### Task 4: Extension socket bridge, OMP wiring, and install script

**Files:**
- Create: `src/extension/bridge.ts`, `src/extension/omp-types.ts`, `src/extension/index.ts`, `scripts/install-extension.sh`
- Test: `test/extension/bridge.test.ts`

**Interfaces:**
- Consumes: `RemoteController`, `Host` (Task 3); `encode`, `daemonDecoder`, `ExtToDaemon`, `Command` (Task 1); `socketPath()` (Task 1).
- Produces: `type BridgeState = 'connected' | 'retrying' | 'failed' | 'closed'`; `class Bridge(opts: BridgeOptions)` with `start()`, `stop()`, `send(msg): boolean`, `readonly connected: boolean`; `BridgeOptions { path; onCommand(commandId, command); onConnected(); onState(state); retryEveryMs?: number; giveUpAfterMs?: number }`; default-export OMP extension factory.

- [ ] **Step 1: Write the failing test** `test/extension/bridge.test.ts`

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bridge, type BridgeState } from '../../src/extension/bridge'
import { encode, extDecoder, type ExtToDaemon } from '../../src/protocol/messages'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const sockPath = () => { const d = mkdtempSync(join(tmpdir(), 'romp-')); dirs.push(d); return join(d, 's.sock') }
const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!cond()) { if (Date.now() > end) throw new Error('timeout'); await Bun.sleep(10) }
}

function server(path: string) {
  const received: ExtToDaemon[] = []
  const sockets: { write(s: string): void; end(): void }[] = []
  const decoder = extDecoder()
  const srv = Bun.listen({
    unix: path,
    socket: {
      open(s) { sockets.push(s) },
      data(_s, buf) { received.push(...decoder.push(buf.toString()).messages) },
    },
  })
  return { srv, received, sockets }
}

describe('Bridge', () => {
  test('connects, sends, and receives commands', async () => {
    const path = sockPath()
    const s = server(path)
    const commands: unknown[] = []
    let connectedCalls = 0
    const b = new Bridge({ path, onCommand: (id, c) => commands.push([id, c]), onConnected: () => connectedCalls++, onState: () => {} })
    b.start()
    await until(() => b.connected)
    expect(connectedCalls).toBe(1)
    b.send({ type: 'bye' })
    await until(() => s.received.length === 1)
    s.sockets[0]!.write(encode({ type: 'command', commandId: 'c1', command: { kind: 'abort' } }))
    await until(() => commands.length === 1)
    expect(commands).toEqual([['c1', { kind: 'abort' }]])
    b.stop()
    s.srv.stop(true)
  })

  test('retries until the daemon appears', async () => {
    const path = sockPath()
    const states: BridgeState[] = []
    const b = new Bridge({ path, onCommand: () => {}, onConnected: () => {}, onState: st => states.push(st), retryEveryMs: 50, giveUpAfterMs: 5000 })
    b.start()
    await until(() => states.includes('retrying'))
    const s = server(path)
    await until(() => b.connected)
    b.stop()
    s.srv.stop(true)
  })

  test('gives up after giveUpAfterMs and reports failed', async () => {
    const path = sockPath()
    const states: BridgeState[] = []
    const b = new Bridge({ path, onCommand: () => {}, onConnected: () => {}, onState: st => states.push(st), retryEveryMs: 20, giveUpAfterMs: 100 })
    b.start()
    await until(() => states.at(-1) === 'failed')
    expect(b.connected).toBe(false)
  })

  test('reconnects after the daemon restarts', async () => {
    const path = sockPath()
    let s = server(path)
    let connectedCalls = 0
    const b = new Bridge({ path, onCommand: () => {}, onConnected: () => connectedCalls++, onState: () => {}, retryEveryMs: 50, giveUpAfterMs: 5000 })
    b.start()
    await until(() => connectedCalls === 1)
    s.srv.stop(true)
    rmSync(path, { force: true })
    await until(() => !b.connected)
    s = server(path)
    await until(() => connectedCalls === 2)
    b.stop()
    s.srv.stop(true)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/extension/bridge.test.ts`
Expected: FAIL — cannot resolve `../../src/extension/bridge`.

- [ ] **Step 3: Implement** `src/extension/bridge.ts`

Raw timers run inside the OMP process; every callback body is wrapped so a throw cannot tear down the session.

```ts
import { connect, type Socket } from 'node:net'
import { daemonDecoder, encode, type Command, type ExtToDaemon } from '../protocol/messages'

export type BridgeState = 'connected' | 'retrying' | 'failed' | 'closed'

export interface BridgeOptions {
  path: string
  onCommand: (commandId: string, command: Command) => void
  onConnected: () => void
  onState: (state: BridgeState) => void
  retryEveryMs?: number
  giveUpAfterMs?: number
}

const safe = (fn: () => void) => {
  try {
    fn()
  } catch (err) {
    console.error('[remote-omp] bridge callback failed', err)
  }
}

export class Bridge {
  private sock: Socket | null = null
  private stopped = true
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private failingSince: number | null = null

  constructor(private readonly opts: BridgeOptions) {}

  get connected(): boolean {
    return this.sock !== null
  }

  start(): void {
    this.stopped = false
    this.failingSince = null
    this.dial()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.retryTimer)
    const s = this.sock
    this.sock = null
    s?.end()
    safe(() => this.opts.onState('closed'))
  }

  send(msg: ExtToDaemon): boolean {
    if (!this.sock) return false
    this.sock.write(encode(msg))
    return true
  }

  private dial(): void {
    const decoder = daemonDecoder()
    const s = connect(this.opts.path)
    s.setEncoding('utf8')
    s.on('connect', () => {
      if (this.stopped) {
        s.end()
        return
      }
      this.sock = s
      this.failingSince = null
      safe(() => this.opts.onState('connected'))
      safe(() => this.opts.onConnected())
    })
    s.on('data', chunk => {
      const { messages } = decoder.push(String(chunk))
      for (const m of messages) safe(() => this.opts.onCommand(m.commandId, m.command))
    })
    s.on('error', () => {
      // 'close' follows and drives the retry.
    })
    s.on('close', () => {
      if (this.sock === s) this.sock = null
      if (!this.stopped) this.scheduleRetry()
    })
  }

  private scheduleRetry(): void {
    const now = Date.now()
    this.failingSince ??= now
    if (now - this.failingSince >= (this.opts.giveUpAfterMs ?? 60_000)) {
      this.stopped = true
      safe(() => this.opts.onState('failed'))
      return
    }
    safe(() => this.opts.onState('retrying'))
    this.retryTimer = setTimeout(() => safe(() => {
      if (!this.stopped) this.dial()
    }), this.opts.retryEveryMs ?? 5_000)
  }
}
```

- [ ] **Step 4: Run bridge tests**

Run: `bun test test/extension/bridge.test.ts`
Expected: 4 pass.

- [ ] **Step 5: Implement** `src/extension/omp-types.ts`

Minimal structural types for the parts of OMP's extension API we use (the real types live inside the omp binary and are not importable here).

```ts
export interface ModelLike {
  provider: string
  id: string
}

export interface CtxLike {
  mode: string
  cwd: string
  agent?: { kind: string }
  ui: {
    notify(message: string, level?: string): void
    setStatus?(key: string, text: string | undefined): void
    select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>
  }
  sessionManager: { getSessionId(): string }
  models: { list(): ModelLike[]; current(): ModelLike | undefined; resolve(spec: string): ModelLike | undefined }
  isIdle(): boolean
  abort(): void
  compact(focus?: string): unknown
  getContextUsage?(): { percent?: number; tokens?: number; contextWindow?: number } | undefined
  sessionModes?: {
    getState(): Record<string, unknown>
    set(request: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>
  }
  resolvePlanReview(reviewId: string, choice: string, input?: { feedback?: string }): boolean
}

export type AnyEvent = any

export interface PiLike {
  on(event: string, handler: (event: AnyEvent, ctx: CtxLike) => unknown): void
  registerCommand(name: string, def: { description: string; handler: (args: string, ctx: CtxLike) => Promise<void> | void }): void
  sendUserMessage(text: string): void
  setModel(model: ModelLike): Promise<boolean> | boolean
  setThinkingLevel(level: string): void
  getThinkingLevel(): string
  getSessionName?(): string | undefined
}
```

- [ ] **Step 6: Implement** `src/extension/index.ts`

OMP re-runs the extension factory for every subagent session (spike-verified: subagents fire `session_start`/`agent_start`/`agent_end` with `ctx.agent.kind === "sub"`); only module-level variables are shared across those runs. Remote state therefore lives at module level, and the host adapter always uses the **main** session's `pi`/`ctx`. Event fields used below are spike-verified: `tool_execution_start {toolCallId, toolName, args, intent}`, `tool_execution_end {toolCallId, toolName, result, isError}`, `tool_result {toolName, toolCallId, input, content, details, isError}`.

```ts
import { basename } from 'node:path'
import { socketPath } from '../protocol/paths'
import { Bridge, type BridgeState } from './bridge'
import { RemoteController, type Host } from './controller'
import type { CtxLike, PiLike } from './omp-types'

const STATUS_KEY = 'remote-omp'
const STATUS_TEXT: Record<BridgeState, string | undefined> = {
  connected: '📱 remote',
  retrying: '📱 remote (connecting…)',
  failed: undefined,
  closed: undefined,
}

const modelId = (m: { provider: string; id: string } | undefined) => (m ? `${m.provider}/${m.id}` : 'unknown')

// Module-level: shared by the main session and every subagent session in this OMP process.
let remote: { ctl: RemoteController; bridge: Bridge } | null = null
let mainCtx: CtxLike | null = null
let mainPi: PiLike | null = null

export const isMain = (c: CtxLike | undefined): c is CtxLike =>
  !!c && c.agent?.kind === 'main' && (c.mode === 'tui' || (process.env.REMOTE_OMP_ALLOW_RPC === '1' && c.mode === 'rpc'))
export const live = () => remote?.ctl ?? null

function need(): { c: CtxLike; p: PiLike } {
  if (!mainCtx || !mainPi) throw new Error('session context not ready')
  return { c: mainCtx, p: mainPi }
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
  sendUserMessage: text => need().p.sendUserMessage(text),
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
  compact: focus => {
    const { c } = need()
    Promise.resolve(focus ? c.compact(focus) : c.compact()).catch(err =>
      live()?.onError(`compact failed: ${err instanceof Error ? err.message : String(err)}`),
    )
  },
  setMode: async request => {
    const modes = need().c.sessionModes
    if (!modes) return { ok: false, message: 'mode control needs the interactive TUI' }
    const r = await modes.set(request)
    return { ok: r.ok, message: r.message }
  },
  resolvePlan: (reviewId, choice, feedback) => need().c.resolvePlanReview(reviewId, choice, feedback ? { feedback } : undefined),
  listModels: () => need().c.models.list().map(modelId),
  contextPercent: () => {
    const u = need().c.getContextUsage?.()
    if (typeof u?.percent === 'number') return u.percent
    if (u?.tokens && u.contextWindow) return (100 * u.tokens) / u.contextWindow
    return null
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
}

function turnOn(c: CtxLike): string {
  if (remote) return 'remote is already on'
  const ctl = new RemoteController(host, m => {
    remote?.bridge.send(m)
  })
  const bridge = new Bridge({
    path: socketPath(),
    onCommand: (id, command) => {
      void ctl.handleCommand(id, command)
    },
    onConnected: () => {
      ctl.hello()
      ctl.resendPending()
    },
    onState: state => {
      c.ui.setStatus?.(STATUS_KEY, STATUS_TEXT[state])
      if (state === 'failed') {
        c.ui.notify('remote-omp daemon not reachable; /remote is off', 'warning')
        remote = null
      }
    },
  })
  remote = { ctl, bridge }
  bridge.start()
  return 'remote on — connecting to the daemon'
}

function turnOff(): void {
  const r = remote
  remote = null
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

  pi.registerCommand('remote', {
    description: 'Control this session from Telegram: /remote on | off | status',
    handler: async (args, c) => {
      track(c)
      if (!isMain(c)) {
        c.ui.notify('/remote works only in the main interactive session', 'warning')
        return
      }
      const arg = args.trim().toLowerCase()
      if (arg === '' || arg === 'on') c.ui.notify(turnOn(c), 'info')
      else if (arg === 'off') {
        turnOff()
        c.ui.notify('remote off', 'info')
      } else if (arg === 'status') c.ui.notify(remote ? (remote.bridge.connected ? 'remote on (connected)' : 'remote on (connecting…)') : 'remote off', 'info')
      else c.ui.notify('usage: /remote on | off | status', 'warning')
    },
  })

  pi.on('session_start', (_e, c) => track(c))
  pi.on('session_switch', (_e, c) => main(c)?.hello())
  pi.on('session_shutdown', (_e, c) => {
    if (isMain(c)) turnOff()
  })

  pi.on('input', (e, c) => {
    if (e?.source === 'interactive' && typeof e.text === 'string') main(c)?.onUserInput(e.text)
    return undefined
  })
  pi.on('agent_start', (_e, c) => main(c)?.onRunStart())
  pi.on('turn_end', (e, c) => main(c)?.onTurnEnd(e?.message))
  pi.on('agent_end', (e, c) => main(c)?.onAgentEnd(e?.messages))
  pi.on('tool_execution_start', (e, c) => main(c)?.onToolStart(String(e?.toolCallId ?? ''), String(e?.toolName ?? ''), e?.args))
  pi.on('tool_execution_end', (e, c) => main(c)?.onToolEnd(String(e?.toolCallId ?? ''), String(e?.toolName ?? ''), e?.isError === true))
  pi.on('tool_result', (e, c) => {
    if (e?.toolName === 'todo') main(c)?.onTodos(e?.details)
    return undefined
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
  pi.on('auto_compaction_start', (_e, c) => main(c)?.onCompaction('start'))
  pi.on('auto_compaction_end', (_e, c) => main(c)?.onCompaction('end'))
  pi.on('session_compact', (_e, c) => main(c)?.onCompaction('end'))
  pi.on('plan_review_requested', (e, c) => main(c)?.onPlanReviewRequested(e))
  pi.on('plan_review_resolved', (e, c) => main(c)?.onPlanReviewResolved(e))
  pi.on('mode_changed', (_e, c) => main(c)?.emitState())
}
```

- [ ] **Step 7: Install script** `scripts/install-extension.sh`

```bash
#!/usr/bin/env bash
# Registers the remote-omp extension with OMP via a one-line shim, so edits in this repo take effect on the next OMP start.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
dir="$HOME/.omp/agent/extensions"
mkdir -p "$dir"
printf 'export { default } from "%s/src/extension/index.ts"\n' "$repo" > "$dir/remote-omp.ts"
echo "installed: $dir/remote-omp.ts -> $repo/src/extension/index.ts"
```

Run: `chmod +x scripts/install-extension.sh && ./scripts/install-extension.sh`
Expected: `installed: /Users/<you>/.omp/agent/extensions/remote-omp.ts -> …/src/extension/index.ts`

- [ ] **Step 8: Smoke-load the extension in OMP**

Run: `omp -p --no-session --model haiku "reply OK" 2>&1 | tail -2`
Expected: `OK` (or a reply containing it) and no `remote-omp` load error. A load error here means a syntax/import problem in `src/extension/*`; fix before continuing.

- [ ] **Step 9: Typecheck and commit**

Run: `bunx tsc --noEmit`
Expected: no errors.

```bash
git add src/extension scripts/install-extension.sh test/extension/bridge.test.ts
git commit -m "feat: remote-omp OMP extension with socket bridge and /remote command"
```

---

### Task 5: Daemon core — registry, topic store, edit throttle

**Files:**
- Create: `src/daemon/registry.ts`, `src/daemon/topics.ts`, `src/daemon/throttle.ts`
- Test: `test/daemon/registry.test.ts`, `test/daemon/topics.test.ts`, `test/daemon/throttle.test.ts`

**Interfaces:**
- Consumes: protocol types (Task 1).
- Produces:
  - `type SessionStatus = 'working' | 'idle' | 'waiting' | 'offline'`
  - `interface TimelineItem { at: number; kind: 'user' | 'assistant' | 'tool' | 'notice'; text: string; isError?: boolean }`
  - `interface PendingRequest { requestId: string; payload: RequestPayload; createdAt: number }`
  - `interface SessionRecord { info: SessionInfo; connected: boolean; running: boolean; compacting: boolean; model: string; thinking: string; modes: string; usage: Usage; todos: TodoPhase[]; currentTool: string | null; runStartedAt: number | null; lastActivity: number; timeline: TimelineItem[]; requests: Map<string, PendingRequest>; approvals: Map<string, string>; lastTurnText: string }`
  - `statusOf(rec): SessionStatus`
  - `class SessionRegistry(now?, timelineMax?)`: `connect(info)`, `disconnect(id)`, `get(id)`, `list()`, `applyEvent(id, ev)`, `addRequest(id, requestId, payload)`, `settleRequest(id, requestId): PendingRequest | undefined`
  - `class TopicStore(file)`: `get(sessionId)`, `sessionFor(threadId)`, `set(sessionId, threadId)`
  - `interface Timers { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }`
  - `class EditThrottle(intervalMs?, now?, timers?)`: `schedule(key, fn)`, `flush(key): Promise<void>`, `cancel(key)`

- [ ] **Step 1: Write failing tests**

`test/daemon/registry.test.ts`:
```ts
import { describe, expect, test } from 'bun:test'
import { SessionRegistry, statusOf } from '../../src/daemon/registry'

const info = { sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'a/opus', thinking: 'high' }

describe('SessionRegistry', () => {
  test('connect creates an idle record; reconnect keeps timeline but clears pending', () => {
    const r = new SessionRegistry(() => 1)
    const rec = r.connect(info)
    expect(statusOf(rec)).toBe('idle')
    r.applyEvent('s1', { kind: 'user_message', text: 'hi' })
    r.addRequest('s1', 'q1', { kind: 'ask', html: '<form></form>' })
    expect(statusOf(rec)).toBe('waiting')
    r.disconnect('s1')
    expect(statusOf(rec)).toBe('offline')
    const again = r.connect({ ...info, model: 'a/haiku' })
    expect(again).toBe(rec)
    expect(again.model).toBe('a/haiku')
    expect(again.requests.size).toBe(0)
    expect(again.timeline.map(t => t.text)).toEqual(['hi'])
  })

  test('run lifecycle drives working/idle and current tool', () => {
    const r = new SessionRegistry(() => 5)
    const rec = r.connect(info)
    r.applyEvent('s1', { kind: 'run_start', at: 5 })
    expect(statusOf(rec)).toBe('working')
    r.applyEvent('s1', { kind: 'tool_start', toolCallId: 't', toolName: 'bash', summary: 'bun test' })
    expect(rec.currentTool).toBe('bash bun test')
    r.applyEvent('s1', { kind: 'tool_end', toolCallId: 't', toolName: 'bash', isError: true })
    expect(rec.currentTool).toBeNull()
    expect(rec.timeline.at(-1)).toMatchObject({ kind: 'tool', text: 'bash failed', isError: true })
    r.applyEvent('s1', { kind: 'turn_done', summary: 's', fullText: 'full', costUsd: 0.1, durationMs: 10 })
    expect(statusOf(rec)).toBe('idle')
    expect(rec.lastTurnText).toBe('full')
  })

  test('approvals make the session waiting until resolved', () => {
    const r = new SessionRegistry()
    const rec = r.connect(info)
    r.applyEvent('s1', { kind: 'approval_waiting', toolCallId: 't', toolName: 'bash' })
    expect(statusOf(rec)).toBe('waiting')
    r.applyEvent('s1', { kind: 'approval_resolved', toolCallId: 't', approved: true })
    expect(statusOf(rec)).toBe('idle')
  })

  test('settleRequest is first-answer-wins', () => {
    const r = new SessionRegistry()
    r.connect(info)
    r.addRequest('s1', 'q1', { kind: 'ask', html: '' })
    expect(r.settleRequest('s1', 'q1')?.requestId).toBe('q1')
    expect(r.settleRequest('s1', 'q1')).toBeUndefined()
  })

  test('timeline is bounded', () => {
    const r = new SessionRegistry(() => 0, 3)
    const rec = r.connect(info)
    for (const t of ['a', 'b', 'c', 'd']) r.applyEvent('s1', { kind: 'user_message', text: t })
    expect(rec.timeline.map(t => t.text)).toEqual(['b', 'c', 'd'])
  })

  test('list is ordered by last activity, newest first; unknown ids are ignored', () => {
    let now = 1
    const r = new SessionRegistry(() => now)
    r.connect(info)
    now = 2
    r.connect({ ...info, sessionId: 's2' })
    expect(r.list().map(x => x.info.sessionId)).toEqual(['s2', 's1'])
    expect(r.applyEvent('nope', { kind: 'abort' as never })).toBeUndefined()
  })
})
```

`test/daemon/topics.test.ts`:
```ts
import { expect, test } from 'bun:test'
import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicStore } from '../../src/daemon/topics'

test('persists the mapping across instances and reverse-looks up threads', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'romp-')), 'sub', 'topics.json')
  const a = new TopicStore(file)
  expect(a.get('s1')).toBeUndefined()
  a.set('s1', 77)
  const b = new TopicStore(file)
  expect(b.get('s1')).toBe(77)
  expect(b.sessionFor(77)).toBe('s1')
  expect(b.sessionFor(78)).toBeUndefined()
  expect(statSync(file).mode & 0o777).toBe(0o600)
})
```

`test/daemon/throttle.test.ts`:
```ts
import { expect, test } from 'bun:test'
import { EditThrottle, type Timers } from '../../src/daemon/throttle'

function clock() {
  let now = 0
  const queue: { at: number; fn: () => void; id: number }[] = []
  let nextId = 0
  const timers: Timers = {
    setTimeout: (fn, ms) => { const id = nextId++; queue.push({ at: now + ms, fn, id }); return id },
    clearTimeout: h => { const i = queue.findIndex(q => q.id === h); if (i >= 0) queue.splice(i, 1) },
  }
  const advance = async (ms: number) => {
    now += ms
    for (;;) {
      queue.sort((a, b) => a.at - b.at)
      const next = queue[0]
      if (!next || next.at > now) break
      queue.shift()
      next.fn()
      await Promise.resolve()
    }
  }
  return { timers, now: () => now, advance }
}

test('first edit runs immediately, later ones coalesce to one per interval with the latest content', async () => {
  const c = clock()
  const t = new EditThrottle(3000, c.now, c.timers)
  const runs: string[] = []
  t.schedule('s', async () => { runs.push('a') })
  await c.advance(0)
  expect(runs).toEqual(['a'])
  t.schedule('s', async () => { runs.push('b') })
  t.schedule('s', async () => { runs.push('c') })
  await c.advance(2999)
  expect(runs).toEqual(['a'])
  await c.advance(1)
  expect(runs).toEqual(['a', 'c'])
})

test('flush runs the pending edit now; cancel drops it', async () => {
  const c = clock()
  const t = new EditThrottle(3000, c.now, c.timers)
  const runs: string[] = []
  t.schedule('s', async () => { runs.push('a') })
  await c.advance(0)
  t.schedule('s', async () => { runs.push('b') })
  await t.flush('s')
  expect(runs).toEqual(['a', 'b'])
  t.schedule('s', async () => { runs.push('c') })
  t.cancel('s')
  await c.advance(10_000)
  expect(runs).toEqual(['a', 'b'])
})
```

- [ ] **Step 2: Run to verify failure**

Run: `bun test test/daemon`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement** `src/daemon/registry.ts`

```ts
import type { RequestPayload, SessionEvent, SessionInfo, TodoPhase, Usage } from '../protocol/messages'

export type SessionStatus = 'working' | 'idle' | 'waiting' | 'offline'

export interface TimelineItem {
  at: number
  kind: 'user' | 'assistant' | 'tool' | 'notice'
  text: string
  isError?: boolean
}

export interface PendingRequest {
  requestId: string
  payload: RequestPayload
  createdAt: number
}

export interface SessionRecord {
  info: SessionInfo
  connected: boolean
  running: boolean
  compacting: boolean
  model: string
  thinking: string
  modes: string
  usage: Usage
  todos: TodoPhase[]
  currentTool: string | null
  runStartedAt: number | null
  lastActivity: number
  timeline: TimelineItem[]
  requests: Map<string, PendingRequest>
  /** toolCallId -> toolName for approvals waiting on the Mac. */
  approvals: Map<string, string>
  lastTurnText: string
}

export function statusOf(r: SessionRecord): SessionStatus {
  if (!r.connected) return 'offline'
  if (r.requests.size > 0 || r.approvals.size > 0) return 'waiting'
  return r.running ? 'working' : 'idle'
}

export class SessionRegistry {
  private readonly sessions = new Map<string, SessionRecord>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly timelineMax = 500,
  ) {}

  connect(info: SessionInfo): SessionRecord {
    const existing = this.sessions.get(info.sessionId)
    if (existing) {
      existing.info = info
      existing.model = info.model
      existing.thinking = info.thinking
      existing.connected = true
      existing.running = false
      existing.currentTool = null
      existing.requests.clear()
      existing.approvals.clear()
      existing.lastActivity = this.now()
      return existing
    }
    const rec: SessionRecord = {
      info,
      connected: true,
      running: false,
      compacting: false,
      model: info.model,
      thinking: info.thinking,
      modes: 'none',
      usage: { costUsd: 0, contextPercent: null },
      todos: [],
      currentTool: null,
      runStartedAt: null,
      lastActivity: this.now(),
      timeline: [],
      requests: new Map(),
      approvals: new Map(),
      lastTurnText: '',
    }
    this.sessions.set(info.sessionId, rec)
    return rec
  }

  disconnect(sessionId: string): SessionRecord | undefined {
    const rec = this.sessions.get(sessionId)
    if (!rec) return undefined
    rec.connected = false
    rec.running = false
    rec.currentTool = null
    rec.runStartedAt = null
    rec.requests.clear()
    rec.approvals.clear()
    return rec
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId)
  }

  list(): SessionRecord[] {
    return [...this.sessions.values()].sort((a, b) => b.lastActivity - a.lastActivity)
  }

  applyEvent(sessionId: string, ev: SessionEvent): SessionRecord | undefined {
    const rec = this.sessions.get(sessionId)
    if (!rec) return undefined
    const now = this.now()
    rec.lastActivity = now
    switch (ev.kind) {
      case 'run_start':
        rec.running = true
        rec.runStartedAt = ev.at
        rec.currentTool = null
        break
      case 'user_message':
        this.push(rec, { at: now, kind: 'user', text: ev.text })
        break
      case 'assistant_message':
        this.push(rec, { at: now, kind: 'assistant', text: ev.text })
        break
      case 'tool_start':
        rec.currentTool = ev.summary ? `${ev.toolName} ${ev.summary}` : ev.toolName
        this.push(rec, { at: now, kind: 'tool', text: rec.currentTool })
        break
      case 'tool_end':
        rec.currentTool = null
        if (ev.isError) this.push(rec, { at: now, kind: 'tool', text: `${ev.toolName} failed`, isError: true })
        break
      case 'todos':
        rec.todos = ev.phases
        break
      case 'usage':
        rec.usage = ev.usage
        break
      case 'state':
        rec.model = ev.model
        rec.thinking = ev.thinking
        rec.modes = ev.modes
        break
      case 'error':
        this.push(rec, { at: now, kind: 'notice', text: ev.message, isError: true })
        break
      case 'approval_waiting':
        rec.approvals.set(ev.toolCallId, ev.toolName)
        break
      case 'approval_resolved':
        rec.approvals.delete(ev.toolCallId)
        break
      case 'compaction':
        rec.compacting = ev.phase === 'start'
        this.push(rec, { at: now, kind: 'notice', text: ev.phase === 'start' ? 'compacting…' : 'compacted' })
        break
      case 'turn_done':
        rec.running = false
        rec.runStartedAt = null
        rec.currentTool = null
        rec.lastTurnText = ev.fullText
        break
    }
    return rec
  }

  addRequest(sessionId: string, requestId: string, payload: RequestPayload): PendingRequest | undefined {
    const rec = this.sessions.get(sessionId)
    if (!rec) return undefined
    const req: PendingRequest = { requestId, payload, createdAt: this.now() }
    rec.requests.set(requestId, req)
    rec.lastActivity = req.createdAt
    return req
  }

  settleRequest(sessionId: string, requestId: string): PendingRequest | undefined {
    const rec = this.sessions.get(sessionId)
    const req = rec?.requests.get(requestId)
    if (!rec || !req) return undefined
    rec.requests.delete(requestId)
    return req
  }

  private push(rec: SessionRecord, item: TimelineItem): void {
    rec.timeline.push(item)
    if (rec.timeline.length > this.timelineMax) rec.timeline.splice(0, rec.timeline.length - this.timelineMax)
  }
}
```

`src/daemon/topics.ts`:
```ts
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export class TopicStore {
  private map: Record<string, number>

  constructor(private readonly file: string) {
    this.map = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>) : {}
  }

  get(sessionId: string): number | undefined {
    return this.map[sessionId]
  }

  sessionFor(threadId: number): string | undefined {
    return Object.keys(this.map).find(k => this.map[k] === threadId)
  }

  set(sessionId: string, threadId: number): void {
    this.map[sessionId] = threadId
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.map, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
```

`src/daemon/throttle.ts`:
```ts
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: h => clearTimeout(h as ReturnType<typeof setTimeout>),
}

interface Pending {
  fn: () => Promise<void>
  timer: unknown
}

/** Runs at most one edit per key per interval; a newer scheduled edit replaces a pending one. */
export class EditThrottle {
  private readonly last = new Map<string, number>()
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly intervalMs = 3_000,
    private readonly now: () => number = Date.now,
    private readonly timers: Timers = realTimers,
  ) {}

  schedule(key: string, fn: () => Promise<void>): void {
    const existing = this.pending.get(key)
    if (existing) {
      existing.fn = fn
      return
    }
    const last = this.last.get(key)
    const wait = last === undefined ? 0 : Math.max(0, last + this.intervalMs - this.now())
    // Register before arming the timer: a timer that fires synchronously must find (and clear) its own entry.
    const entry: Pending = { fn, timer: undefined }
    this.pending.set(key, entry)
    entry.timer = this.timers.setTimeout(() => {
      this.pending.delete(key)
      this.last.set(key, this.now())
      entry.fn().catch(err => console.error('[remote-omp] throttled edit failed', err))
    }, wait)
  }

  async flush(key: string): Promise<void> {
    const p = this.pending.get(key)
    if (!p) return
    this.timers.clearTimeout(p.timer)
    this.pending.delete(key)
    this.last.set(key, this.now())
    await p.fn()
  }

  cancel(key: string): void {
    const p = this.pending.get(key)
    if (!p) return
    this.timers.clearTimeout(p.timer)
    this.pending.delete(key)
  }
}
```

- [ ] **Step 4: Run tests**

Run: `bun test test/daemon && bunx tsc --noEmit`
Expected: all pass. (The `applyEvent('nope', …)` call in the registry test uses `as never` on purpose; it only checks the unknown-id path.)

- [ ] **Step 5: Commit**

```bash
git add src/daemon/registry.ts src/daemon/topics.ts src/daemon/throttle.ts test/daemon
git commit -m "feat: daemon session registry, topic store, edit throttle"
```

---

### Task 6: Telegram API client and message formatting

**Files:**
- Create: `src/daemon/telegram/types.ts`, `src/daemon/telegram/api.ts`, `src/daemon/telegram/format.ts`
- Test: `test/daemon/telegram/api.test.ts`, `test/daemon/telegram/format.test.ts`

**Interfaces:**
- Consumes: `SessionRecord` (Task 5), `SessionEvent` (Task 1).
- Produces:
  - types: `TgUser`, `TgChat`, `TgMessage`, `TgCallbackQuery`, `TgUpdate`, `InlineButton`, `InlineKeyboard`
  - `class TelegramError extends Error { method; code; description }`
  - `class BotApi({ token, baseUrl?, fetch?, sleep?, maxRetries? })` with `call<T>(method, params?): Promise<T>`
  - `redact(text)`, `escapeHtml(text)`, `truncate(text, max)`, `splitMessage(text, max?)`, `formatDuration(ms)`, `formatCost(usd)`, `statusText(rec, now)`, `doneStatusText(ev)`, `turnDoneText(title, ev)`, `todoProgress(phases)`

- [ ] **Step 1: Write failing tests**

`test/daemon/telegram/api.test.ts`:
```ts
import { expect, test } from 'bun:test'
import { BotApi, TelegramError } from '../../../src/daemon/telegram/api'

function fakeFetch(responses: unknown[]) {
  const calls: { url: string; body: unknown }[] = []
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify(responses.shift()))
  }) as unknown as typeof fetch
  return { f, calls }
}

test('posts JSON to the method URL and returns result', async () => {
  const { f, calls } = fakeFetch([{ ok: true, result: { message_id: 5 } }])
  const api = new BotApi({ token: 'T', baseUrl: 'http://x', fetch: f })
  expect(await api.call('sendMessage', { chat_id: 1, text: 'hi' })).toEqual({ message_id: 5 })
  expect(calls).toEqual([{ url: 'http://x/botT/sendMessage', body: { chat_id: 1, text: 'hi' } }])
})

test('honors 429 retry_after then succeeds', async () => {
  const { f, calls } = fakeFetch([
    { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 2 } },
    { ok: true, result: true },
  ])
  const slept: number[] = []
  const api = new BotApi({ token: 'T', baseUrl: 'http://x', fetch: f, sleep: async ms => { slept.push(ms) } })
  expect(await api.call('editMessageText', {})).toBe(true)
  expect(slept).toEqual([2000])
  expect(calls).toHaveLength(2)
})

test('throws TelegramError on other failures', async () => {
  const { f } = fakeFetch([{ ok: false, error_code: 400, description: 'Bad Request: chat not found' }])
  const api = new BotApi({ token: 'T', baseUrl: 'http://x', fetch: f })
  const err = await api.call('sendMessage', {}).catch(e => e)
  expect(err).toBeInstanceOf(TelegramError)
  expect(err.code).toBe(400)
  expect(err.description).toBe('Bad Request: chat not found')
})
```

`test/daemon/telegram/format.test.ts`:
```ts
import { describe, expect, test } from 'bun:test'
import { SessionRegistry } from '../../../src/daemon/registry'
import {
  doneStatusText, escapeHtml, formatCost, formatDuration, redact, splitMessage, statusText, todoProgress, turnDoneText, truncate,
} from '../../../src/daemon/telegram/format'

describe('redact', () => {
  test('masks common secret shapes', () => {
    expect(redact('token 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA end')).toBe('token [redacted] end')
    expect(redact('key sk-ant-api03-abcdefghijklmnopqrstu')).toBe('key [redacted]')
    expect(redact('ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toBe('[redacted]')
    expect(redact('glpat-abcdefghijklmnopqrstu')).toBe('[redacted]')
    expect(redact('AKIAABCDEFGHIJKLMNOP')).toBe('[redacted]')
    expect(redact('password: hunter22')).toBe('password: [redacted]')
    expect(redact('API_KEY="abcdef123"')).toBe('API_KEY=[redacted]')
    expect(redact('nothing secret here')).toBe('nothing secret here')
  })
})

describe('text helpers', () => {
  test('escapeHtml, truncate, duration, cost', () => {
    expect(escapeHtml('<a & b>')).toBe('&lt;a &amp; b&gt;')
    expect(truncate('abcdef', 4)).toBe('abc…')
    expect(truncate('abc', 4)).toBe('abc')
    expect(formatDuration(38_000)).toBe('38s')
    expect(formatDuration(252_000)).toBe('4m12s')
    expect(formatDuration(3_720_000)).toBe('1h02m')
    expect(formatCost(0.384)).toBe('$0.38')
    expect(formatCost(0)).toBe('$0.00')
  })

  test('splitMessage prefers newline boundaries and respects the max', () => {
    const parts = splitMessage(`${'a'.repeat(6)}\n${'b'.repeat(6)}`, 10)
    expect(parts).toEqual(['aaaaaa', 'bbbbbb'])
    expect(splitMessage('x'.repeat(25), 10)).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)])
  })

  test('todoProgress counts done tasks and names the active one', () => {
    expect(todoProgress([{ name: 'P', tasks: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }] }]))
      .toBe('1/3 · b')
    expect(todoProgress([])).toBe('')
  })
})

describe('status and notifications', () => {
  test('statusText shows elapsed, tool, todos and cost', () => {
    const r = new SessionRegistry(() => 0)
    const rec = r.connect({ sessionId: 's', title: 't', cwd: '/c', model: 'm', thinking: 'h' })
    r.applyEvent('s', { kind: 'run_start', at: 0 })
    r.applyEvent('s', { kind: 'tool_start', toolCallId: 'x', toolName: 'bash', summary: 'bun test' })
    r.applyEvent('s', { kind: 'usage', usage: { costUsd: 0.5, contextPercent: 40 } })
    expect(statusText(rec, 65_000)).toBe('⏳ working · 1m05s\n🔧 bash bun test\n💲 $0.50 · ctx 40%')
  })

  test('done status and turn-done notification', () => {
    const ev = { kind: 'turn_done' as const, summary: 'Fixed <b>', fullText: 'Fixed <b>', costUsd: 0.38, durationMs: 252_000 }
    expect(doneStatusText(ev)).toBe('✔ done · 4m12s · $0.38')
    expect(turnDoneText('jange', ev)).toBe('✅ <b>jange</b> · turn done · 4m12s · $0.38\n\nFixed &lt;b&gt;')
    expect(turnDoneText('j', { ...ev, summary: '' })).toBe('✅ <b>j</b> · turn done · 4m12s · $0.38\n\n<i>(no text reply)</i>')
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `bun test test/daemon/telegram`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement** `src/daemon/telegram/types.ts`

```ts
export interface TgUser {
  id: number
  first_name?: string
  username?: string
}

export interface TgChat {
  id: number
  type: 'private' | 'group' | 'supergroup' | 'channel'
}

export interface TgMessage {
  message_id: number
  message_thread_id?: number
  from?: TgUser
  chat: TgChat
  text?: string
}

export interface TgCallbackQuery {
  id: string
  from: TgUser
  message?: TgMessage
  data?: string
}

export interface TgUpdate {
  update_id: number
  message?: TgMessage
  callback_query?: TgCallbackQuery
}

export interface InlineButton {
  text: string
  callback_data: string
}

export type InlineKeyboard = InlineButton[][]
```

`src/daemon/telegram/api.ts`:
```ts
export class TelegramError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    readonly description: string,
  ) {
    super(`${method}: ${code} ${description}`)
  }
}

export interface BotApiOptions {
  token: string
  baseUrl?: string
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  maxRetries?: number
}

interface TgResponse<T> {
  ok: boolean
  result?: T
  error_code?: number
  description?: string
  parameters?: { retry_after?: number }
}

export class BotApi {
  constructor(private readonly o: BotApiOptions) {}

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const doFetch = this.o.fetch ?? fetch
    const sleep = this.o.sleep ?? ((ms: number) => Bun.sleep(ms))
    const base = this.o.baseUrl ?? 'https://api.telegram.org'
    const timeoutMs = method === 'getUpdates' ? 70_000 : 15_000
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(`${base}/bot${this.o.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const body = (await res.json()) as TgResponse<T>
      if (body.ok) return body.result as T
      const retryAfter = body.parameters?.retry_after
      if (body.error_code === 429 && retryAfter !== undefined && attempt < (this.o.maxRetries ?? 3)) {
        await sleep(retryAfter * 1000)
        continue
      }
      throw new TelegramError(method, body.error_code ?? res.status, body.description ?? 'unknown error')
    }
  }
}
```

`src/daemon/telegram/format.ts`:
```ts
import type { SessionEvent, TodoPhase } from '../../protocol/messages'
import type { SessionRecord } from '../registry'

const WHOLE_SECRETS: RegExp[] = [
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
]
const KEY_VALUE = /\b((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)(["']?)[^\s"']{6,}\2/gi

export function redact(text: string): string {
  let out = text
  for (const re of WHOLE_SECRETS) out = out.replace(re, '[redacted]')
  return out.replace(KEY_VALUE, (_m, prefix: string) => `${prefix}[redacted]`)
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
  lines.push(`💲 ${formatCost(rec.usage.costUsd)}${ctx}`)
  return lines.join('\n')
}

type TurnDone = Extract<SessionEvent, { kind: 'turn_done' }>

export function doneStatusText(ev: TurnDone): string {
  return `✔ done · ${formatDuration(ev.durationMs)} · ${formatCost(ev.costUsd)}`
}

/** HTML for the notifying turn-done message. */
export function turnDoneText(title: string, ev: TurnDone): string {
  const body = ev.summary.trim() ? escapeHtml(redact(ev.summary)) : '<i>(no text reply)</i>'
  return `✅ <b>${escapeHtml(title)}</b> · turn done · ${formatDuration(ev.durationMs)} · ${formatCost(ev.costUsd)}\n\n${body}`
}
```

- [ ] **Step 4: Run tests**

Run: `bun test test/daemon/telegram && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/daemon/telegram test/daemon/telegram
git commit -m "feat: Telegram Bot API client and message formatting"
```

---

### Task 7: Telegram front — notifications and update routing

**Files:**
- Create: `src/daemon/telegram/front.ts`, `src/daemon/telegram/poller.ts`
- Test: `test/daemon/telegram/front.test.ts`

**Interfaces:**
- Consumes: `BotApi`, `TelegramError`, format helpers, types (Task 6); `SessionRegistry`, `SessionRecord`, `PendingRequest`, `statusOf` (Task 5); `TopicStore`, `EditThrottle` (Task 5); `parseAskForm`, `singleChoice`, `describeForm`, `formatAskAnswer`, `formatFreeTextAnswer` (Task 2); `Command`, `Ack`, `SessionEvent` (Task 1).
- Produces:
  - `interface FrontLike { sessionConnected(rec): Promise<void>; sessionEvent(rec, ev): Promise<void>; request(rec, req: PendingRequest): Promise<void>; requestSettled(rec, requestId: string, by: 'mac' | 'remote'): Promise<void>; sessionOffline(rec): Promise<void> }`
  - `interface FrontDeps { api: BotApi; registry: SessionRegistry; topics: TopicStore; throttle: EditThrottle; chatId: number; sendCommand(sessionId: string, command: Command): Promise<Ack>; setMenuTarget(sessionId: string): void; now?: () => number; log?: (m: string) => void }`
  - `class TelegramFront(deps) implements FrontLike` plus `handleUpdate(u: TgUpdate): Promise<void>`
  - `THINKING_LEVELS: readonly string[]`
  - `pollUpdates(api, handle, signal, log): Promise<void>`

Command routing summary (all inside a session topic; `@botname` suffixes stripped):

| Input | Action |
|---|---|
| plain text, refine pending | `resolve_plan` with `choice: 'refine'`, `feedback: text` |
| plain text, ask pending | `answer_ask` with `formatFreeTextAnswer(text)` |
| plain text otherwise | `prompt`; 👀 reaction on ok |
| `/stop` | `abort` |
| `/compact [focus]` | `compact` |
| `/model` | `list_models` → keyboard (first 10) |
| `/model <spec>` | `set_model` |
| `/think` | keyboard of `THINKING_LEVELS` |
| `/think <level>` | `set_thinking` |
| `/plan [on\|off]` | `mode {mode:'plan', action:'enter'\|'exit'}`; no arg toggles from `rec.modes` |
| `/goal pause\|resume\|drop` | `mode {mode:'goal', action}` |
| `/goal <objective>` | `mode {mode:'goal', action:'enter', objective}` |
| `/status` | reply with status/idle summary |
| `/remote_off` | `remote_off` |
| `/help` | command list |
| root chat `/start`, `/sessions`, any text | list of sessions with status |

- [ ] **Step 1: Write the failing test** `test/daemon/telegram/front.test.ts`

```ts
import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionRegistry } from '../../../src/daemon/registry'
import { TelegramFront } from '../../../src/daemon/telegram/front'
import type { BotApi } from '../../../src/daemon/telegram/api'
import { EditThrottle, type Timers } from '../../../src/daemon/throttle'
import { TopicStore } from '../../../src/daemon/topics'
import type { Ack, Command } from '../../../src/protocol/messages'

const CHAT = 1000
const info = { sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'a/opus', thinking: 'high' }
const immediate: Timers = { setTimeout: fn => { fn(); return 0 }, clearTimeout: () => {} }

let calls: { method: string; params: Record<string, unknown> }[]
let commands: [string, Command][]
let ackFor: (c: Command) => Ack
let menuTarget: string | null
let nextMessageId: number

function setup() {
  calls = []
  commands = []
  menuTarget = null
  nextMessageId = 500
  ackFor = () => ({ ok: true })
  const api = {
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params })
      if (method === 'createForumTopic') return { message_thread_id: 77, name: params.name }
      if (method === 'sendMessage') return { message_id: nextMessageId++ }
      return true
    },
  } as unknown as BotApi
  const registry = new SessionRegistry(() => 0)
  const topics = new TopicStore(join(mkdtempSync(join(tmpdir(), 'romp-')), 'topics.json'))
  const front = new TelegramFront({
    api, registry, topics, throttle: new EditThrottle(3000, () => 0, immediate), chatId: CHAT,
    sendCommand: async (id, c) => { commands.push([id, c]); return ackFor(c) },
    setMenuTarget: id => { menuTarget = id },
    now: () => 0,
  })
  return { front, registry, topics }
}

const msg = (text: string, thread?: number, from = CHAT) => ({
  update_id: 1,
  message: { message_id: 9, message_thread_id: thread, from: { id: from }, chat: { id: from, type: 'private' as const }, text },
})
const sent = (method = 'sendMessage') => calls.filter(c => c.method === method)
const lastText = () => String(sent().at(-1)?.params.text ?? '')


describe('topics and notifications', () => {
  test('first connect creates a topic once; reconnect reuses it', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    await front.sessionConnected(rec)
    expect(sent('createForumTopic')).toHaveLength(1)
    expect(sent('createForumTopic')[0]!.params).toEqual({ chat_id: CHAT, name: 'jange · jange' })
    expect(sent()[0]!.params).toMatchObject({ chat_id: CHAT, message_thread_id: 77, disable_notification: true })
  })

  test('run start posts a silent status message that later edits replace; turn done notifies', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const runStart = { kind: 'run_start' as const, at: 0 }
    registry.applyEvent('s1', runStart)
    await front.sessionEvent(rec, runStart)
    const statusId = 501
    expect(sent().at(-1)?.params).toMatchObject({ text: expect.stringContaining('⏳ working'), disable_notification: true })
    const tool = { kind: 'tool_start' as const, toolCallId: 't', toolName: 'bash', summary: 'ls' }
    registry.applyEvent('s1', tool)
    await front.sessionEvent(rec, tool)
    expect(sent('editMessageText').at(-1)?.params).toMatchObject({ message_id: statusId, text: expect.stringContaining('🔧 bash ls') })
    const done = { kind: 'turn_done' as const, summary: 'Fixed', fullText: 'Fixed', costUsd: 0.38, durationMs: 252_000 }
    registry.applyEvent('s1', done)
    await front.sessionEvent(rec, done)
    expect(sent('editMessageText').at(-1)?.params).toMatchObject({ message_id: statusId, text: '✔ done · 4m12s · $0.38' })
    const notify = sent().at(-1)!.params
    expect(notify).toMatchObject({ parse_mode: 'HTML', disable_notification: false })
    expect(String(notify.text)).toStartWith('✅ <b>jange</b> · turn done')
    const buttons = (notify.reply_markup as { inline_keyboard: { text: string }[][] }).inline_keyboard.flat().map(b => b.text)
    expect(buttons).toEqual(['🗜 Compact', '🧠 Model', '📄 Full reply', '📱 Open'])
  })

  test('approval waiting notifies with Stop and is edited when resolved on the Mac', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const wait = { kind: 'approval_waiting' as const, toolCallId: 't9', toolName: 'bash' }
    registry.applyEvent('s1', wait)
    await front.sessionEvent(rec, wait)
    const notice = sent().at(-1)!
    expect(String(notice.params.text)).toContain('waiting for approval on Mac · bash')
    expect(notice.params.disable_notification).toBe(false)
    const resolved = { kind: 'approval_resolved' as const, toolCallId: 't9', approved: true }
    registry.applyEvent('s1', resolved)
    await front.sessionEvent(rec, resolved)
    expect(sent('editMessageText').at(-1)?.params.text).toContain('approved on Mac')
  })

  test('single-choice ask gets one button per option; tapping answers it', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const html = '<form><fieldset><legend>Store</legend><label><input type="radio" name="s" value="redis"> Redis</label><label><input type="radio" name="s" value="pg"> Postgres</label></fieldset></form>'
    const req = registry.addRequest('s1', 'q1', { kind: 'ask', html })!
    await front.request(rec, req)
    const markup = sent().at(-1)!.params.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }
    const flat = markup.inline_keyboard.flat()
    expect(flat.map(b => b.text)).toEqual(['Redis', 'Postgres'])
    await front.handleUpdate({ update_id: 2, callback_query: { id: 'cq', from: { id: CHAT }, data: flat[0]!.callback_data } })
    expect(commands).toEqual([['s1', { kind: 'answer_ask', requestId: 'q1', answer: 'User answers: {"s":"redis"}' }]])
  })

  test('requestSettled edits the request message and removes buttons', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const req = registry.addRequest('s1', 'q1', { kind: 'ask', html: '<form><label>Name <input name="n"></label></form>' })!
    await front.request(rec, req)
    await front.requestSettled(rec, 'q1', 'mac')
    const edit = sent('editMessageText').at(-1)!.params
    expect(String(edit.text)).toContain('✔ answered on Mac')
    expect(edit.reply_markup).toEqual({ inline_keyboard: [] })
  })

  test('plan review buttons resolve; refine asks for feedback then uses the next text', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const req = registry.addRequest('s1', 'p1', { kind: 'plan', reviewId: 'r', title: 'Plan', planContent: '# x', choices: [{ id: 'execute', label: 'Execute' }, { id: 'refine', label: 'Refine' }] })!
    await front.request(rec, req)
    const flat = (sent().at(-1)!.params.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat()
    await front.handleUpdate({ update_id: 3, callback_query: { id: 'cq', from: { id: CHAT }, data: flat[1]!.callback_data } })
    expect(lastText()).toContain('Reply with your feedback')
    await front.handleUpdate(msg('smaller steps', 77))
    expect(commands.at(-1)).toEqual(['s1', { kind: 'resolve_plan', requestId: 'p1', choice: 'refine', feedback: 'smaller steps' }])
  })

  test('offline edits nothing when no status and posts a silent notice', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    registry.disconnect('s1')
    await front.sessionOffline(rec)
    expect(sent().at(-1)?.params).toMatchObject({ text: '⚫ session offline', disable_notification: true })
  })
})

describe('incoming updates', () => {
  test('ignores updates from anyone else', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    calls = []
    await front.handleUpdate(msg('hi', 77, 999))
    expect(calls).toEqual([])
    expect(commands).toEqual([])
  })

  test('plain text in a topic prompts and reacts 👀', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    await front.handleUpdate(msg('fix the test', 77))
    expect(commands).toEqual([['s1', { kind: 'prompt', text: 'fix the test' }]])
    expect(sent('setMessageReaction').at(-1)?.params).toEqual({ chat_id: CHAT, message_id: 9, reaction: [{ type: 'emoji', emoji: '👀' }] })
  })

  test('plain text answers a pending ask instead of prompting', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    registry.addRequest('s1', 'q1', { kind: 'ask', html: '<form></form>' })
    await front.handleUpdate(msg('use redis', 77))
    expect(commands).toEqual([['s1', { kind: 'answer_ask', requestId: 'q1', answer: 'User answers (free text): use redis' }]])
  })

  test('failed command acks are reported in the topic', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    ackFor = () => ({ ok: false, error: 'session offline' })
    await front.handleUpdate(msg('hello', 77))
    expect(lastText()).toBe('✗ session offline')
  })

  test('slash commands map to protocol commands', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    for (const t of ['/stop', '/compact tests only', '/model haiku', '/think low', '/plan', '/goal ship it', '/goal pause', '/remote_off@my_bot']) {
      await front.handleUpdate(msg(t, 77))
    }
    expect(commands.map(c => c[1])).toEqual([
      { kind: 'abort' },
      { kind: 'compact', focus: 'tests only' },
      { kind: 'set_model', spec: 'haiku' },
      { kind: 'set_thinking', level: 'low' },
      { kind: 'mode', request: { mode: 'plan', action: 'enter' } },
      { kind: 'mode', request: { mode: 'goal', action: 'enter', objective: 'ship it' } },
      { kind: 'mode', request: { mode: 'goal', action: 'pause' } },
      { kind: 'remote_off' },
    ])
  })

  test('/model without args offers a model keyboard', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    ackFor = c => (c.kind === 'list_models' ? { ok: true, data: { models: ['a/x', 'b/y'] } } : { ok: true })
    await front.handleUpdate(msg('/model', 77))
    const kb = (sent().at(-1)!.params.reply_markup as { inline_keyboard: { text: string }[][] }).inline_keyboard.flat()
    expect(kb.map(b => b.text)).toEqual(['a/x', 'b/y'])
  })

  test('Open sets the menu target', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const done = { kind: 'turn_done' as const, summary: 'x', fullText: 'x', costUsd: 0, durationMs: 0 }
    await front.sessionEvent(rec, done)
    const open = (sent().at(-1)!.params.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat().find(b => b.text === '📱 Open')!
    await front.handleUpdate({ update_id: 4, callback_query: { id: 'cq', from: { id: CHAT }, data: open.callback_data } })
    expect(menuTarget).toBe('s1')
    expect(sent('answerCallbackQuery').at(-1)?.params).toMatchObject({ callback_query_id: 'cq', text: expect.stringContaining('menu button') })
  })

  test('root chat text lists sessions', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    await front.handleUpdate(msg('/sessions'))
    expect(lastText()).toContain('⚪ jange')
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `bun test test/daemon/telegram/front.test.ts`
Expected: FAIL — `front.ts` not found.

- [ ] **Step 3: Implement** `src/daemon/telegram/front.ts`

```ts
import { basename } from 'node:path'
import { describeForm, formatAskAnswer, formatFreeTextAnswer, parseAskForm, singleChoice } from '../../protocol/askForm'
import type { Ack, Command, SessionEvent } from '../../protocol/messages'
import { statusOf, type PendingRequest, type SessionRecord, type SessionRegistry } from '../registry'
import type { EditThrottle } from '../throttle'
import type { TopicStore } from '../topics'
import { TelegramError, type BotApi } from './api'
import { doneStatusText, escapeHtml, redact, splitMessage, statusText, truncate, turnDoneText } from './format'
import type { InlineKeyboard, TgCallbackQuery, TgMessage, TgUpdate } from './types'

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
  '/plan [on|off] · /goal <objective>|pause|resume|drop',
  '/status · /remote_off',
].join('\n')

export class TelegramFront implements FrontLike {
  private readonly statusMsg = new Map<string, number>()
  private readonly approvalMsg = new Map<string, { messageId: number; text: string }>()
  private readonly requestMsg = new Map<string, { messageId: number; text: string; html: boolean }>()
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
    await this.send(thread, `🟢 remote on · ${rec.info.cwd} · ${rec.model}`, { notify: false })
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
        this.approvalMsg.set(ev.toolCallId, { messageId, text })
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
      this.requestMsg.set(req.requestId, { messageId, text, html: true })
      return
    }
    const text = `📋 <b>${escapeHtml(rec.info.title)}</b> · plan review: ${escapeHtml(p.title)}\n\n${escapeHtml(redact(truncate(p.planContent, 3000)))}`
    const keyboard: InlineKeyboard = p.choices.map(c => [
      c.id === 'refine'
        ? this.button(c.label, { sessionId: id, type: 'refine', requestId: req.requestId })
        : this.button(c.label, { sessionId: id, type: 'command', command: { kind: 'resolve_plan', requestId: req.requestId, choice: c.id } }),
    ])
    const messageId = await this.send(thread, text, { html: true, notify: true, keyboard })
    this.requestMsg.set(req.requestId, { messageId, text, html: true })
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
      case '/status':
        return void (await this.send(thread, rec ? this.statusLine(rec) : 'unknown session', { notify: false }))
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

  private async ensureTopic(rec: SessionRecord): Promise<number> {
    const existing = this.d.topics.get(rec.info.sessionId)
    if (existing !== undefined) return existing
    const name = truncate(`${basename(rec.info.cwd)} · ${rec.info.title}`, 128)
    const topic = await this.d.api.call<{ message_thread_id: number }>('createForumTopic', { chat_id: this.d.chatId, name })
    this.d.topics.set(rec.info.sessionId, topic.message_thread_id)
    return topic.message_thread_id
  }

  private async send(thread: number, text: string, o: SendOpts): Promise<number> {
    const r = await this.d.api.call<{ message_id: number }>('sendMessage', {
      chat_id: this.d.chatId,
      message_thread_id: thread,
      text: o.html ? text : redact(text),
      ...(o.html ? { parse_mode: 'HTML' } : {}),
      disable_notification: !o.notify,
      ...(o.keyboard ? { reply_markup: { inline_keyboard: o.keyboard } } : {}),
    })
    return r.message_id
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
```

`src/daemon/telegram/poller.ts`:
```ts
import type { BotApi } from './api'
import type { TgUpdate } from './types'

export async function pollUpdates(
  api: BotApi,
  handle: (u: TgUpdate) => Promise<void>,
  signal: AbortSignal,
  log: (m: string) => void,
): Promise<void> {
  let offset = 0
  while (!signal.aborted) {
    let updates: TgUpdate[]
    try {
      updates = await api.call<TgUpdate[]>('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] })
    } catch (err) {
      log(`getUpdates failed: ${err instanceof Error ? err.message : String(err)}; retrying in 3s`)
      await Bun.sleep(3_000)
      continue
    }
    for (const u of updates) {
      offset = u.update_id + 1
      try {
        await handle(u)
      } catch (err) {
        log(`update ${u.update_id} failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
      }
    }
  }
}
```

- [ ] **Step 4: Run tests**

Run: `bun test test/daemon/telegram && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/daemon/telegram/front.ts src/daemon/telegram/poller.ts test/daemon/telegram/front.test.ts
git commit -m "feat: Telegram front for topics, notifications, commands, and requests"
```

---

### Task 8: Socket server, hub, config, daemon entry, launchd install

**Files:**
- Create: `src/daemon/socketServer.ts`, `src/daemon/hub.ts`, `src/daemon/config.ts`, `src/daemon/main.ts`, `scripts/install-daemon.sh`
- Test: `test/daemon/hub.test.ts`, `test/daemon/config.test.ts`

**Interfaces:**
- Consumes: protocol (Task 1), registry (Task 5), `FrontLike` (Task 7), `BotApi`, `pollUpdates`, `TelegramFront`, `EditThrottle`, `TopicStore`, `remoteDir`, `socketPath`.
- Produces:
  - `class Conn(write)`: `sessionId: string | null`, `sendCommand(command, timeoutMs?): Promise<Ack>`, `resolveAck(commandId, ack)`, `failAll(reason)`
  - `interface ConnectionHandlers { hello(conn, info); event(conn, ev); request(conn, requestId, payload); settled(conn, requestId, by); closed(conn) }`
  - `startSocketServer(path, handlers, log): { stop(): void }`
  - `class Hub(registry, front, log) implements ConnectionHandlers` plus `sendCommand(sessionId, command): Promise<Ack>`
  - `interface Config { botToken: string; allowedUserId: number; httpPort: number; metricsPort: number; home: string }`, `loadConfig(env?, home?): Config`

- [ ] **Step 1: Write failing tests**

`test/daemon/hub.test.ts`:
```ts
import { describe, expect, test } from 'bun:test'
import { Hub } from '../../src/daemon/hub'
import { SessionRegistry } from '../../src/daemon/registry'
import { Conn } from '../../src/daemon/socketServer'
import type { FrontLike } from '../../src/daemon/telegram/front'
import { daemonDecoder } from '../../src/protocol/messages'

const info = { sessionId: 's1', title: 't', cwd: '/c', model: 'm', thinking: 'h' }

function fakeFront() {
  const calls: string[] = []
  const front: FrontLike = {
    sessionConnected: async r => { calls.push(`connected:${r.info.sessionId}`) },
    sessionEvent: async (_r, ev) => { calls.push(`event:${ev.kind}`) },
    request: async (_r, req) => { calls.push(`request:${req.requestId}`) },
    requestSettled: async (_r, id, by) => { calls.push(`settled:${id}:${by}`) },
    sessionOffline: async r => { calls.push(`offline:${r.info.sessionId}`) },
  }
  return { front, calls }
}

function wiredConn() {
  const out: string[] = []
  const conn = new Conn(s => out.push(s))
  const commands = () => out.flatMap(s => daemonDecoder().push(s).messages)
  return { conn, commands }
}

const tick = () => new Promise(r => setTimeout(r, 0))

describe('Hub', () => {
  test('routes hello, events, requests and close to registry and front', async () => {
    const registry = new SessionRegistry()
    const { front, calls } = fakeFront()
    const hub = new Hub(registry, front, () => {})
    const { conn } = wiredConn()
    conn.sessionId = 's1'
    hub.hello(conn, info)
    hub.event(conn, { kind: 'run_start', at: 1 })
    hub.request(conn, 'q1', { kind: 'ask', html: '' })
    hub.settled(conn, 'q1', 'mac')
    hub.settled(conn, 'q1', 'mac')
    hub.closed(conn)
    await tick()
    expect(calls).toEqual(['connected:s1', 'event:run_start', 'request:q1', 'settled:q1:mac', 'offline:s1'])
    expect(registry.get('s1')?.connected).toBe(false)
  })

  test('sendCommand correlates acks; offline sessions fail fast', async () => {
    const hub = new Hub(new SessionRegistry(), fakeFront().front, () => {})
    expect(await hub.sendCommand('nope', { kind: 'abort' })).toEqual({ ok: false, error: 'session offline' })
    const { conn, commands } = wiredConn()
    conn.sessionId = 's1'
    hub.hello(conn, info)
    const pending = hub.sendCommand('s1', { kind: 'abort' })
    const sent = commands()[0]!
    conn.resolveAck(sent.commandId, { ok: true })
    expect(await pending).toEqual({ ok: true })
  })

  test('a successful remote answer settles the request as remote', async () => {
    const registry = new SessionRegistry()
    const { front, calls } = fakeFront()
    const hub = new Hub(registry, front, () => {})
    const { conn, commands } = wiredConn()
    conn.sessionId = 's1'
    hub.hello(conn, info)
    hub.request(conn, 'q1', { kind: 'ask', html: '' })
    const pending = hub.sendCommand('s1', { kind: 'answer_ask', requestId: 'q1', answer: 'x' })
    conn.resolveAck(commands()[0]!.commandId, { ok: true })
    await pending
    await tick()
    expect(calls).toContain('settled:q1:remote')
    expect(registry.get('s1')?.requests.size).toBe(0)
  })

  test('closing a connection fails its pending commands', async () => {
    const hub = new Hub(new SessionRegistry(), fakeFront().front, () => {})
    const { conn } = wiredConn()
    conn.sessionId = 's1'
    hub.hello(conn, info)
    const pending = hub.sendCommand('s1', { kind: 'abort' })
    conn.failAll('session disconnected')
    hub.closed(conn)
    expect(await pending).toEqual({ ok: false, error: 'session disconnected' })
  })

  test('a stale connection closing does not mark a reconnected session offline', async () => {
    const registry = new SessionRegistry()
    const { front, calls } = fakeFront()
    const hub = new Hub(registry, front, () => {})
    const a = wiredConn().conn
    const b = wiredConn().conn
    a.sessionId = 's1'
    b.sessionId = 's1'
    hub.hello(a, info)
    hub.hello(b, info)
    hub.closed(a)
    await tick()
    expect(calls).not.toContain('offline:s1')
    expect(registry.get('s1')?.connected).toBe(true)
  })
})
```

`test/daemon/config.test.ts`:
```ts
import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../src/daemon/config'

function home(envText: string, mode = 0o600) {
  const h = mkdtempSync(join(tmpdir(), 'romp-home-'))
  mkdirSync(join(h, '.omp', 'remote'), { recursive: true })
  const f = join(h, '.omp', 'remote', '.env')
  writeFileSync(f, envText)
  chmodSync(f, mode)
  return h
}

test('reads .env with defaults', () => {
  const c = loadConfig({}, home('TELEGRAM_BOT_TOKEN=abc\nTELEGRAM_ALLOWED_USER_ID=42\n# comment\n'))
  expect(c).toMatchObject({ botToken: 'abc', allowedUserId: 42, httpPort: 4122, metricsPort: 4123 })
})

test('process env overrides the file', () => {
  const c = loadConfig({ HTTP_PORT: '5000' }, home('TELEGRAM_BOT_TOKEN=abc\nTELEGRAM_ALLOWED_USER_ID=42\n'))
  expect(c.httpPort).toBe(5000)
})

test('refuses a world-readable .env', () => {
  expect(() => loadConfig({}, home('TELEGRAM_BOT_TOKEN=abc\nTELEGRAM_ALLOWED_USER_ID=42\n', 0o644))).toThrow('chmod 600')
})

test('requires token and user id', () => {
  expect(() => loadConfig({}, home('TELEGRAM_BOT_TOKEN=abc\n'))).toThrow('TELEGRAM_ALLOWED_USER_ID')
})
```

- [ ] **Step 2: Run to verify failure**

Run: `bun test test/daemon/hub.test.ts test/daemon/config.test.ts`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement** `src/daemon/socketServer.ts`

```ts
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  encode,
  extDecoder,
  PROTOCOL_VERSION,
  type Ack,
  type Command,
  type RequestPayload,
  type SessionEvent,
  type SessionInfo,
} from '../protocol/messages'

export interface ConnectionHandlers {
  hello(conn: Conn, info: SessionInfo): void
  event(conn: Conn, ev: SessionEvent): void
  request(conn: Conn, requestId: string, payload: RequestPayload): void
  settled(conn: Conn, requestId: string, by: 'mac' | 'remote'): void
  closed(conn: Conn): void
}

export class Conn {
  sessionId: string | null = null
  private readonly acks = new Map<string, { resolve: (a: Ack) => void; timer: ReturnType<typeof setTimeout> }>()

  constructor(private readonly write: (text: string) => void) {}

  sendCommand(command: Command, timeoutMs = 15_000): Promise<Ack> {
    const commandId = randomUUID()
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.acks.delete(commandId)
        resolve({ ok: false, error: 'the session did not answer in time' })
      }, timeoutMs)
      this.acks.set(commandId, { resolve, timer })
      this.write(encode({ type: 'command', commandId, command }))
    })
  }

  resolveAck(commandId: string, ack: Ack): void {
    const p = this.acks.get(commandId)
    if (!p) return
    clearTimeout(p.timer)
    this.acks.delete(commandId)
    p.resolve(ack)
  }

  failAll(reason: string): void {
    for (const [id, p] of this.acks) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, error: reason })
      this.acks.delete(id)
    }
  }
}

interface SocketData {
  conn: Conn
  decoder: ReturnType<typeof extDecoder>
}

export function startSocketServer(path: string, handlers: ConnectionHandlers, log: (m: string) => void): { stop(): void } {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  chmodSync(dirname(path), 0o700)
  if (existsSync(path)) unlinkSync(path)
  const server = Bun.listen<SocketData>({
    unix: path,
    socket: {
      open(s) {
        s.data = { conn: new Conn(text => void s.write(text)), decoder: extDecoder() }
      },
      data(s, buf) {
        const { conn, decoder } = s.data
        const { messages, errors } = decoder.push(buf.toString())
        for (const e of errors) log(`socket: ${e}`)
        for (const m of messages) {
          if (m.type === 'hello') {
            if (m.v !== PROTOCOL_VERSION) log(`socket: protocol v${m.v} from ${m.session.sessionId} (daemon speaks v${PROTOCOL_VERSION})`)
            conn.sessionId = m.session.sessionId
            handlers.hello(conn, m.session)
            continue
          }
          if (!conn.sessionId) {
            log(`socket: ${m.type} before hello ignored`)
            continue
          }
          if (m.type === 'event') handlers.event(conn, m.event)
          else if (m.type === 'request') handlers.request(conn, m.requestId, m.payload)
          else if (m.type === 'request_settled') handlers.settled(conn, m.requestId, m.by)
          else if (m.type === 'ack') conn.resolveAck(m.commandId, { ok: m.ok, error: m.error, data: m.data })
        }
      },
      close(s) {
        s.data.conn.failAll('session disconnected')
        handlers.closed(s.data.conn)
      },
    },
  })
  chmodSync(path, 0o600)
  return {
    stop() {
      server.stop(true)
      if (existsSync(path)) unlinkSync(path)
    },
  }
}
```

`src/daemon/hub.ts`:
```ts
import type { Ack, Command, RequestPayload, SessionEvent, SessionInfo } from '../protocol/messages'
import type { SessionRegistry } from './registry'
import type { Conn, ConnectionHandlers } from './socketServer'
import type { FrontLike } from './telegram/front'

export class Hub implements ConnectionHandlers {
  private readonly conns = new Map<string, Conn>()

  constructor(
    private readonly registry: SessionRegistry,
    private readonly front: FrontLike,
    private readonly log: (m: string) => void,
  ) {}

  hello(conn: Conn, info: SessionInfo): void {
    const prev = this.conns.get(info.sessionId)
    if (prev && prev !== conn) prev.failAll('replaced by a newer connection')
    this.conns.set(info.sessionId, conn)
    const rec = this.registry.connect(info)
    this.bg(this.front.sessionConnected(rec))
  }

  event(conn: Conn, ev: SessionEvent): void {
    const id = this.owned(conn)
    if (!id) return
    const rec = this.registry.applyEvent(id, ev)
    if (rec) this.bg(this.front.sessionEvent(rec, ev))
  }

  request(conn: Conn, requestId: string, payload: RequestPayload): void {
    const id = this.owned(conn)
    if (!id) return
    const req = this.registry.addRequest(id, requestId, payload)
    const rec = this.registry.get(id)
    if (req && rec) this.bg(this.front.request(rec, req))
  }

  settled(conn: Conn, requestId: string, by: 'mac' | 'remote'): void {
    const id = this.owned(conn)
    if (id) this.settle(id, requestId, by)
  }

  closed(conn: Conn): void {
    const id = conn.sessionId
    if (!id || this.conns.get(id) !== conn) return
    this.conns.delete(id)
    const rec = this.registry.disconnect(id)
    if (rec) this.bg(this.front.sessionOffline(rec))
  }

  async sendCommand(sessionId: string, command: Command): Promise<Ack> {
    const conn = this.conns.get(sessionId)
    if (!conn) return { ok: false, error: 'session offline' }
    const ack = await conn.sendCommand(command)
    if (ack.ok && (command.kind === 'answer_ask' || command.kind === 'resolve_plan')) this.settle(sessionId, command.requestId, 'remote')
    return ack
  }

  private settle(sessionId: string, requestId: string, by: 'mac' | 'remote'): void {
    const req = this.registry.settleRequest(sessionId, requestId)
    const rec = this.registry.get(sessionId)
    if (req && rec) this.bg(this.front.requestSettled(rec, requestId, by))
  }

  private owned(conn: Conn): string | null {
    const id = conn.sessionId
    return id && this.conns.get(id) === conn ? id : null
  }

  private bg(p: Promise<void>): void {
    p.catch(err => this.log(`front failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`))
  }
}
```

`src/daemon/config.ts`:
```ts
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { remoteDir } from '../protocol/paths'

export interface Config {
  botToken: string
  allowedUserId: number
  httpPort: number
  metricsPort: number
  home: string
}

function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2')
  }
  return out
}

export function loadConfig(env: Record<string, string | undefined> = process.env, home: string = homedir()): Config {
  const file = join(remoteDir(home), '.env')
  let fromFile: Record<string, string> = {}
  if (existsSync(file)) {
    if (statSync(file).mode & 0o077) throw new Error(`${file} is readable by others; run: chmod 600 ${file}`)
    fromFile = parseEnvFile(file)
  }
  const get = (k: string) => env[k] ?? fromFile[k]
  const botToken = get('TELEGRAM_BOT_TOKEN')
  if (!botToken) throw new Error(`TELEGRAM_BOT_TOKEN missing (set it in ${file})`)
  const allowedUserId = Number(get('TELEGRAM_ALLOWED_USER_ID'))
  if (!Number.isInteger(allowedUserId) || allowedUserId <= 0) throw new Error(`TELEGRAM_ALLOWED_USER_ID missing or invalid (set it in ${file})`)
  return {
    botToken,
    allowedUserId,
    httpPort: Number(get('HTTP_PORT') ?? 4122),
    metricsPort: Number(get('TUNNEL_METRICS_PORT') ?? 4123),
    home,
  }
}
```

- [ ] **Step 4: Run tests**

Run: `bun test test/daemon/hub.test.ts test/daemon/config.test.ts && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Implement** `src/daemon/main.ts` (HTTP and tunnel are wired in Tasks 9 and 10)

```ts
import { join } from 'node:path'
import { remoteDir, socketPath } from '../protocol/paths'
import { loadConfig } from './config'
import { Hub } from './hub'
import { SessionRegistry } from './registry'
import { startSocketServer } from './socketServer'
import { BotApi } from './telegram/api'
import { TelegramFront } from './telegram/front'
import { pollUpdates } from './telegram/poller'
import { EditThrottle } from './throttle'
import { TopicStore } from './topics'

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`)

async function main() {
  const config = loadConfig()
  const api = new BotApi({ token: config.botToken })
  const me = await api.call<{ username: string; has_topics_enabled?: boolean }>('getMe')
  if (!me.has_topics_enabled) {
    throw new Error(`@${me.username} has no private-chat topics. In @BotFather: /mybots → @${me.username} → Bot Settings → Threaded Mode → on. Then restart the daemon.`)
  }
  await api.call('setMyCommands', {
    scope: { type: 'chat', chat_id: config.allowedUserId },
    commands: [
      { command: 'stop', description: 'Stop the running turn' },
      { command: 'compact', description: 'Compact context [focus]' },
      { command: 'model', description: 'Switch model [name]' },
      { command: 'think', description: 'Thinking level [level]' },
      { command: 'plan', description: 'Plan mode [on|off]' },
      { command: 'goal', description: 'Goal <objective>|pause|resume|drop' },
      { command: 'status', description: 'Session status' },
      { command: 'remote_off', description: 'Turn remote off for this session' },
      { command: 'sessions', description: 'List remote sessions' },
    ],
  })

  const registry = new SessionRegistry()
  let menuTarget: string | null = null
  let hub: Hub | null = null
  const front = new TelegramFront({
    api,
    registry,
    topics: new TopicStore(join(remoteDir(config.home), 'topics.json')),
    throttle: new EditThrottle(),
    chatId: config.allowedUserId,
    sendCommand: (id, c) => (hub ? hub.sendCommand(id, c) : Promise.resolve({ ok: false, error: 'daemon starting' })),
    setMenuTarget: id => {
      menuTarget = id
    },
    log,
  })
  hub = new Hub(registry, front, log)
  const sockets = startSocketServer(socketPath(config.home), hub, log)

  const stop = new AbortController()
  const shutdown = () => {
    log('shutting down')
    stop.abort()
    sockets.stop()
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  log(`remote-omp daemon up as @${me.username}; socket ${socketPath(config.home)}`)
  void menuTarget
  await pollUpdates(api, u => front.handleUpdate(u), stop.signal, log)
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
```

- [ ] **Step 6: launchd install script** `scripts/install-daemon.sh`

```bash
#!/usr/bin/env bash
# Installs remote-omp as a launchd user agent that starts at login and restarts on crash.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
bun="$(command -v bun)"
label="com.remote-omp.daemon"
plist="$HOME/Library/LaunchAgents/$label.plist"
logdir="$HOME/.omp/remote"
mkdir -p "$logdir" && chmod 700 "$logdir"
cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>$bun</string><string>run</string><string>$repo/src/daemon/main.ts</string></array>
  <key>WorkingDirectory</key><string>$repo</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$logdir/daemon.log</string>
  <key>StandardErrorPath</key><string>$logdir/daemon.log</string>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "loaded $label; logs: $logdir/daemon.log"
```

- [ ] **Step 7: Socket smoke test (no Telegram)**

Verify the socket server and permissions with a throwaway script (delete afterwards):

```bash
cat > /tmp/romp-sock.ts <<'EOF'
import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'
import { startSocketServer } from '/ABS_REPO/src/daemon/socketServer'
import { encode } from '/ABS_REPO/src/protocol/messages'
const path = join(mkdtempSync(join(tmpdir(), 'romp-')), 'd.sock')
const seen: string[] = []
const srv = startSocketServer(path, { hello: (_c, i) => seen.push(`hello ${i.sessionId}`), event: (_c, e) => seen.push(`event ${e.kind}`), request: () => {}, settled: () => {}, closed: () => seen.push('closed') }, m => seen.push(m))
console.log('mode', (statSync(path).mode & 0o777).toString(8))
const s = connect(path, () => { s.write(encode({ type: 'hello', v: 1, session: { sessionId: 'x', title: 't', cwd: '/', model: 'm', thinking: 'h' } }) + encode({ type: 'event', event: { kind: 'run_start', at: 1 } })); setTimeout(() => s.end(), 100) })
setTimeout(() => { console.log(seen); srv.stop() }, 400)
EOF
sed -i '' "s#/ABS_REPO#$PWD#g" /tmp/romp-sock.ts && bun run /tmp/romp-sock.ts; rm /tmp/romp-sock.ts
```

Expected output: `mode 600` and `[ "hello x", "event run_start", "closed" ]`.

- [ ] **Step 8: Commit**

```bash
chmod +x scripts/install-daemon.sh
git add src/daemon/socketServer.ts src/daemon/hub.ts src/daemon/config.ts src/daemon/main.ts scripts/install-daemon.sh test/daemon/hub.test.ts test/daemon/config.test.ts
git commit -m "feat: daemon socket server, hub, config, entry point, launchd agent"
```

---

### Task 9: Mini App HTTP API with initData auth

**Files:**
- Create: `src/daemon/http/initData.ts`, `src/daemon/http/api.ts`
- Modify: `src/daemon/main.ts` (start the HTTP server; expose `menuTarget`)
- Test: `test/daemon/http/sign.ts` (shared signing helper, not a test file), `test/daemon/http/initData.test.ts`, `test/daemon/http/api.test.ts`

**Interfaces:**
- Consumes: `SessionRegistry`, `statusOf`, `SessionRecord` (Task 5); `Hub.sendCommand` (Task 8); `parseAskForm`, `formatAskAnswer`, `AskValues` (Task 2); `redact` (Task 6); `COMMAND_KINDS`, `Command`, `Ack` (Task 1).
- Produces:
  - `type InitDataResult = { ok: true; userId: number } | { ok: false; reason: string }`
  - `validateInitData(initData, botToken, allowedUserId, nowSec?, maxAgeSec?): InitDataResult`
  - `interface ApiDeps { registry: SessionRegistry; sendCommand(sessionId: string, c: Command): Promise<Ack>; botToken: string; allowedUserId: number; menuTarget(): string | null; staticDir: string; nowSec?: () => number }`
  - `createHandler(deps): (req: Request) => Promise<Response>`
  - API: `GET /api/sessions` → `{ target, sessions: SessionSummary[] }`; `GET /api/sessions/:id` → `SessionDetail`; `POST /api/sessions/:id/command` body `{ command }` → `Ack`; `POST /api/sessions/:id/ask/:requestId` body `{ values }` → `Ack`.
  - `SessionSummary = { sessionId, title, project, cwd, model, thinking, modes, status, costUsd, contextPercent, lastActivity, currentTool, runStartedAt }`
  - `SessionDetail = SessionSummary & { timeline: TimelineItem[]; todos: TodoPhase[]; approvals: { toolCallId, toolName }[]; requests: ({ requestId, kind: 'ask', form: AskForm } | { requestId, kind: 'plan', title, planContent, choices })[] }`

- [ ] **Step 1: Write failing tests**

`test/daemon/http/sign.ts`:
```ts
import { createHmac } from 'node:crypto'

export const TOKEN = '123:abc'

/** Builds Telegram-style initData signed with the bot token (same algorithm the daemon verifies). */
export function sign(fields: Record<string, string>, token = TOKEN): string {
  const check = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(token).digest()
  const hash = createHmac('sha256', secret).update(check).digest('hex')
  return new URLSearchParams({ ...fields, hash }).toString()
}
```

`test/daemon/http/initData.test.ts`:
```ts
import { describe, expect, test } from 'bun:test'
import { validateInitData } from '../../../src/daemon/http/initData'
import { sign, TOKEN } from './sign'

const fields = (id = 42, auth = 1000) => ({ auth_date: String(auth), query_id: 'q', user: JSON.stringify({ id, first_name: 'A' }) })

describe('validateInitData', () => {
  test('accepts a correctly signed, fresh payload from the allowed user', () => {
    expect(validateInitData(sign(fields()), TOKEN, 42, 1100)).toEqual({ ok: true, userId: 42 })
  })
  test('rejects tampering', () => {
    const tampered = sign(fields()).replace('query_id=q', 'query_id=z')
    expect(validateInitData(tampered, TOKEN, 42, 1100)).toEqual({ ok: false, reason: 'bad signature' })
  })
  test('rejects a different bot token', () => {
    expect(validateInitData(sign(fields(), '999:zzz'), TOKEN, 42, 1100)).toMatchObject({ ok: false, reason: 'bad signature' })
  })
  test('rejects stale auth_date', () => {
    expect(validateInitData(sign(fields(42, 0)), TOKEN, 42, 86_401)).toEqual({ ok: false, reason: 'expired' })
  })
  test('rejects other users and missing hash', () => {
    expect(validateInitData(sign(fields(7)), TOKEN, 42, 1100)).toEqual({ ok: false, reason: 'user not allowed' })
    expect(validateInitData('auth_date=1', TOKEN, 42, 1100)).toEqual({ ok: false, reason: 'missing hash' })
  })
})
```

`test/daemon/http/api.test.ts`:
```ts
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandler } from '../../../src/daemon/http/api'
import { SessionRegistry } from '../../../src/daemon/registry'
import type { Ack, Command } from '../../../src/protocol/messages'
import { sign } from './sign'

const TOKEN = '123:abc'
const goodInit = sign({ auth_date: '1000', user: JSON.stringify({ id: 42 }) })

function setup() {
  const staticDir = mkdtempSync(join(tmpdir(), 'romp-static-'))
  writeFileSync(join(staticDir, 'index.html'), '<html>app</html>')
  writeFileSync(join(staticDir, 'app.js'), 'console.log(1)')
  writeFileSync(join(staticDir, 'style.css'), 'body{}')
  const registry = new SessionRegistry(() => 5)
  registry.connect({ sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'a/opus', thinking: 'high' })
  registry.applyEvent('s1', { kind: 'assistant_message', text: 'key sk-ant-api03-abcdefghijklmnopqrstu' })
  registry.addRequest('s1', 'q1', { kind: 'ask', html: '<form><label>Name <input name="n"></label></form>' })
  const commands: [string, Command][] = []
  const handler = createHandler({
    registry, botToken: TOKEN, allowedUserId: 42, staticDir, menuTarget: () => 's1', nowSec: () => 1100,
    sendCommand: async (id, c): Promise<Ack> => { commands.push([id, c]); return { ok: true } },
  })
  const req = (path: string, init: RequestInit & { auth?: string } = {}) =>
    handler(new Request(`http://localhost${path}`, { ...init, headers: { 'content-type': 'application/json', 'x-telegram-init-data': init.auth ?? goodInit } }))
  return { req, commands }
}

describe('Mini App API', () => {
  test('serves static files without auth and 404s others', async () => {
    const { req } = setup()
    expect(await (await req('/', { auth: '' })).text()).toBe('<html>app</html>')
    expect((await req('/app.js', { auth: '' })).headers.get('content-type')).toContain('javascript')
    expect((await req('/../secret', { auth: '' })).status).toBe(404)
  })

  test('rejects API calls without valid initData', async () => {
    const { req } = setup()
    const res = await req('/api/sessions', { auth: 'hash=x' })
    expect(res.status).toBe(401)
  })

  test('lists sessions with target and status', async () => {
    const { req } = setup()
    const body = await (await req('/api/sessions')).json()
    expect(body.target).toBe('s1')
    expect(body.sessions).toMatchObject([{ sessionId: 's1', project: 'jange', status: 'waiting', model: 'a/opus' }])
  })

  test('session detail redacts timeline and parses ask forms', async () => {
    const { req } = setup()
    const body = await (await req('/api/sessions/s1')).json()
    expect(body.timeline[0].text).toBe('key [redacted]')
    expect(body.requests[0]).toMatchObject({ requestId: 'q1', kind: 'ask', form: { fields: [{ name: 'n', label: 'Name' }] } })
    expect((await req('/api/sessions/nope')).status).toBe(404)
  })

  test('forwards whitelisted commands and rejects unknown kinds', async () => {
    const { req, commands } = setup()
    const ok = await req('/api/sessions/s1/command', { method: 'POST', body: JSON.stringify({ command: { kind: 'abort' } }) })
    expect(await ok.json()).toEqual({ ok: true })
    const bad = await req('/api/sessions/s1/command', { method: 'POST', body: JSON.stringify({ command: { kind: 'rm_rf' } }) })
    expect(bad.status).toBe(400)
    expect(commands).toEqual([['s1', { kind: 'abort' }]])
  })

  test('ask answers are formatted server-side', async () => {
    const { req, commands } = setup()
    await req('/api/sessions/s1/ask/q1', { method: 'POST', body: JSON.stringify({ values: { n: 'Ada' } }) })
    expect(commands).toEqual([['s1', { kind: 'answer_ask', requestId: 'q1', answer: 'User answers: {"n":"Ada"}' }]])
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `bun test test/daemon/http`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement** `src/daemon/http/initData.ts`

```ts
import { createHmac, timingSafeEqual } from 'node:crypto'

export type InitDataResult = { ok: true; userId: number } | { ok: false; reason: string }

export function validateInitData(
  initData: string,
  botToken: string,
  allowedUserId: number,
  nowSec: number = Math.floor(Date.now() / 1000),
  maxAgeSec = 86_400,
): InitDataResult {
  const params = new URLSearchParams(initData)
  const hash = params.get('hash')
  if (!hash) return { ok: false, reason: 'missing hash' }
  params.delete('hash')
  const dataCheck = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const expected = createHmac('sha256', secret).update(dataCheck).digest('hex')
  if (expected.length !== hash.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(hash))) {
    return { ok: false, reason: 'bad signature' }
  }
  const authDate = Number(params.get('auth_date'))
  if (!Number.isFinite(authDate) || nowSec - authDate > maxAgeSec) return { ok: false, reason: 'expired' }
  let userId: number
  try {
    userId = Number((JSON.parse(params.get('user') ?? '{}') as { id?: unknown }).id)
  } catch {
    return { ok: false, reason: 'bad user' }
  }
  if (userId !== allowedUserId) return { ok: false, reason: 'user not allowed' }
  return { ok: true, userId }
}
```

`src/daemon/http/api.ts`:
```ts
import { basename, join } from 'node:path'
import { formatAskAnswer, parseAskForm, type AskValues } from '../../protocol/askForm'
import { COMMAND_KINDS, type Ack, type Command } from '../../protocol/messages'
import { statusOf, type SessionRecord, type SessionRegistry } from '../registry'
import { redact } from '../telegram/format'
import { validateInitData } from './initData'

export interface ApiDeps {
  registry: SessionRegistry
  sendCommand(sessionId: string, command: Command): Promise<Ack>
  botToken: string
  allowedUserId: number
  menuTarget(): string | null
  staticDir: string
  nowSec?: () => number
}

const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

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
    lastActivity: r.lastActivity,
    currentTool: r.currentTool ? redact(r.currentTool) : null,
    runStartedAt: r.runStartedAt,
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
    timeline: r.timeline.map(t => ({ ...t, text: redact(t.text) })),
    todos: r.todos,
    approvals: [...r.approvals.entries()].map(([toolCallId, toolName]) => ({ toolCallId, toolName })),
    requests,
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
    const m = path.match(/^\/api\/sessions\/([^/]+)(?:\/(command|ask)(?:\/([^/]+))?)?$/)
    if (!m) return json({ error: 'not found' }, 404)
    const sessionId = decodeURIComponent(m[1]!)
    const rec = deps.registry.get(sessionId)
    if (!rec) return json({ error: 'unknown session' }, 404)

    if (req.method === 'GET' && !m[2]) return json(await detail(rec))
    if (req.method === 'POST' && m[2] === 'command') {
      const body = (await req.json().catch(() => null)) as { command?: { kind?: unknown } } | null
      const kind = body?.command?.kind
      if (typeof kind !== 'string' || !COMMAND_KINDS.has(kind)) return json({ error: 'invalid command' }, 400)
      return json(await deps.sendCommand(sessionId, body!.command as Command))
    }
    if (req.method === 'POST' && m[2] === 'ask' && m[3]) {
      const body = (await req.json().catch(() => null)) as { values?: AskValues } | null
      if (!body?.values || typeof body.values !== 'object') return json({ error: 'invalid values' }, 400)
      return json(await deps.sendCommand(sessionId, { kind: 'answer_ask', requestId: decodeURIComponent(m[3]), answer: formatAskAnswer(body.values) }))
    }
    return json({ error: 'not found' }, 404)
  }
}
```

- [ ] **Step 4: Run tests**

Run: `bun test test/daemon/http && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Wire into** `src/daemon/main.ts`

Add import:
```ts
import { createHandler } from './http/api'
```

Replace the line `void menuTarget` with:
```ts
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: config.httpPort,
    fetch: createHandler({
      registry,
      sendCommand: (id, c) => hub!.sendCommand(id, c),
      botToken: config.botToken,
      allowedUserId: config.allowedUserId,
      menuTarget: () => menuTarget,
      staticDir: join(import.meta.dir, '..', 'miniapp'),
    }),
  })
  log(`mini app on http://127.0.0.1:${http.port}`)
```

and add `http.stop(true)` inside `shutdown` before `process.exit(0)`.

- [ ] **Step 6: Commit**

```bash
git add src/daemon/http src/daemon/main.ts test/daemon/http
git commit -m "feat: Mini App HTTP API with Telegram initData auth"
```

---

### Task 10: Tunnel watcher and menu button

**Files:**
- Create: `src/daemon/tunnel.ts`
- Modify: `src/daemon/main.ts`
- Test: `test/daemon/tunnel.test.ts`

**Interfaces:**
- Consumes: `BotApi` (Task 6).
- Produces: `interface TunnelProbe { hostname: string | null; ready: number }`, `probeTunnel(metricsPort): Promise<TunnelProbe>`, `tunnelCommand(httpPort, metricsPort): string`, `setMenuButton(api, chatId, url): Promise<void>`, `watchTunnel(opts: { metricsPort; onUrl(url): Promise<void> | void; log?; probe?; checkEveryMs?; searchEveryMs?; retryMaxMs? }): { stop(): void; currentUrl(): string | null }`.

- [ ] **Step 1: Write the failing test** `test/daemon/tunnel.test.ts`

```ts
import { expect, test } from 'bun:test'
import { setMenuButton, tunnelCommand, watchTunnel, type TunnelProbe } from '../../src/daemon/tunnel'
import type { BotApi } from '../../src/daemon/telegram/api'

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!cond()) { if (Date.now() > end) throw new Error('timeout'); await Bun.sleep(5) }
}

test('reports a live tunnel once, then follows a hostname change', async () => {
  const probes: TunnelProbe[] = [
    { hostname: null, ready: 0 },
    { hostname: 'a.trycloudflare.com', ready: 0 },
    { hostname: 'a.trycloudflare.com', ready: 4 },
    { hostname: 'a.trycloudflare.com', ready: 4 },
    { hostname: 'b.trycloudflare.com', ready: 4 },
  ]
  const urls: string[] = []
  const w = watchTunnel({
    metricsPort: 1, onUrl: u => { urls.push(u) }, log: () => {},
    probe: async () => probes.shift() ?? { hostname: 'b.trycloudflare.com', ready: 4 },
    checkEveryMs: 5, searchEveryMs: 5,
  })
  await until(() => urls.length === 2)
  w.stop()
  expect(urls).toEqual(['https://a.trycloudflare.com/', 'https://b.trycloudflare.com/'])
  expect(w.currentUrl()).toBe('https://b.trycloudflare.com/')
})

test('retries onUrl failures until accepted', async () => {
  let attempts = 0
  const w = watchTunnel({
    metricsPort: 1, log: () => {},
    onUrl: () => { attempts++; if (attempts < 3) throw new Error('telegram down') },
    probe: async () => ({ hostname: 'c.trycloudflare.com', ready: 1 }),
    checkEveryMs: 1000, searchEveryMs: 1000, retryMaxMs: 5,
  })
  await until(() => attempts === 3)
  w.stop()
})

test('menu button is set for the chat and as the default', async () => {
  const calls: unknown[] = []
  const api = { call: async (m: string, p: unknown) => { calls.push([m, p]); return true } } as unknown as BotApi
  await setMenuButton(api, 42, 'https://x/')
  const menu_button = { type: 'web_app', text: 'OMP', web_app: { url: 'https://x/' } }
  expect(calls).toEqual([['setChatMenuButton', { chat_id: 42, menu_button }], ['setChatMenuButton', { menu_button }]])
})

test('tunnel command matches the documented one', () => {
  expect(tunnelCommand(4122, 4123)).toBe('cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:4123 --url http://127.0.0.1:4122')
})
```

- [ ] **Step 2: Run to verify failure**

Run: `bun test test/daemon/tunnel.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement** `src/daemon/tunnel.ts` (ported from `../iapply/src/mastra/board/tunnel.ts`)

```ts
import type { BotApi } from './telegram/api'

export interface TunnelProbe {
  /** Quick-tunnel hostname from cloudflared's metrics server; null when nothing answers on the port. */
  hostname: string | null
  /** Live edge connections; 0 after a network change leaves the process up but disconnected. */
  ready: number
}

export async function probeTunnel(metricsPort: number): Promise<TunnelProbe> {
  const get = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${metricsPort}${path}`, { signal: AbortSignal.timeout(5_000) })
    return (await res.json()) as Record<string, unknown>
  }
  try {
    const [quick, ready] = await Promise.all([get('/quicktunnel'), get('/ready')])
    const hostname = typeof quick.hostname === 'string' && quick.hostname ? quick.hostname : null
    return { hostname, ready: Number(ready.readyConnections ?? 0) }
  } catch {
    return { hostname: null, ready: 0 }
  }
}

/** HTTP/2 because QUIC hangs behind the Mac's VPN. */
export function tunnelCommand(httpPort: number, metricsPort: number): string {
  return `cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:${metricsPort} --url http://127.0.0.1:${httpPort}`
}

/** Per-chat button applies immediately; the bot-wide default takes about a minute to reach clients. */
export async function setMenuButton(api: BotApi, chatId: number, url: string): Promise<void> {
  const menu_button = { type: 'web_app', text: 'OMP', web_app: { url } }
  await api.call('setChatMenuButton', { chat_id: chatId, menu_button })
  await api.call('setChatMenuButton', { menu_button })
}

export interface TunnelWatchOptions {
  metricsPort: number
  onUrl: (url: string) => void | Promise<void>
  log?: (m: string) => void
  probe?: (metricsPort: number) => Promise<TunnelProbe>
  checkEveryMs?: number
  searchEveryMs?: number
  retryMaxMs?: number
}

export function watchTunnel(opts: TunnelWatchOptions) {
  const log = opts.log ?? ((m: string) => console.log(`[tunnel] ${m}`))
  const probe = opts.probe ?? probeTunnel
  const checkEvery = opts.checkEveryMs ?? 20_000
  const searchEvery = opts.searchEveryMs ?? 5_000
  const retryMax = opts.retryMaxMs ?? 120_000
  let stopped = false
  let host: string | null = null
  let reportedMissing = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const urlOf = (h: string) => `https://${h}/`

  const deliver = async (found: string) => {
    for (let wait = Math.min(10_000, retryMax); !stopped && host === found; wait = Math.min(wait * 2, retryMax)) {
      try {
        await opts.onUrl(urlOf(found))
        return
      } catch (err) {
        log(`menu button update failed (${err instanceof Error ? err.message : String(err)}); retrying in ${wait / 1000}s`)
        await Bun.sleep(wait)
      }
    }
  }

  const tick = async () => {
    if (stopped) return
    const p = await probe(opts.metricsPort)
    const live = p.hostname && p.ready > 0 ? p.hostname : null
    if (live && live !== host) {
      log(`tunnel found: ${urlOf(live)}`)
      host = live
      reportedMissing = false
      void deliver(live)
    } else if (!live && !reportedMissing) {
      log(`no live tunnel on metrics port ${opts.metricsPort}; the Mini App is only on localhost until you start cloudflared`)
      reportedMissing = true
    }
    if (!stopped) timer = setTimeout(() => void tick(), live ? checkEvery : searchEvery)
  }
  void tick()

  return {
    stop() {
      stopped = true
      clearTimeout(timer)
    },
    currentUrl: () => (host ? urlOf(host) : null),
  }
}
```

- [ ] **Step 4: Run tests**

Run: `bun test test/daemon/tunnel.test.ts && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Wire into** `src/daemon/main.ts`

Add import:
```ts
import { setMenuButton, tunnelCommand, watchTunnel } from './tunnel'
```

After the HTTP server starts, add:
```ts
  const tunnel = watchTunnel({
    metricsPort: config.metricsPort,
    onUrl: url => setMenuButton(api, config.allowedUserId, url),
    log,
  })
  log(`tunnel command: ${tunnelCommand(config.httpPort, config.metricsPort)}`)
```

and add `tunnel.stop()` inside `shutdown`.

- [ ] **Step 6: Commit**

```bash
git add src/daemon/tunnel.ts src/daemon/main.ts test/daemon/tunnel.test.ts
git commit -m "feat: quick-tunnel watcher pointing the bot menu button at the Mini App"
```

---

### Task 11: Mini App UI

**Files:**
- Create: `src/miniapp/index.html`, `src/miniapp/style.css`, `src/miniapp/app.js`

**Interfaces:**
- Consumes: HTTP API from Task 9 (`/api/sessions`, `/api/sessions/:id`, `/api/sessions/:id/command`, `/api/sessions/:id/ask/:requestId`), header `x-telegram-init-data`.

The UI builds every node with `document.createElement` / `textContent`; it never assigns server data to `innerHTML`. Ask forms are rendered from the parsed field model, not the agent's raw HTML.

- [ ] **Step 1: Create** `src/miniapp/index.html`

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>OMP Remote</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <div id="app"></div>
  <div id="toast" hidden></div>
  <script src="/app.js"></script>
</body>
</html>
```

- [ ] **Step 2: Create** `src/miniapp/style.css`

```css
:root {
  --bg: var(--tg-theme-bg-color, #fff);
  --fg: var(--tg-theme-text-color, #111);
  --hint: var(--tg-theme-hint-color, #888);
  --link: var(--tg-theme-link-color, #2a7ae2);
  --btn: var(--tg-theme-button-color, #2a7ae2);
  --btn-fg: var(--tg-theme-button-text-color, #fff);
  --card: var(--tg-theme-secondary-bg-color, #f2f2f5);
  --danger: var(--tg-theme-destructive-text-color, #d33);
}
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.4 -apple-system, system-ui, sans-serif; background: var(--bg); color: var(--fg); }
header { position: sticky; top: 0; background: var(--bg); padding: 10px 12px; display: flex; gap: 8px; align-items: center; border-bottom: 1px solid var(--card); z-index: 2; }
header h1 { font-size: 16px; margin: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muted { color: var(--hint); font-size: 13px; }
.card { background: var(--card); border-radius: 12px; padding: 10px 12px; margin: 8px 12px; }
.session { cursor: pointer; }
.row { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
.tabs { display: flex; gap: 4px; padding: 6px 12px; }
.tabs button { flex: 1; }
button { background: var(--card); color: var(--fg); border: 0; border-radius: 10px; padding: 8px 10px; font: inherit; }
button.primary { background: var(--btn); color: var(--btn-fg); }
button.danger { color: var(--danger); }
button.active { background: var(--btn); color: var(--btn-fg); }
.timeline { padding-bottom: 90px; }
.item { margin: 6px 12px; padding: 8px 10px; border-radius: 10px; white-space: pre-wrap; word-break: break-word; }
.item.user { background: var(--btn); color: var(--btn-fg); margin-left: 40px; }
.item.assistant { background: var(--card); margin-right: 20px; }
.item.tool { font-family: ui-monospace, monospace; font-size: 12px; color: var(--hint); padding: 2px 10px; }
.item.notice { font-size: 13px; color: var(--hint); text-align: center; }
.item.error { color: var(--danger); }
.composer { position: fixed; bottom: 0; left: 0; right: 0; display: flex; gap: 6px; padding: 8px 10px calc(8px + env(safe-area-inset-bottom)); background: var(--bg); border-top: 1px solid var(--card); }
.composer textarea { flex: 1; resize: none; border-radius: 10px; border: 1px solid var(--card); background: var(--card); color: var(--fg); padding: 8px; font: inherit; min-height: 38px; max-height: 120px; }
.banner { border: 2px solid var(--btn); }
.field { margin: 8px 0; }
.field label { display: block; margin: 4px 0; }
.field input[type=text], .field input[type=number], .field textarea, .field select { width: 100%; padding: 6px; border-radius: 8px; border: 1px solid var(--hint); background: var(--bg); color: var(--fg); font: inherit; }
.bar { height: 6px; background: var(--bg); border-radius: 3px; overflow: hidden; margin-top: 4px; }
.bar > div { height: 100%; background: var(--btn); }
.sheet { position: fixed; inset: 0; background: rgba(0,0,0,.35); display: flex; align-items: flex-end; z-index: 5; }
.sheet > div { background: var(--bg); width: 100%; max-height: 80vh; overflow: auto; border-radius: 16px 16px 0 0; padding: 12px 12px calc(12px + env(safe-area-inset-bottom)); }
.sheet h3 { margin: 12px 0 6px; font-size: 14px; color: var(--hint); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
pre.plan { white-space: pre-wrap; font-size: 13px; max-height: 40vh; overflow: auto; }
#toast { position: fixed; top: 10px; left: 50%; transform: translateX(-50%); background: var(--fg); color: var(--bg); padding: 8px 14px; border-radius: 10px; z-index: 9; }
```

- [ ] **Step 3: Create** `src/miniapp/app.js`

```js
'use strict'
const tg = window.Telegram && window.Telegram.WebApp
if (tg) { tg.ready(); tg.expand() }
const initData = (tg && tg.initData) || ''
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
const DOT = { working: '🟢', idle: '⚪', waiting: '❓', offline: '⚫' }

const state = { view: 'list', sessionId: null, tab: 'chat', sessions: [], detail: null, sheet: false, models: null, error: null, targetApplied: false }

function h(tag, attrs, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'class') el.className = v
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)))
  return el
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-telegram-init-data': initData },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || res.statusText)
  return data
}

function toast(text) {
  const t = document.getElementById('toast')
  t.textContent = text
  t.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => { t.hidden = true }, 2500)
}

async function command(cmd, okText) {
  try {
    const ack = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/command`, { command: cmd })
    toast(ack.ok ? (okText || '✓') : `✗ ${ack.error || 'failed'}`)
    if (tg && tg.HapticFeedback) tg.HapticFeedback.notificationOccurred(ack.ok ? 'success' : 'error')
    await refresh()
    return ack
  } catch (e) { toast(`✗ ${e.message}`) }
}

const fmtCost = usd => `$${(usd || 0).toFixed(2)}`
const ago = ms => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago` }

function viewList() {
  return [
    h('header', {}, h('h1', {}, 'OMP sessions')),
    state.sessions.length === 0 ? h('p', { class: 'card muted' }, 'No remote sessions. Run /remote on in an OMP session.') : null,
    ...state.sessions.map(s => h('div', { class: 'card session', onclick: () => open(s.sessionId) },
      h('div', { class: 'row' }, h('b', {}, `${DOT[s.status] || ''} ${s.title}`), h('span', { class: 'muted' }, ago(s.lastActivity))),
      h('div', { class: 'muted' }, `${s.project} · ${s.model}`),
      h('div', { class: 'muted' }, `${fmtCost(s.costUsd)}${s.contextPercent == null ? '' : ` · ctx ${Math.round(s.contextPercent)}%`}${s.currentTool ? ` · 🔧 ${s.currentTool}` : ''}`),
    )),
  ]
}

function viewRequest(d) {
  const out = []
  for (const a of d.approvals) out.push(h('div', { class: 'card banner' }, `⏸ waiting for approval on Mac · ${a.toolName}`, h('div', {}, h('button', { class: 'danger', onclick: () => command({ kind: 'abort' }, '⏹ stopped') }, 'Stop'))))
  for (const r of d.requests) {
    if (r.kind === 'plan') {
      out.push(h('div', { class: 'card banner' }, h('b', {}, `📋 ${r.title}`), h('pre', { class: 'plan' }, r.planContent),
        h('div', { class: 'chips' }, ...r.choices.map(c => h('button', {
          class: c.id === 'execute' ? 'primary' : '',
          onclick: async () => {
            let feedback
            if (c.id === 'refine') { feedback = prompt('Feedback for the plan'); if (!feedback) return }
            await command({ kind: 'resolve_plan', requestId: r.requestId, choice: c.id, feedback }, '✓ sent')
          },
        }, c.label)))))
      continue
    }
    const form = h('form', { onsubmit: async e => {
      e.preventDefault()
      const values = {}
      for (const f of r.form.fields) {
        if (f.kind === 'checkbox') values[f.name] = [...form.querySelectorAll(`input[name="${CSS.escape(f.name)}"]:checked`)].map(i => i.value)
        else if (f.kind === 'radio') { const c = form.querySelector(`input[name="${CSS.escape(f.name)}"]:checked`); values[f.name] = c ? c.value : '' }
        else values[f.name] = form.elements[f.name].value
      }
      try {
        const ack = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/ask/${encodeURIComponent(r.requestId)}`, { values })
        toast(ack.ok ? '✓ answered' : `✗ ${ack.error}`)
        await refresh()
      } catch (err) { toast(`✗ ${err.message}`) }
    } },
      ...r.form.intro.map(p => h('p', {}, p)),
      ...r.form.fields.map(f => h('div', { class: 'field' }, h('b', {}, f.label), fieldInput(f))),
      h('button', { class: 'primary', type: 'submit' }, 'Send answer'))
    out.push(h('div', { class: 'card banner' }, h('b', {}, '❓ The agent asks'), form))
  }
  return out
}

function fieldInput(f) {
  if (f.kind === 'radio' || f.kind === 'checkbox') {
    return f.options.map(o => h('label', {}, h('input', { type: f.kind, name: f.name, value: o.value, checked: o.checked, required: f.kind === 'radio' && f.required }), ' ', o.label))
  }
  if (f.kind === 'select') return h('select', { name: f.name, required: f.required }, ...f.options.map(o => h('option', { value: o.value, selected: o.checked }, o.label)))
  if (f.kind === 'textarea') return h('textarea', { name: f.name, rows: 3, required: f.required })
  return h('input', { type: f.kind === 'number' ? 'number' : 'text', name: f.name, value: f.value, required: f.required })
}

function viewSession() {
  const d = state.detail
  if (!d) return [h('header', {}, h('button', { onclick: back }, '‹'), h('h1', {}, 'Loading…'))]
  const header = h('header', {},
    h('button', { onclick: back }, '‹'),
    h('h1', {}, `${DOT[d.status] || ''} ${d.title}`),
    h('button', { onclick: () => { state.sheet = true; render() } }, '⚙︎'))
  const tabs = h('div', { class: 'tabs' }, ...['chat', 'activity', 'info'].map(t => h('button', { class: state.tab === t ? 'active' : '', onclick: () => { state.tab = t; render() } }, t[0].toUpperCase() + t.slice(1))))
  let body
  if (state.tab === 'chat') {
    body = h('div', { class: 'timeline' },
      ...d.timeline.map(i => h('div', { class: `item ${i.kind}${i.isError ? ' error' : ''}` }, i.text)),
      d.status === 'working' ? h('div', { class: 'item notice' }, `⏳ working${d.currentTool ? ` · 🔧 ${d.currentTool}` : ''}`) : null)
  } else if (state.tab === 'activity') {
    const tasks = d.todos.flatMap(p => p.tasks.map(t => ({ ...t, phase: p.name })))
    body = h('div', {},
      h('div', { class: 'card' }, h('b', {}, 'Current tool'), h('div', { class: 'muted' }, d.currentTool || '—')),
      h('div', { class: 'card' }, h('b', {}, `Todos ${tasks.filter(t => t.status === 'completed').length}/${tasks.length}`),
        ...tasks.map(t => h('div', {}, `${t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '▶' : '☐'} ${t.content}`))))
  } else {
    body = h('div', { class: 'card' },
      h('div', {}, `Model: ${d.model}`), h('div', {}, `Thinking: ${d.thinking}`), h('div', {}, `Modes: ${d.modes}`),
      h('div', {}, `Cost: ${fmtCost(d.costUsd)}`), h('div', { class: 'muted' }, d.cwd),
      d.contextPercent == null ? null : h('div', {}, `Context ${Math.round(d.contextPercent)}%`, h('div', { class: 'bar' }, h('div', { style: `width:${Math.min(100, d.contextPercent)}%` }))))
  }
  const input = h('textarea', { placeholder: d.status === 'offline' ? 'Session offline' : (d.status === 'working' ? 'Steer the running turn…' : 'Prompt…'), disabled: d.status === 'offline' })
  const composer = h('div', { class: 'composer' }, input, h('button', { class: 'primary', disabled: d.status === 'offline', onclick: async () => {
    const text = input.value.trim()
    if (!text) return
    input.value = ''
    await command({ kind: 'prompt', text }, d.status === 'working' ? '↪ steered' : '▶ sent')
  } }, 'Send'))
  return [header, ...viewRequest(d), tabs, body, composer, state.sheet ? viewSheet(d) : null]
}

function viewSheet(d) {
  const close = () => { state.sheet = false; render() }
  if (!state.models) api(`/api/sessions/${encodeURIComponent(state.sessionId)}/command`, { command: { kind: 'list_models' } })
    .then(a => { state.models = a.ok ? a.data.models : []; render() }).catch(() => { state.models = [] })
  const planOn = d.modes.split(',').includes('plan')
  return h('div', { class: 'sheet', onclick: e => { if (e.target === e.currentTarget) close() } }, h('div', {},
    h('h3', {}, 'Model'),
    state.models ? h('select', { onchange: e => command({ kind: 'set_model', spec: e.target.value }) },
      ...state.models.map(m => h('option', { value: m, selected: m === d.model }, m))) : h('div', { class: 'muted' }, 'loading…'),
    h('h3', {}, 'Thinking'),
    h('div', { class: 'chips' }, ...THINKING.map(l => h('button', { class: l === d.thinking ? 'active' : '', onclick: () => command({ kind: 'set_thinking', level: l }) }, l))),
    h('h3', {}, 'Modes'),
    h('div', { class: 'chips' },
      h('button', { class: planOn ? 'active' : '', onclick: () => command({ kind: 'mode', request: { mode: 'plan', action: planOn ? 'exit' : 'enter' } }) }, 'Plan'),
      h('button', { onclick: () => { const o = prompt('Goal objective'); if (o) command({ kind: 'mode', request: { mode: 'goal', action: 'enter', objective: o } }) } }, 'Goal…'),
      h('button', { onclick: () => command({ kind: 'mode', request: { mode: 'goal', action: 'pause' } }) }, 'Pause goal'),
      h('button', { onclick: () => command({ kind: 'mode', request: { mode: 'goal', action: 'drop' } }) }, 'Drop goal')),
    h('h3', {}, 'Session'),
    h('div', { class: 'chips' },
      h('button', { onclick: () => { const f = prompt('Compact focus (optional)') ?? null; if (f !== null) command(f ? { kind: 'compact', focus: f } : { kind: 'compact' }, '🗜 compacting…') } }, 'Compact'),
      h('button', { class: 'danger', onclick: () => command({ kind: 'abort' }, '⏹ stopped') }, 'Stop'),
      h('button', { class: 'danger', onclick: () => { if (confirm('Turn remote off for this session?')) command({ kind: 'remote_off' }, '📴 remote off').then(back) } }, 'Remote off')),
    h('div', { style: 'margin-top:12px' }, h('button', { onclick: close }, 'Close'))))
}

function render() {
  const app = document.getElementById('app')
  const nodes = state.error ? [h('p', { class: 'card' }, `⚠️ ${state.error}`)] : state.view === 'list' ? viewList() : viewSession()
  app.replaceChildren(...nodes.filter(Boolean))
  if (tg && tg.BackButton) { if (state.view === 'session') tg.BackButton.show(); else tg.BackButton.hide() }
}

async function refresh() {
  try {
    if (state.view === 'list') {
      const r = await api('/api/sessions')
      state.sessions = r.sessions
      if (!state.targetApplied && r.target && r.sessions.some(s => s.sessionId === r.target)) {
        state.targetApplied = true
        return open(r.target)
      }
      state.targetApplied = true
    } else {
      state.detail = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}`)
    }
    state.error = null
  } catch (e) { state.error = e.message }
  if (!state.sheet || state.view !== 'session') render()
}

function open(id) { state.view = 'session'; state.sessionId = id; state.detail = null; state.models = null; state.tab = 'chat'; render(); return refresh() }
function back() { state.view = 'list'; state.sessionId = null; state.detail = null; state.sheet = false; render(); return refresh() }

if (tg && tg.BackButton) tg.BackButton.onClick(back)
setInterval(() => { if (document.visibilityState === 'visible') refresh() }, 2500)
render()
refresh()
```

- [ ] **Step 4: Local render check with a fake session**

Run the HTTP handler against a seeded registry (throwaway script; delete afterwards), sign `initData` locally, and open the app in a browser with a stub `Telegram.WebApp`:

```bash
cat > /tmp/romp-ui.ts <<'EOF'
import { createHmac } from 'node:crypto'
import { join } from 'node:path'
import { createHandler } from '/ABS_REPO/src/daemon/http/api'
import { SessionRegistry } from '/ABS_REPO/src/daemon/registry'
const TOKEN = '1:x'
const r = new SessionRegistry()
r.connect({ sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'anthropic/opus', thinking: 'high' })
r.applyEvent('s1', { kind: 'user_message', text: 'fix the test' })
r.applyEvent('s1', { kind: 'assistant_message', text: 'Fixed it.' })
r.addRequest('s1', 'q1', { kind: 'ask', html: '<form><fieldset><legend>Store</legend><label><input type="radio" name="s" value="redis"> Redis</label><label><input type="radio" name="s" value="pg"> Postgres</label></fieldset></form>' })
const fields = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 42 }) }
const check = Object.keys(fields).sort().map(k => `${k}=${(fields as any)[k]}`).join('\n')
const hash = createHmac('sha256', createHmac('sha256', 'WebAppData').update(TOKEN).digest()).update(check).digest('hex')
const initData = new URLSearchParams({ ...fields, hash }).toString()
const handler = createHandler({ registry: r, botToken: TOKEN, allowedUserId: 42, staticDir: '/ABS_REPO/src/miniapp', menuTarget: () => null, sendCommand: async () => ({ ok: true, data: { models: ['anthropic/opus', 'anthropic/haiku'] } }) })
Bun.serve({ port: 4199, hostname: '127.0.0.1', fetch: async req => {
  const res = await handler(req)
  if (new URL(req.url).pathname !== '/') return res
  const html = (await res.text()).replace('<script src="https://telegram.org/js/telegram-web-app.js"></script>', `<script>window.Telegram={WebApp:{initData:${JSON.stringify(initData)},ready(){},expand(){}}}</script>`)
  return new Response(html, { headers: { 'content-type': 'text/html' } })
} })
console.log('open http://127.0.0.1:4199/')
EOF
sed -i '' "s#/ABS_REPO#$PWD#g" /tmp/romp-ui.ts && bun run /tmp/romp-ui.ts
```

Open `http://127.0.0.1:4199/` in a browser at a 390×844 viewport. Expected: the session list shows `❓ jange`; tapping it shows the ask banner with Redis/Postgres radios, the chat timeline with both messages, a working ⚙︎ sheet listing two models. Stop the script and `rm /tmp/romp-ui.ts`.

- [ ] **Step 5: Commit**

```bash
git add src/miniapp
git commit -m "feat: Telegram Mini App for sessions, transcript, controls, and ask forms"
```

---

### Task 12: Subagent roster and loop mode

**Files:**
- Modify: `src/protocol/messages.ts`, `src/extension/controller.ts`, `src/extension/omp-types.ts`, `src/extension/index.ts`, `src/daemon/registry.ts`, `src/daemon/telegram/format.ts`, `src/daemon/telegram/front.ts`, `src/daemon/http/api.ts`, `src/daemon/main.ts`, `src/miniapp/app.js`
- Test: `test/extension/subagents.test.ts`, `test/daemon/subagents.test.ts`; append to `test/daemon/telegram/front.test.ts` and `test/daemon/http/api.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `interface SubagentInfo { id: string; name: string; parentId: string | null; model: string; status: 'running' | 'done' | 'failed'; activity: string; startedAt: number; endedAt: number | null }`
  - new `SessionEvent` kinds: `{ kind: 'subagent'; agent: SubagentInfo }`, `{ kind: 'subagent_message'; id: string; text: string }`
  - `RemoteController.onSubagentStart(agent: { id: string; name: string; parentId?: string }, model: string)`, `onSubagentTool(id, toolName, input)`, `onSubagentTurnEnd(id, message)`, `onSubagentEnd(id, messages)`
  - `type SubagentView = SubagentInfo & { timeline: string[] }`; `SessionRecord.subagents: Map<string, SubagentView>` (timeline capped at 50, cleared on reconnect)
  - `SessionDetail.subagents: SubagentView[]` (timeline redacted)
  - Telegram `/loop [prompt]` → `mode {mode:'loop', action:'enter', prompt?}`; `/loop off` → `mode {mode:'loop', action:'exit'}` (request shapes from the OMP docs: `{ mode: "loop", action: "enter", prompt?, limit?, condition? }`, `{ mode: "loop", action: "exit" }`)

Spike facts this task relies on: subagent sessions run the same extension factory and fire `session_start`, `agent_start`, `agent_end` (and the tool/turn events) with `ctx.agent = { kind: "sub", id, name, parentId }` and their own `ctx.model`. Advisor activity arrives with `ctx.agent.id === "advisor"` and is excluded.

- [ ] **Step 1: Write failing tests**

`test/extension/subagents.test.ts`:
```ts
import { expect, test } from 'bun:test'
import { RemoteController, type Host } from '../../src/extension/controller'
import type { ExtToDaemon } from '../../src/protocol/messages'

const host = {
  sessionInfo: () => ({ sessionId: 's', title: 't', cwd: '/', model: 'm', thinking: 'h' }),
  modes: () => 'none',
  contextPercent: () => null,
} as unknown as Host

const base = { id: 'Grass', name: 'task', parentId: 'Main', model: 'openai/gpt', startedAt: 100 }

test('tracks a subagent from start through tools, messages and end', () => {
  const sent: ExtToDaemon[] = []
  let now = 100
  const c = new RemoteController(host, m => { sent.push(m) }, () => now)
  c.onSubagentStart({ id: 'Grass', name: 'task', parentId: 'Main' }, 'openai/gpt')
  c.onSubagentTool('Grass', 'bash', { command: 'echo hi' })
  c.onSubagentTurnEnd('Grass', { role: 'assistant', content: [{ type: 'text', text: 'hi' }] })
  now = 300
  c.onSubagentEnd('Grass', [{ role: 'assistant', content: [{ type: 'text', text: 'hi' }] }])
  expect(sent.flatMap(m => (m.type === 'event' ? [m.event] : []))).toEqual([
    { kind: 'subagent', agent: { ...base, status: 'running', activity: '', endedAt: null } },
    { kind: 'subagent', agent: { ...base, status: 'running', activity: 'bash echo hi', endedAt: null } },
    { kind: 'subagent_message', id: 'Grass', text: 'hi' },
    { kind: 'subagent', agent: { ...base, status: 'done', activity: '', endedAt: 300 } },
  ])
})

test('an errored subagent ends as failed; unknown ids are ignored', () => {
  const sent: ExtToDaemon[] = []
  const c = new RemoteController(host, m => { sent.push(m) })
  c.onSubagentTool('nope', 'bash', {})
  c.onSubagentStart({ id: 'A', name: 'task' }, 'm')
  c.onSubagentEnd('A', [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'x' }])
  expect(sent).toHaveLength(2)
  const last = sent.at(-1)
  expect(last?.type === 'event' && last.event.kind === 'subagent' ? last.event.agent : null).toMatchObject({ id: 'A', parentId: null, status: 'failed' })
})
```

`test/daemon/subagents.test.ts`:
```ts
import { expect, test } from 'bun:test'
import { SessionRegistry } from '../../src/daemon/registry'
import { statusText } from '../../src/daemon/telegram/format'
import type { SubagentInfo } from '../../src/protocol/messages'

const info = { sessionId: 's1', title: 't', cwd: '/c', model: 'm', thinking: 'h' }
const agent = (id: string, status: SubagentInfo['status'], activity = ''): SubagentInfo =>
  ({ id, name: 'task', parentId: 'Main', model: 'm', status, activity, startedAt: 0, endedAt: null })

test('registry keeps a bounded transcript per subagent and clears subagents on reconnect', () => {
  const r = new SessionRegistry(() => 0)
  const rec = r.connect(info)
  r.applyEvent('s1', { kind: 'subagent', agent: agent('A', 'running') })
  for (let i = 0; i < 60; i++) r.applyEvent('s1', { kind: 'subagent_message', id: 'A', text: `m${i}` })
  r.applyEvent('s1', { kind: 'subagent', agent: agent('A', 'running', 'bash ls') })
  r.applyEvent('s1', { kind: 'subagent_message', id: 'zzz', text: 'ignored' })
  const s = rec.subagents.get('A')!
  expect(s.activity).toBe('bash ls')
  expect(s.timeline).toHaveLength(50)
  expect(s.timeline[0]).toBe('m10')
  expect(rec.subagents.size).toBe(1)
  r.connect(info)
  expect(rec.subagents.size).toBe(0)
})

test('status text counts running subagents', () => {
  const r = new SessionRegistry(() => 0)
  const rec = r.connect(info)
  r.applyEvent('s1', { kind: 'run_start', at: 0 })
  r.applyEvent('s1', { kind: 'subagent', agent: agent('A', 'running') })
  r.applyEvent('s1', { kind: 'subagent', agent: agent('B', 'done') })
  expect(statusText(rec, 0)).toBe('⏳ working · 0s\n🤖 1 subagent running\n💲 $0.00')
})
```

Append inside `describe('incoming updates', …)` in `test/daemon/telegram/front.test.ts`:
```ts
  test('/loop starts and stops loop mode', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    await front.handleUpdate(msg('/loop keep fixing tests', 77))
    await front.handleUpdate(msg('/loop', 77))
    await front.handleUpdate(msg('/loop off', 77))
    expect(commands.map(c => c[1])).toEqual([
      { kind: 'mode', request: { mode: 'loop', action: 'enter', prompt: 'keep fixing tests' } },
      { kind: 'mode', request: { mode: 'loop', action: 'enter' } },
      { kind: 'mode', request: { mode: 'loop', action: 'exit' } },
    ])
  })
```

In `test/daemon/http/api.test.ts`, add to `setup()` right after the `registry.addRequest(...)` line:
```ts
  registry.applyEvent('s1', { kind: 'subagent', agent: { id: 'A', name: 'task', parentId: 'Main', model: 'm', status: 'running', activity: 'bash ls', startedAt: 0, endedAt: null } })
  registry.applyEvent('s1', { kind: 'subagent_message', id: 'A', text: 'token=abcdef123' })
```
and append inside `describe('Mini App API', …)`:
```ts
  test('session detail lists subagents with redacted transcripts', async () => {
    const { req } = setup()
    const body = await (await req('/api/sessions/s1')).json()
    expect(body.subagents).toEqual([
      { id: 'A', name: 'task', parentId: 'Main', model: 'm', status: 'running', activity: 'bash ls', startedAt: 0, endedAt: null, timeline: ['token=[redacted]'] },
    ])
  })
```

- [ ] **Step 2: Run to verify failure**

Run: `bun test test/extension/subagents.test.ts test/daemon/subagents.test.ts test/daemon/telegram/front.test.ts test/daemon/http/api.test.ts`
Expected: FAIL — `onSubagentStart` is not a function, `rec.subagents` undefined, `/loop` prints help, `body.subagents` undefined.

- [ ] **Step 3: Protocol** — in `src/protocol/messages.ts` add after `TodoPhase`:

```ts
export interface SubagentInfo {
  id: string
  name: string
  parentId: string | null
  model: string
  status: 'running' | 'done' | 'failed'
  activity: string
  startedAt: number
  endedAt: number | null
}
```

and add two members to the `SessionEvent` union:
```ts
  | { kind: 'subagent'; agent: SubagentInfo }
  | { kind: 'subagent_message'; id: string; text: string }
```

- [ ] **Step 4: Controller** — in `src/extension/controller.ts` import `SubagentInfo` from `../protocol/messages`, add the field `private readonly subagents = new Map<string, SubagentInfo>()` next to `plans`, and add these methods before `private event(...)`:

```ts
  onSubagentStart(agent: { id: string; name: string; parentId?: string }, model: string): void {
    const info: SubagentInfo = {
      id: agent.id,
      name: agent.name,
      parentId: agent.parentId ?? null,
      model,
      status: 'running',
      activity: '',
      startedAt: this.now(),
      endedAt: null,
    }
    this.subagents.set(agent.id, info)
    this.event({ kind: 'subagent', agent: { ...info } })
  }

  onSubagentTool(id: string, toolName: string, input: unknown): void {
    const s = this.subagents.get(id)
    if (!s) return
    s.activity = `${toolName} ${summarizeToolArgs(input)}`.trim()
    this.event({ kind: 'subagent', agent: { ...s } })
  }

  onSubagentTurnEnd(id: string, message: AgentMessageLike | undefined): void {
    if (!this.subagents.has(id) || message?.role !== 'assistant') return
    const text = assistantText(message).trim()
    if (text) this.event({ kind: 'subagent_message', id, text })
  }

  onSubagentEnd(id: string, messages: AgentMessageLike[] | undefined): void {
    const s = this.subagents.get(id)
    if (!s) return
    const last = [...(messages ?? [])].reverse().find(m => m.role === 'assistant')
    s.status = last?.stopReason === 'error' ? 'failed' : 'done'
    s.activity = ''
    s.endedAt = this.now()
    this.event({ kind: 'subagent', agent: { ...s } })
    this.subagents.delete(id)
  }
```

- [ ] **Step 5: OMP types and wiring**

In `src/extension/omp-types.ts` replace the `agent?` line of `CtxLike` and add `model?`:
```ts
  agent?: { kind: string; id?: string; name?: string; parentId?: string }
  model?: ModelLike
```

In `src/extension/index.ts`, inside `remoteOmp`, add after the `main` helper:
```ts
  /** Subagent sessions of this process (advisor excluded) while remote is on. */
  const sub = (c: CtxLike | undefined) => {
    const a = c?.agent
    return a?.kind === 'sub' && a.id && a.id !== 'advisor' ? { ctl: live(), id: a.id, name: a.name ?? 'task', parentId: a.parentId } : null
  }
```
and replace the four handlers `agent_start`, `turn_end`, `agent_end`, `tool_execution_start` with:
```ts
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
    s?.ctl?.onSubagentTool(s.id, String(e?.toolName ?? ''), e?.args)
  })
```

- [ ] **Step 6: Registry** — in `src/daemon/registry.ts`:

Import `SubagentInfo`; add the exported type and the record field:
```ts
export type SubagentView = SubagentInfo & { timeline: string[] }
```
```ts
  subagents: Map<string, SubagentView>
```
Initialize `subagents: new Map()` in the new-record literal; add `existing.subagents.clear()` in the reconnect branch of `connect`; add these cases to `applyEvent`'s switch:
```ts
      case 'subagent': {
        const prev = rec.subagents.get(ev.agent.id)
        rec.subagents.set(ev.agent.id, { ...ev.agent, timeline: prev?.timeline ?? [] })
        break
      }
      case 'subagent_message': {
        const s = rec.subagents.get(ev.id)
        if (!s) break
        s.timeline.push(ev.text)
        if (s.timeline.length > 50) s.timeline.splice(0, s.timeline.length - 50)
        break
      }
```

- [ ] **Step 7: Status text** — in `src/daemon/telegram/format.ts` `statusText`, insert before the `💲` line:
```ts
  const running = [...rec.subagents.values()].filter(s => s.status === 'running').length
  if (running) lines.push(`🤖 ${running} subagent${running === 1 ? '' : 's'} running`)
```

- [ ] **Step 8: Telegram** — in `src/daemon/telegram/front.ts`:

Add `case 'subagent':` to the group of cases that schedule a status edit (next to `case 'usage':`).
Add to `handleSlash` before `case '/status':`
```ts
      case '/loop': {
        const request = arg === 'off' ? { mode: 'loop', action: 'exit' } : arg ? { mode: 'loop', action: 'enter', prompt: arg } : { mode: 'loop', action: 'enter' }
        return this.run(sessionId, thread, { kind: 'mode', request }, arg === 'off' ? '🔁 loop off' : '🔁 loop on')
      }
```
and change the third `HELP` line to `'/plan [on|off] · /goal <objective>|pause|resume|drop · /loop [prompt]|off',`.

In `src/daemon/main.ts` add to the `setMyCommands` list after `goal`:
```ts
      { command: 'loop', description: 'Loop mode [prompt] | off' },
```

- [ ] **Step 9: API** — in `src/daemon/http/api.ts` `detail()`, add to the returned object:
```ts
    subagents: [...r.subagents.values()].map(s => ({ ...s, timeline: s.timeline.map(redact) })),
```

- [ ] **Step 10: Run tests**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass, no type errors.

- [ ] **Step 11: Mini App** — in `src/miniapp/app.js`:

Add `openSub: null` to `state`. In `viewSession`, replace the `state.tab === 'activity'` branch body with:
```js
    const tasks = d.todos.flatMap(p => p.tasks.map(t => ({ ...t, phase: p.name })))
    const SUB = { running: '🟢', done: '✔', failed: '✗' }
    body = h('div', {},
      h('div', { class: 'card' }, h('b', {}, 'Current tool'), h('div', { class: 'muted' }, d.currentTool || '—')),
      h('div', { class: 'card' }, h('b', {}, `Todos ${tasks.filter(t => t.status === 'completed').length}/${tasks.length}`),
        ...tasks.map(t => h('div', {}, `${t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '▶' : '☐'} ${t.content}`))),
      h('div', { class: 'card' }, h('b', {}, `Subagents (${d.subagents.length})`),
        d.subagents.length === 0 ? h('div', { class: 'muted' }, '—') : null,
        ...d.subagents.map(s => h('div', { class: 'session', onclick: () => { state.openSub = state.openSub === s.id ? null : s.id; render() } },
          h('div', { class: 'row' }, h('span', {}, `${SUB[s.status] || ''} ${s.id}`), h('span', { class: 'muted' }, s.model)),
          s.activity ? h('div', { class: 'muted' }, `🔧 ${s.activity}`) : null,
          state.openSub === s.id ? h('div', {}, ...(s.timeline.length ? s.timeline.map(t => h('div', { class: 'item assistant' }, t)) : [h('div', { class: 'muted' }, 'no replies yet')])) : null))))
```
In `viewSheet`, add two buttons to the Modes chips after `Drop goal`:
```js
      h('button', { onclick: () => { const p = prompt('Loop prompt (optional)'); if (p !== null) command({ kind: 'mode', request: p ? { mode: 'loop', action: 'enter', prompt: p } : { mode: 'loop', action: 'enter' } }, '🔁 loop on') } }, 'Loop…'),
      h('button', { onclick: () => command({ kind: 'mode', request: { mode: 'loop', action: 'exit' } }, '🔁 loop off') }, 'Stop loop')),
```
(the closing `)` moves from the `Drop goal` button to the new last button).

Rerun the Task 11 Step 4 local render check after adding to the seeded registry:
```ts
r.applyEvent('s1', { kind: 'subagent', agent: { id: 'CausalGrasshopper', name: 'task', parentId: 'Main', model: 'openai/gpt', status: 'running', activity: 'bash echo hi', startedAt: Date.now(), endedAt: null } })
r.applyEvent('s1', { kind: 'subagent_message', id: 'CausalGrasshopper', text: 'hi' })
```
Expected: Activity tab lists `🟢 CausalGrasshopper · openai/gpt` with `🔧 bash echo hi`; tapping shows `hi`. The ⚙︎ sheet shows Loop… and Stop loop.

- [ ] **Step 12: Commit**

```bash
git add src test
git commit -m "feat: subagent roster and loop mode across extension, daemon, Telegram, and Mini App"
```

---

### Task 13: Live end-to-end acceptance and README

**Files:**
- Create: `README.md`
- Modify (only if a step below finds a mismatch): `src/extension/index.ts`, `src/extension/controller.ts`

- [ ] **Step 1: One-time setup**

1. In @BotFather: create the bot (`/newbot`), then `/mybots → <bot> → Bot Settings → Threaded Mode → on`.
2. Find your Telegram user id (message @userinfobot).
3. Create `~/.omp/remote/.env`:
   ```
   TELEGRAM_BOT_TOKEN=<token>
   TELEGRAM_ALLOWED_USER_ID=<id>
   ```
   Run: `chmod 700 ~/.omp/remote && chmod 600 ~/.omp/remote/.env`
4. Run: `./scripts/install-extension.sh && ./scripts/install-daemon.sh`
5. Run: `tail -n 5 ~/.omp/remote/daemon.log`
   Expected: `remote-omp daemon up as @<bot>`, `mini app on http://127.0.0.1:4122`, the tunnel command line.
6. Start the tunnel in its own terminal: `cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:4123 --url http://127.0.0.1:4122`
   Expected in the daemon log within ~5 s: `tunnel found: https://<words>.trycloudflare.com/`.
7. Send `/start` to the bot from your phone. Expected: "No remote sessions…".

- [ ] **Step 2: Session opt-in**

In an OMP TUI in any project: `/remote on`.
Expected: footer status `📱 remote`; a new topic `<project> · <title>` appears in the bot DM with `🟢 remote on · <cwd> · <model>`.

- [ ] **Step 3: Tool and todo progress**

From the phone topic send: `run "ls" with bash, then make a todo list with two items and complete one`.
Expected: the silent status message edits to show `🔧 bash ls` and `☑ 1/2 · …`.

- [ ] **Step 3b: Subagents and loop**

Send: `use the task tool to spawn one subagent that runs "echo hi" and reports back`. Expected: status message shows `🤖 1 subagent running` while it runs; Mini App Activity tab lists it with its model and, after it finishes, `✔` and its reply.
Send `/loop say hello` then `/loop off`. Expected: `🔁 loop on`/`🔁 loop off`; the TUI footer shows loop mode on, then off.

- [ ] **Step 4: Turn-done notification and cost**

Expected after the turn: status message reads `✔ done · <duration> · $<cost>` with non-zero cost; a notifying `✅ <title> · turn done …` message with the reply and [Compact] [Model] [📄 Full reply] [📱 Open]. If cost is `$0.00` on a paid model, the `usage.cost.total` path in `RemoteController.onTurnEnd` is wrong: add a temporary `console.error(JSON.stringify(e?.message?.usage))` to the `turn_end` handler, read the real shape, fix `onTurnEnd` and its test, then remove the log line.

- [ ] **Step 5: Steering, model, thinking, compact, stop**

1. Send a long task, then while it runs send `also print the date`. Expected: 👀 reaction; the TUI shows the steer.
2. `/model haiku` → `✓ model <provider>/…haiku…`; TUI footer shows the new model.
3. `/think low` → `🧠 thinking low`; TUI reflects it.
4. `/compact` → `🗜 compacting…` then `🗜 compacted`.
5. Start a task and send `/stop` → TUI turn aborts.

- [ ] **Step 6: Ask from phone (chat and Mini App)**

1. Send: `use the ask tool to ask me to pick red or blue`. Expected: ❓ message with [Red] [Blue]; TUI shows `⏳ Waiting for your answer on the phone`. Tap Blue → TUI dialog closes; the agent continues with blue; the message edits to `✔ answered from phone`.
2. Send: `use the ask tool to ask my name (text) and age (number)`. Expected: [📱 Answer in app]. Tap it, then the menu button → Mini App opens on this session with the form; submit → agent continues.
3. Repeat 1 but pick "Answer here instead" on the Mac → native ask dialog appears; answer it; the phone message edits to `✔ answered on Mac`.

- [ ] **Step 7: Approval notify-only**

In OMP settings for this session set `tools.approvalMode` to `always-ask`, then ask the agent to run `echo hi` with bash. Expected: phone gets `⏸ <title> · waiting for approval on Mac · bash` (notifying) with [Stop]; approve on the Mac → message edits to `✔ approved on Mac`. Restore the approval mode.

- [ ] **Step 8: Offline and reconnect**

1. `launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon` → within ~5 s the TUI reconnects (status flips back to `📱 remote`), no new topic is created.
2. Quit the OMP TUI → topic shows `⚫ session offline`; sending text there replies `⚫ session offline`.

- [ ] **Step 9: Write** `README.md`

```markdown
# remote-omp

Control live OMP TUI sessions from Telegram: one topic per session in your bot DM, plus a Mini App.

## Setup

1. @BotFather: `/newbot`, then Bot Settings → Threaded Mode → on.
2. `~/.omp/remote/.env` (chmod 600):
   TELEGRAM_BOT_TOKEN=...
   TELEGRAM_ALLOWED_USER_ID=...   # your numeric Telegram id
3. `bun install && ./scripts/install-extension.sh && ./scripts/install-daemon.sh`
4. Mini App tunnel (keep running):
   cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:4123 --url http://127.0.0.1:4122
   The daemon finds it and points the bot's menu button at it; restarting the tunnel is fine.

## Use

- In an OMP session: `/remote on` (`off`, `status`).
- In the session's topic: reply to prompt or steer; `/stop`, `/compact [focus]`, `/model [name]`, `/think [level]`,
  `/plan [on|off]`, `/goal <objective>|pause|resume|drop`, `/status`, `/remote_off`.
- Notifications: turn done, the agent asking you, plan reviews, errors, and tool approvals waiting on the Mac.
- The agent's `ask` questions can be answered from the phone (buttons, free-text reply, or the Mini App).
- Tool approvals are answered on the Mac only (OMP has no API to answer them remotely); the phone can Stop.

## Operations

- Logs: `~/.omp/remote/daemon.log`
- Restart: `launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon`
- Tests: `bun test`; types: `bunx tsc --noEmit`
```

- [ ] **Step 10: Full suite and commit**

Run: `bun test && bunx tsc --noEmit`
Expected: all tests pass, no type errors.

```bash
git add README.md src/extension/index.ts
git commit -m "docs: setup and usage; verified live acceptance"
```
