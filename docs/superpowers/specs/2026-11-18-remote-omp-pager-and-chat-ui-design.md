# remote-omp v2: Telegram as pager, Mini App as the chat

Status: approved in brainstorming 2026-11-18 (topics → A, summary → B, style → A "soft sky", three-screen flow approved).
Mockups: `.superpowers/brainstorm/96787-1795008146/content/{visual-style,screens-v1}.html`.

## Why
Live use showed three problems: (1) every agent reply flows into Telegram topics in full, which is noisy and confusing; (2) the dark terminal Mini App does not feel right; (3) on iPhone, typing lags and the keyboard covers the composer.

## 1. Telegram becomes a pager (one plain chat, no topics)

- No forum topics. All messages go to the private chat root (no `message_thread_id`). `TopicStore`, `ensureTopic`, `createForumTopic`, thread routing of incoming text, and `expireStaleMessages`-per-thread are removed. The user turns **Threaded Mode off** in @BotFather (README step); existing old topics are left alone.
- Telegram only sends short **cards**, each with one inline `web_app` button **Open** whose URL is `<tunnel>/?s=<sessionId>` so it opens straight into that session (replaces the "tap the menu button" hack; menu button stays as "Open remote" → home list).
  - ✅ finished: `✅ <b>title</b> finished · 4m · $0.21` + one-line summary (§2). Sent silently if the Mini App had that session open in the last 60 s (the user is already watching), else with sound.
  - 🟡 needs you: ask / plan review / approval-waiting-on-Mac. `🟡 <b>title</b> needs you` + one line (the question title, plan title, or "approve <tool> on the Mac"). With sound. When settled, the card is edited to `✔ answered` / `✔ approved on Mac` and the button removed.
  - 🔴 error: `🔴 <b>title</b> error` + first 200 chars (redacted). With sound.
  - Stale build: one silent card `⚠️ title runs older remote-omp code — omp -r, then /remote on`.
- **Dropped from Telegram:** live status message + throttled edits, history recap, full reply, compact/model buttons, plan text, ask option buttons, `🟢 remote on`/`⚫ offline`/`🗜 compacted` messages, all slash commands except `/start` and `/sessions` (lists sessions, each with an Open button). Text typed in the chat gets a short reply "Open a session to chat" + Open buttons; it is not routed to sessions (no topic → no target).
- `sessionsSummary` stays for `/sessions`.

## 2. Turn summary by a small model

- New daemon module `src/daemon/summarize.ts`: `summarize(text): Promise<string>` runs `omp -p --no-session --model <haiku> "<instruction>\n\n<text>"` (exact flags verified by probe; disable extensions for the child if OMP supports it so remote-omp does not load inside it), input = the last assistant reply, redacted, capped at 6,000 chars; instruction: one sentence, ≤140 chars, plain text, what was done/decided.
- Timeout 20 s, at most 2 concurrent; on any failure, fall back to the first sentence of the reply (≤200 chars). Output is redacted again and HTML-escaped.
- Model and on/off live in `~/.omp/remote/.env` (`REMOTE_OMP_SUMMARY_MODEL`, default haiku; `REMOTE_OMP_SUMMARY=off` → fallback only).
- Privacy note in README: the reply text goes to the same provider family OMP already uses.

## 3. Mini App redesign — style A "soft sky", Claude Code app layout

- Light theme: page `#eaf3fc`, text `#1d2a3a`, white surfaces with `#d3e3f4` borders, tool rows `#dbeaf8`, accent `#3b82c4`, needs-you amber `#e3a33a`, error red, done green `#6fae7c`. System font stack (`-apple-system, system-ui`), monospace only inside tool rows/outputs/code. Telegram header/background colours set to match.
- **Home:** title "Sessions · N live"; cards (name, status dot, right-side age/state, one-line subtitle: what it needs, current tool, or last summary). Needs-you sessions first and outlined amber, then working, idle, offline.
- **Session:** top bar `‹ name` + `model · thinking`; chat: your prompts as right-aligned white bubbles, agent text as plain markdown, tool calls as compact rows (`▸ read /tmp/x.png`) expanding inline to call/output/images (existing lazy `/items/:id`); asks and plan reviews rendered as an in-chat card with choices + Send (existing form logic, restyled); approval-on-Mac as an amber notice with Stop. Activity (todos, subagents) and info move into a sheet opened from the top bar, not tabs.
- **Quick chips** above the composer: Stop (only while working), Model, Compact, Mode (plan/goal/loop). Model/Mode open the existing palette sheet, restyled.
- Deep link: `?s=<id>` (and `tg.initDataUnsafe.start_param`) opens that session on load.

## 4. Smoothness and keyboard

- **Incremental render:** the 2.5 s poll no longer rebuilds the screen. The chat list is keyed by item id: append new items, patch changed ones (tool row error flag, live line), never touch the composer or an open sheet/form. Header/chips update in place. The home list diffs by session id.
- **Fetch only when changed:** session detail carries a `rev` (registry bumps it on every applied event); the client sends `?since=<rev>` and the daemon replies `304`-style `{unchanged:true}` when nothing changed, otherwise the full detail (timeline stays capped, bodies still lazy).
- **Composer pinned above the keyboard:** layout uses `100dvh` and Telegram `viewportStableHeight`/`viewportChanged` plus `visualViewport` resize to set a CSS var `--kb` for bottom offset; the chat scroller has bottom padding equal to the dock height; on focus, scroll the end into view. `tg.expand()` on load, `tg.disableVerticalSwipes()` so dragging the chat does not close the app; `requestFullscreen` not used (keeps Telegram header).
- Textarea auto-grow via `rows` + `scrollHeight` only on input, no per-keystroke state rerender.

## 5. Daemon/API changes

- `GET /api/sessions/:id?since=rev` as above; `summary(r)` adds `lastSummary` (set by the summarizer) for home subtitles.
- `TelegramFront` slims to cards; `FrontLike` keeps the same method set so `hub.ts` is unchanged except for removing topic wiring in `main.ts`.
- A record of "Mini App viewed session X at t" (updated on each detail fetch) drives silent vs loud finished cards.

## Out of scope
Answering approvals from the phone (no OMP API), push via anything but Telegram, dark theme toggle.

## Testing
- Unit: front cards (each kind, silent when recently viewed, settle edits, no thread ids anywhere), summarizer (timeout → fallback, redaction both ways, concurrency cap, off switch) with an injected runner, API `since` unchanged/changed, Mini App incremental render (composer node identity preserved across polls; new item appended without rebuilding; deep link opens session).
- Regression proof: new tests fail on the pre-change tree.
- Visual: fixture per dev-loop skill at 390×844 and 1280×720.
- Live (Task 13 replacement): through Telegram Web in ego-browser once the user grants access — cards arrive, Open deep-links, prompt/stop/model/compact/mode/ask/plan from the Mini App; iPhone keyboard + lag checked by the user.
