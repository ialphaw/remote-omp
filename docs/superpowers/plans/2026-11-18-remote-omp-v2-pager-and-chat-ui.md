# remote-omp v2 — Telegram pager + light chat Mini App — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Also read `skill://remote-omp-dev-loop` first.

**Goal:** Telegram sends only short ✅/🟡/🔴 cards with a deep-link Open button into one plain chat; the Mini App becomes a light-blue Claude-Code-style chat that is smooth on iPhone.

**Architecture:** Daemon-only changes for Telegram (`front.ts` slimmed to cards, topics removed, new `summarize.ts` calling `omp -p` with Haiku). API gains `rev`/`since` and `lastSummary`. Mini App (`src/miniapp/*`) rewritten for the new look with keyed incremental rendering and a keyboard-aware dock. No extension/protocol changes → user only needs a daemon restart + Mini App reopen.

**Tech Stack:** Bun + TypeScript daemon, vanilla JS Mini App (no build), Telegram Bot API + WebApp JS, `bun test` with fake DOM.

**Spec:** `docs/superpowers/specs/2026-11-18-remote-omp-pager-and-chat-ui-design.md`

## Global Constraints

- No message ever carries `message_thread_id`; no `createForumTopic` calls.
- Every outbound string passes `redact()`; Telegram HTML via `escapeHtml`/`mdToTelegramHtml`, plain fallback on "can't parse entities" (keep existing `send`/`edit` helpers).
- Mini App: DOM via `h()` only, never `innerHTML`; markdown via `md()/mdInline()`.
- Summarizer command (verified 2026-11-18, ~8 s): `omp -p --no-session --no-extensions --no-skills --no-tools --no-lsp --model <model> <prompt>`; take the last non-empty line of **stdout** (stderr prints "Working...").
- Summary: ≤140 chars requested, hard-truncate 200; timeout 20 s; ≤2 concurrent; fallback = first sentence ≤200 chars; env `REMOTE_OMP_SUMMARY_MODEL` (default `haiku`), `REMOTE_OMP_SUMMARY=off`.
- Colours: page `#eaf3fc`, text `#1d2a3a`, surface `#ffffff`, border `#d3e3f4`, tool `#dbeaf8`/`#2b4a6b`, accent `#3b82c4`, waiting `#e3a33a`, done `#6fae7c`, error `#c8483b`.
- "Recently viewed" window: 60 s.
- Error card body: first 200 chars.
- Verify per task: `bun test && bunx tsc --noEmit && node --check src/miniapp/app.js`; new tests must fail on the pre-change tree (`git stash push -q -- src`).

## File map

| File | Change |
|---|---|
| `src/daemon/summarize.ts` | new: `Summarizer` (runner injectable) |
| `src/daemon/config.ts` | `summaryModel`, `summaryEnabled` |
| `src/daemon/telegram/front.ts` | rewrite to cards; no topics/throttle/status/slash commands except `/start`, `/sessions` |
| `src/daemon/telegram/format.ts` | add `finishedCard`, `needsYouCard`, `errorCard`, `firstSentence`; remove now-unused `statusText`/`doneStatusText`/`turnDoneText`/`historyRecapText` and their tests |
| `src/daemon/topics.ts`, `src/daemon/throttle.ts` + tests | delete |
| `src/daemon/registry.ts` | `rev` counter, `lastSummary`, `viewedAt` |
| `src/daemon/http/api.ts` | `?since=`, mark viewed, `lastSummary` in summary |
| `src/daemon/main.ts` | wiring: no topics check, new commands, app URL for buttons |
| `src/miniapp/{index.html,style.css,app.js}` | redesign + incremental render + keyboard |
| `README.md` | Threaded Mode off, summary env, privacy note |

---

### Task 1: Summarizer

**Files:** Create `src/daemon/summarize.ts`; modify `src/daemon/config.ts`; test `test/daemon/summarize.test.ts`, `test/daemon/config.test.ts`.

**Interfaces — Produces:**
```ts
export type Runner = (args: string[], timeoutMs: number) => Promise<string> // resolves stdout; rejects on non-zero/timeout
export function firstSentence(text: string, max?: number): string
export class Summarizer {
  constructor(o: { model: string; enabled: boolean; run?: Runner; maxConcurrent?: number; timeoutMs?: number; log?: (m: string) => void })
  summarize(text: string): Promise<string>  // never rejects; redacted plain text, ≤200 chars
}
```
Config: `Config.summaryModel: string` (default `'haiku'`), `Config.summaryEnabled: boolean` (false iff `REMOTE_OMP_SUMMARY=off`).

- [ ] **Step 1: failing tests** (`test/daemon/summarize.test.ts`)
```ts
import { describe, expect, test } from 'bun:test'
import { firstSentence, Summarizer } from '../../src/daemon/summarize'

describe('summarizer', () => {
  test('uses the last stdout line of omp -p with haiku and no extensions', async () => {
    const calls: string[][] = []
    const s = new Summarizer({ model: 'haiku', enabled: true, run: async args => { calls.push(args); return 'noise\n\nFixed the header; tests pass.\n' } })
    expect(await s.summarize('I fixed the header. All 141 tests pass.')).toBe('Fixed the header; tests pass.')
    expect(calls[0]!.slice(0, 9)).toEqual(['-p', '--no-session', '--no-extensions', '--no-skills', '--no-tools', '--no-lsp', '--model', 'haiku', calls[0]![8]!])
    expect(calls[0]![8]).toContain('I fixed the header.')
  })
  test('redacts before sending and after receiving', async () => {
    let sent = ''
    const s = new Summarizer({ model: 'haiku', enabled: true, run: async args => { sent = args.at(-1)!; return 'set token=abcdef123' } })
    const out = await s.summarize('export API_KEY=abcdef123 done')
    expect(sent).not.toContain('abcdef123')
    expect(out).not.toContain('abcdef123')
  })
  test('falls back to the first sentence on failure, timeout, or when disabled', async () => {
    const fail = new Summarizer({ model: 'haiku', enabled: true, run: async () => { throw new Error('timeout') } })
    expect(await fail.summarize('Header fixed. Then other things.')).toBe('Header fixed.')
    let ran = false
    const off = new Summarizer({ model: 'haiku', enabled: false, run: async () => { ran = true; return 'x' } })
    expect(await off.summarize('Done here. More.')).toBe('Done here.')
    expect(ran).toBe(false)
  })
  test('at most two summaries run at once', async () => {
    let live = 0, peak = 0
    const s = new Summarizer({ model: 'haiku', enabled: true, run: async () => { live++; peak = Math.max(peak, live); await Bun.sleep(5); live--; return 'ok' } })
    await Promise.all([1, 2, 3, 4, 5].map(() => s.summarize('a')))
    expect(peak).toBe(2)
  })
  test('firstSentence trims markdown noise and caps length', () => {
    expect(firstSentence('**Done.** next')).toBe('Done.')
    expect(firstSentence('x'.repeat(500)).length).toBe(200)
    expect(firstSentence('')).toBe('')
  })
})
```
Config test: `loadConfig({TELEGRAM_BOT_TOKEN:'t',TELEGRAM_ALLOWED_USER_ID:'1', REMOTE_OMP_SUMMARY:'off'}, tmpHome)` → `summaryEnabled false`, `summaryModel 'haiku'`; with `REMOTE_OMP_SUMMARY_MODEL:'sonnet'` → `'sonnet'`.

- [ ] **Step 2:** run `bun test test/daemon/summarize.test.ts` → FAIL (module missing).
- [ ] **Step 3: implement** `src/daemon/summarize.ts`
```ts
import { redact } from './telegram/format'

export type Runner = (args: string[], timeoutMs: number) => Promise<string>
const INPUT_MAX = 6000
const OUT_MAX = 200
const PROMPT = 'In one plain sentence of at most 140 characters, say what the agent did or decided in the reply below. No markdown, no preamble.\n\n---\n'

export function firstSentence(text: string, max = OUT_MAX): string {
  const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim()
  const m = plain.match(/^.*?[.!?](?=\s|$)/)
  return (m ? m[0] : plain).slice(0, max)
}

const ompRunner: Runner = async (args, timeoutMs) => {
  const proc = Bun.spawn(['omp', ...args], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' })
  const timer = setTimeout(() => proc.kill(), timeoutMs)
  try {
    const out = await new Response(proc.stdout).text()
    if ((await proc.exited) !== 0) throw new Error(`omp exited ${proc.exitCode}`)
    return out
  } finally { clearTimeout(timer) }
}

export class Summarizer {
  private live = 0
  private readonly waiters: (() => void)[] = []
  constructor(private readonly o: { model: string; enabled: boolean; run?: Runner; maxConcurrent?: number; timeoutMs?: number; log?: (m: string) => void }) {}

  async summarize(text: string): Promise<string> {
    const safe = redact(text)
    const fallback = firstSentence(safe)
    if (!this.o.enabled || !safe.trim()) return fallback
    await this.acquire()
    try {
      const args = ['-p', '--no-session', '--no-extensions', '--no-skills', '--no-tools', '--no-lsp', '--model', this.o.model, PROMPT + safe.slice(-INPUT_MAX)]
      const out = await (this.o.run ?? ompRunner)(args, this.o.timeoutMs ?? 20_000)
      const line = out.split('\n').map(l => l.trim()).filter(Boolean).at(-1)
      return line ? redact(line).slice(0, OUT_MAX) : fallback
    } catch (err) {
      this.o.log?.(`summary failed: ${err instanceof Error ? err.message : String(err)}`)
      return fallback
    } finally { this.release() }
  }

  private async acquire(): Promise<void> {
    if (this.live < (this.o.maxConcurrent ?? 2)) { this.live++; return }
    await new Promise<void>(r => this.waiters.push(r))
    this.live++
  }
  private release(): void { this.live--; this.waiters.shift()?.() }
}
```
Config: add to `Config` and return `summaryModel: get('REMOTE_OMP_SUMMARY_MODEL') ?? 'haiku', summaryEnabled: get('REMOTE_OMP_SUMMARY') !== 'off'`.
- [ ] **Step 4:** tests pass; tsc clean.
- [ ] **Step 5:** commit `feat(daemon): Haiku turn summarizer via omp -p`.

### Task 2: Registry rev, summary, viewed

**Files:** modify `src/daemon/registry.ts`; test `test/daemon/registry.test.ts`.

**Produces:** `SessionRecord.rev: number` (bumped on connect, disconnect, every `applyEvent`, `addRequest`, `settleRequest`); `SessionRecord.lastSummary: string` (default `''`); `SessionRecord.viewedAt: number` (default 0); `SessionRegistry.setSummary(id, text)` (sets and bumps rev); `SessionRegistry.markViewed(id)` (sets `viewedAt = now()`, no rev bump).

- [ ] Tests: rev strictly increases across connect → applyEvent(tool_start) → addRequest → settleRequest → disconnect; `setSummary` bumps rev and stores text; `markViewed` stores `now()` and leaves rev unchanged.
- [ ] Implement: field defaults in `connect` (new record) and a private `bump(rec)` called at the end of each mutator; `rev` survives reconnect (never reset so clients' `since` stays monotonic).
- [ ] Verify + commit `feat(daemon): session rev, summary, viewed time`.

### Task 3: Pager front (cards, no topics)

**Files:** rewrite `src/daemon/telegram/front.ts`; modify `src/daemon/telegram/format.ts`, `src/daemon/main.ts`; delete `src/daemon/topics.ts`, `src/daemon/throttle.ts`, `test/daemon/topics.test.ts`, `test/daemon/throttle.test.ts`; rewrite `test/daemon/telegram/front.test.ts`; adjust `test/daemon/telegram/format.test.ts` and `test/daemon/history.test.ts` (remove tests of deleted recap/status helpers).

**Interfaces — Consumes:** `Summarizer.summarize`, `registry.setSummary`, `rec.viewedAt`, `rec.lastTurnText`.
**Produces:**
```ts
export interface FrontDeps {
  api: BotApi; registry: SessionRegistry; chatId: number
  summarize(text: string): Promise<string>
  appUrl(): string | null          // current tunnel URL, trailing slash
  setMenuTarget(sessionId: string): void
  now?: () => number; log?: (m: string) => void
}
// format.ts
export function finishedCard(title: string, durationMs: number, costUsd: number, summary: string): string   // HTML
export function needsYouCard(title: string, what: string): string                                             // HTML
export function errorCard(title: string, message: string): string                                              // HTML, message ≤200
```
Cards (exact text):
- finished: `✅ <b>${esc(title)}</b> finished · ${formatDuration(ms)} · ${formatCost(usd)}` + (summary ? `\n${esc(summary)}` : '')
- needs you: `🟡 <b>${esc(title)}</b> needs you\n${esc(what)}`; `what` = ask: first field label or first `<p>` text from `describeForm(form)` first line ≤160; plan: `Review plan: ${title}`; approval: `Approve ${toolName} on the Mac`.
- error: `🔴 <b>${esc(title)}</b> error\n${esc(truncate(redact(message), 200))}`
- settled edit appends `\n✔ answered on Mac` / `\n✔ answered from phone` / `\n✔ approved on Mac` / `\n✗ denied on Mac` and removes the keyboard; reconnect expires pending cards with `\n⚫ expired`.
- stale: silent plain `⚠️ ${title} runs older remote-omp code — on the Mac: omp -r, then /remote on`.

Open button: `appUrl()` non-null → `{ text: 'Open', web_app: { url: `${appUrl}?s=${encodeURIComponent(id)}` } }`; null → callback button that calls `setMenuTarget(id)` and answers "Tap the menu button to open it.".

Notify rule: finished → `disable_notification = now - rec.viewedAt < 60_000`; needs-you/error → loud; everything else is not sent.

Incoming: `/start`, `/sessions`, and any other text → reply (silent) with `sessionsSummary()` and one Open button per connected session (max 8). Callback `open` only. All other event kinds/commands produce no Telegram traffic.

- [ ] **Step 1: failing tests** in `test/daemon/telegram/front.test.ts` with a fake `api.call(method, params)` recorder:
  1. `turn_done` → one `sendMessage` without `message_thread_id`, text starts `✅ <b>t</b> finished · `, contains summary from injected `summarize`, `reply_markup.inline_keyboard[0][0].web_app.url === 'https://x/?s=s1'`; `registry.get('s1').lastSummary` set.
  2. same with `rec.viewedAt = now - 10_000` → `disable_notification: true`; with `viewedAt = 0` → `false`.
  3. `tool_start`, `run_start`, `usage`, `history`, `compaction`, `todos` → zero API calls; `sessionConnected` (not stale) and `sessionOffline` → zero calls.
  4. ask request → `🟡 <b>t</b> needs you\nName` loud; `requestSettled(...,'remote')` → `editMessageText` ending `✔ answered from phone`, `reply_markup.inline_keyboard` `[]`.
  5. `approval_waiting` → `Approve bash on the Mac`; `approval_resolved approved` → edit `✔ approved on Mac`.
  6. `error` with 500-char message → body ≤200 chars, redacted.
  7. incoming text "hi" from allowed user → reply containing session title and an Open web_app button; message from another user → no calls.
  8. `appUrl()` null → Open is a `callback_data` button; pressing it calls `setMenuTarget('s1')`.
  9. no API call anywhere in the suite has `message_thread_id` or method `createForumTopic` (assert over the recorder at the end of each test via helper).
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: implement** front with methods `sessionConnected` (stale card or nothing; expire pending cards of this session), `sessionEvent` (turn_done/approval_waiting/approval_resolved/error only), `request`, `requestSettled`, `sessionOffline` (expire pending cards), `handleUpdate`. Keep `send`/`edit` helpers minus `thread`. `turn_done`: `const summary = await this.d.summarize(rec.lastTurnText || ev.summary)`; `this.d.registry.setSummary(id, summary)`; send card.
- [ ] **Step 4:** `main.ts`: drop `has_topics_enabled` check and TopicStore/EditThrottle; `setMyCommands` → `[{command:'sessions', description:'List sessions'}]`; keep `let appUrl: string | null = null` updated in `watchTunnel.onUrl` (before `setMenuButton`); construct `new Summarizer({ model: config.summaryModel, enabled: config.summaryEnabled, log })` and pass `summarize: t => summarizer.summarize(t)`.
- [ ] **Step 5:** delete topics/throttle files + tests and dead format helpers (grep for references first; `bunx tsc --noEmit` must be clean).
- [ ] **Step 6:** verify + commit `feat(daemon): Telegram as pager — short cards with Open deep link, no topics`.

### Task 4: API `since`, viewed, summary

**Files:** modify `src/daemon/http/api.ts`; test `test/daemon/http/api.test.ts`.

- `summary(r)` adds `lastSummary: r.lastSummary` and `needsYou: describe()`: ask → first field label/first line, plan → `Review plan: <title>`, approval → `Approve <tool> on the Mac`, else null (reuse the helper exported from front/format: `needsYouText(rec): string | null` in `format.ts`, used by both).
- `GET /api/sessions/:id?since=<n>`: always `registry.markViewed(id)`; if `Number(since) === r.rev` → `{ unchanged: true, rev }`; else full detail with `rev`.
- Tests: detail has `rev`; repeat with `since=rev` → `{unchanged:true}`; after `applyEvent` → full body; viewing sets `viewedAt`; list summary has `lastSummary` and `needsYou`.
- Verify + commit `feat(api): rev/since polling, needs-you and summary on list`.

### Task 5: Mini App redesign (style A)

**Files:** rewrite `src/miniapp/index.html`, `src/miniapp/style.css`, `src/miniapp/app.js`; update `test/miniapp/app.test.ts`.

Structure (DOM contract the tests rely on):
```
#app
  header.top            (.back button in session view, .title, .meta "opus · high", .info button)
  main.scroller
    home: .sess-card[data-id] (needs-you first: class "need"), .dot.<status>, .name, .age, .sub
    session: .chat > .msg[data-id]
       .msg.user  > .bubble (text)
       .msg.agent > .md
       .msg.tool  > details > summary ("▸ name args") + .tool-body (pre.tool-call, pre.tool-out, img.tool-img)
       .msg.note  (compaction, errors, approvals)
     .req-card (ask form / plan review; existing form logic) appended after chat
  footer.dock (session only)
    .chips: button.chip[data-k=stop|model|compact|mode]
    .composer > textarea + button.send
  .sheet (palette: models, thinking, modes; info: todos, subagents, cost/context)
#toast
```
- Status dot colours: working accent, waiting amber, idle green, offline grey.
- Telegram colours on load: `tg.setHeaderColor('#eaf3fc'); tg.setBackgroundColor('#eaf3fc'); tg.setBottomBarColor?.('#eaf3fc')`.
- Deep link: on first list load, target = `new URLSearchParams(location.search).get('s') || tg.initDataUnsafe?.start_param || menuTarget`; open it once.
- Keep existing behaviours: ask forms + plan review, tool lazy bodies + images, expanded tools survive polls (`state.openTools`), stale banner, open-at-end/follow, markdown.
- Tests (update existing to new selectors, add): home sorts needs-you first and shows `needsYou` subtitle; `?s=s1` opens session s1 without a tap; user prompt renders as `.msg.user .bubble`; chips present (Stop only while `status==='working'`).
- Visual check (dev-loop fixture) at 390×844 and 1280×720; compare with `.superpowers/brainstorm/.../screens-v1.html`.
- Commit `feat(miniapp): light chat redesign`.

### Task 6: Incremental render + keyboard

**Files:** `src/miniapp/app.js`, `src/miniapp/style.css`; test `test/miniapp/app.test.ts`.

- Render once per view switch; polls call `patch()`:
  - `state.rev` sent as `?since=`; `{unchanged:true}` → only update relative times.
  - chat: `Map<id, Element>`; new ids appended in order; changed items (compare `text|isError|hasBody`) replaced in place; removed ids (history replace) → full chat rebuild only then.
  - header meta, chips, req-card, stale banner patched by replacing just their nodes; composer and an open sheet are never re-created by polls.
- Keyboard: CSS `html,body{height:100%}`, `#app{height:var(--vh,100dvh);display:flex;flex-direction:column}`, scroller `flex:1;overflow:auto`, dock static at bottom of the flex column (not `position:fixed`). JS: `const setVh = () => document.documentElement.style.setProperty('--vh', `${(window.visualViewport?.height ?? tg?.viewportHeight ?? innerHeight)}px`)`; on `visualViewport` `resize`/`scroll`, `tg.onEvent('viewportChanged')`; on textarea `focus` → `setTimeout(scrollToEnd, 50)`. `tg.disableVerticalSwipes?.()` on load. Textarea auto-grow: on `input`, `ta.style.height='auto'; ta.style.height=Math.min(ta.scrollHeight,120)+'px'` and save draft into `state.composerDraft` without calling render.
- Tests: composer element identity is the same before/after a poll that adds a timeline item; the new item appears as last `.msg`; a poll answering `{unchanged:true}` makes no DOM changes to `.chat`; fetch URL includes `since=<rev>`.
- Visual check again + commit `perf(miniapp): incremental updates and keyboard-safe dock`.

### Task 7: README, restart, live acceptance via Telegram Web

- README: Threaded Mode → off (BotFather), what Telegram now sends, summary env vars + privacy note, tunnel/Open behaviour.
- `launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon`; log shows `daemon up` + `tunnel found`.
- With the user's Telegram Web (ego-browser; user logs in): send a prompt from the Mini App, see ✅ card with summary, tap Open → lands in that session; Stop/Model/Compact/Mode chips; ask card answered in app → Telegram card edits to ✔; plan review; error card; offline state; images in a read call.
- User checks on iPhone: keyboard keeps composer visible, typing has no lag.
- Mark Task 13 (v1) and this plan done in the ledger; commit `docs: v2 README`.
