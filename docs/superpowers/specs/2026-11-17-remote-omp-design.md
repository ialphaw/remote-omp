# remote-omp — Design

Date: 2026-11-17
Status: approved; revised 2026-11-17 after API spike (approvals notify-only, ask intercepted)

## Goal

Control live OMP (v18.22) TUI sessions running on the MacBook from a phone via Telegram, with parity for the core in-terminal controls (prompt, steer, stop, model, thinking level, compact, modes, plan review, answering the agent's `ask`) and notifications when a turn finishes, the agent needs input, or a tool approval is waiting on the Mac.

## Decisions

| Topic | Decision |
|---|---|
| Surface | Chat-first (one topic per session in the bot DM) + Telegram Mini App for depth |
| Session scope | Only live TUI sessions explicitly opted in with `/remote on`. No headless start/resume from phone. No `caffeinate`; sleeping Mac ⇒ sessions offline. |
| Notifications | Buzz on: turn done, agent needs you, error. One silent status message per turn, edited in place. |
| Mini App reachability | Cloudflare quick tunnel started by the user; daemon discovers hostname via cloudflared metrics port and re-points the bot menu button (iapply pattern, `../iapply/src/mastra/board/tunnel.ts`). No domain. |
| Remote approvals | Notify only. OMP 18.22 exposes no extension API to answer its approval prompt (`tool_approval_requested` is observability-only: `toolName`, `toolCallId`, `approvalMode`). Phone gets "⏸ waiting for approval on Mac · <tool>" with [Stop]; the prompt itself is answered on the Mac. |
| Agent `ask` | Intercepted: extension's `tool_call` handler for `ask` presents the form remotely and returns `{ block: true, reason: <answer text> }`. Spike-verified: the agent consumes the reason as the user's answer. |
| Architecture | OMP extension per session + one local daemon over a Unix socket. Rejected: building on `/collab` (guests cannot run `/model`, `/compact`; depends on internal relay protocol); extension-only (one long-poll consumer per bot token, no shared Mini App host). |

## Components

Stack: TypeScript on Bun. One repo, three parts plus a shared protocol module.

### `extension/`
Loaded by every OMP TUI process. Dormant until `/remote on`. Acts only in the main agent (`ctx.agent.kind === "main"`) and only when `ctx.mode === "tui"`.
- Registers `/remote on|off|status`.
- When on: connects to `~/.omp/remote/daemon.sock`, sends `hello`, forwards session events, executes daemon commands through the extension API.
- API surface used (all spike-verified present on 18.22): `pi.registerCommand`, `pi.on("turn_start"|"turn_end"|"agent_end"|"tool_execution_start"|"tool_execution_end"|"tool_call"|"tool_approval_requested"|"tool_approval_resolved"|"auto_compaction_start"|"auto_compaction_end"|"auto_retry_end"|"plan_review_requested"|"plan_review_resolved"|"mode_changed"|"session_shutdown")`, `pi.sendUserMessage`, `pi.setModel`, `pi.setThinkingLevel`, `pi.getThinkingLevel`, `ctx.compact`, `ctx.abort`, `ctx.isIdle`, `ctx.getContextUsage`, `ctx.models`, `ctx.sessionModes`, `ctx.resolvePlanReview`, `ctx.getPendingPlanReview`, `ctx.ui.select`, `ctx.ui.setStatus`, `ctx.ui.notify`.
- Ask interception: on `tool_call` for `ask` while remote is on, send `request {kind: "ask", html}` and open a TUI `ctx.ui.select("⏳ waiting for phone answer", ["Answer here instead"], { signal })`. Extension UI waits pause the 30 s `extensionHandlers.toolCallTimeoutMs` budget (spike-verified that without a dialog the handler fails closed at 30 s). Phone answer ⇒ abort the dialog's `signal` (spike-verified: host cancels the dialog, `select` resolves `undefined`), return `{ block: true, reason: "The user answered remotely: <answer>" }`. "Answer here instead" ⇒ return `undefined`, the native `ask` dialog runs, daemon edits the phone message to "answered on Mac".
- Never blocks the session: daemon unavailable ⇒ status line notice, background retry every 5 s for up to 60 s, then `/remote` reports off.

### `daemon/`
Single process, launchd user agent (starts at login).
- Session registry (connected extensions, last-known state, bounded in-memory event ring per session).
- Telegram bot via long-polling (`getUpdates`), DM private-chat topics (Bot API 9.4): one topic per session id.
- Persists only `~/.omp/remote/topics.json` (session id → topic id).
- Mini App HTTP server + JSON API bound to `127.0.0.1` only.
- Tunnel watcher: polls cloudflared metrics port (20 s; 5 s while none found), on hostname change calls `setChatMenuButton` for the allowed chat (immediate) and bot-wide default.
- Logic core (registry, topic map, throttling, request arbitration) separated from I/O adapters (Telegram, socket, HTTP) for testability.

### `miniapp/`
Static assets served by the daemon. Polls daemon API every 2–3 s while visible (quick tunnels do not support SSE).

### Protocol (`protocol/`)
Newline-delimited JSON over Unix socket (`0600`).
- Extension → daemon: `hello {sessionId, title, cwd, model, thinking}`, `event {kind, ...}` (turn_start, tool_start, tool_end, todos, usage, error, approval_waiting {toolName, toolCallId}, approval_resolved {toolCallId, approved}, compaction, turn_done {summary, costUsd, durationMs}), `request {requestId, kind: ask|plan, payload}`, `request_settled {requestId, by: mac|remote}`, `bye`.
- Daemon → extension: `command {commandId, kind: prompt|abort|set_model|set_thinking|compact|mode|answer_ask|resolve_plan, args}`.
- Extension → daemon: `ack {commandId, ok, error?}`.
- Unknown message types are rejected and logged; partial lines buffered.

## Data flow

1. `/remote on` → `hello`. Daemon creates a topic `"<project> · <model>"` only for unseen session ids; known ids reuse the stored topic.
2. User message in topic → `command prompt`. Agent busy ⇒ delivered as steer; idle ⇒ new turn. Daemon reacts 👀 on ack ok, replies with error text on ack failure.
3. Topic slash commands: `/model`, `/think`, `/compact [focus]`, `/stop`, `/plan`, `/goal`, `/status` → protocol commands; result reported inline (✓ or error).
4. During a turn: one silent status message, edited ≤ 1 per 3 s: current tool, todo progress, elapsed, cost. Finalized to a done line at turn end.
5. Turn done: separate notifying message `✅ <title> · turn done · <duration> · $<cost>` + last reply truncated to 800 chars + buttons [Compact] [Model] [📄 Full reply] [Open]. Full reply is sent split at 4096-char boundaries.
6. Requests (ask / plan review): ❓ message. Plan review: buttons per choice id (`execute`, `compact`, `keep`, `refine` ⇒ asks for feedback text as a reply). Ask: if the form is a single radio/select group, one button per option; otherwise the message lists the fields and an [Answer in app] button. Free-text replies in the topic while an ask is pending answer it. First answer wins (phone or Mac). Answered on Mac ⇒ message edited to "answered on Mac", buttons removed.
7. Tool approvals: on `approval_waiting`, notifying message "⏸ <title> · waiting for approval on Mac · <tool>" + [Stop]. On `approval_resolved` the message is edited to "approved on Mac" / "denied on Mac".
8. [Open] buttons are callback buttons: the daemon sets the per-chat menu button target to that session, then the user opens the Mini App from the menu button. Notification messages never embed tunnel URLs (they would break on tunnel restart).

## Mini App

Opens on the most recently touched/selected session; follows Telegram theme params; phone-first.

1. **Sessions** — cards: title, project, model, status (🟢 working, ⚪ idle, ❓ waiting, ⚫ offline), cost, context %, last activity.
2. **Session view** — tabs:
   - Chat: transcript, tool calls as collapsible one-line cards, thinking hidden; composer at bottom.
   - Activity: todo progress, current tool, subagent roster (status, model, task); tap ⇒ subagent transcript.
   - Info: model, thinking level, mode, cost, tokens, context bar.
3. **Controls sheet** — model picker (from OMP model registry), thinking level, mode toggles (plan/goal/loop), Compact (optional focus), Stop, Remote off.
4. **Request banner** — native rendering of the agent's `ask` HTML form (radio, checkbox, select, text, textarea, number; sanitized, no scripts), and plan review with choice buttons. Approval waits shown read-only ("waiting on Mac").

Out of scope: file browser, diff viewer, session start/resume, bash/python/skills from phone.

## Security

- Telegram: process updates only from `ALLOWED_USER_ID` in its private chat; drop everything else silently.
- Mini App API: every request validates Telegram `initData` HMAC against the bot token, `auth_date` ≤ 24 h, and user id; otherwise 401. Server bound to `127.0.0.1`.
- Socket `~/.omp/remote/daemon.sock` mode `0600`; directory `0700`.
- Bot token in `~/.omp/remote/.env` mode `0600`.
- Outbound Telegram text passes a secret redactor (token/key/password patterns) before send.

## Error handling

| Failure | Behavior |
|---|---|
| Daemon down at `/remote on` | TUI notice, retry every 5 s for 60 s; session unaffected |
| Daemon restart | Extensions reconnect with same session id ⇒ same topic |
| TUI exits / Mac sleeps | Socket drop ⇒ session ⚫ offline, status message "session offline"; commands to it answered "session offline" immediately |
| Command fails | Error `ack` ⇒ error text in topic / Mini App toast |
| Telegram 429 | Honor `retry_after`; edits coalesced |
| Edit fails (message too old/deleted) | Send a new message instead |
| Tunnel down | Chat fully functional; Mini App unavailable; menu button re-pointed when tunnel returns |

## Testing

Unit (`bun test`, no network, no real OMP):
- Protocol encode/decode, partial lines, unknown-type rejection.
- Daemon core: topic map persistence and reuse, edit throttle ≤ 1/3 s, first-answer-wins arbitration, offline handling, non-allowlisted updates ignored, approval-waiting message lifecycle.
- Telegram adapter against a fake Bot API server: expected `createForumTopic`/`sendMessage`/`editMessageText`/`setChatMenuButton` calls, 429 `retry_after`.
- `initData` validation: valid passes; tampered hash, expired `auth_date`, wrong user fail.
- Extension against a fake `pi`/`ctx`: each command maps to the correct API call; events map to protocol messages; ask interception returns the block reason on remote answer and `undefined` on "Answer here instead".
- Ask form parsing: HTML form ⇒ field model (single-choice detection for chat buttons), answer serialization.

Live acceptance (manual, real phone):
1. Daemon + real TUI, `/remote on` ⇒ topic appears.
2. Prompt from phone ⇒ 👀, edited status message, ✅ notification.
3. Model switch and compact from phone ⇒ TUI footer reflects them.
4. Agent `ask` answered from the phone (chat button and Mini App form); a Mac-side approval shows ⏸ on the phone and flips to "approved on Mac".
5. Mini App opens via tunnel and sends a prompt.
6. TUI closed ⇒ session ⚫ offline.

## API spike results (OMP 18.22, 2026-11-17)

- Present on `pi`: `sendUserMessage`, `setModel`, `setThinkingLevel`, `getThinkingLevel`, `registerCommand`, `on`. Present on `ctx`: `abort`, `compact`, `isIdle`, `getContextUsage`, `models`, `sessionModes`, `resolvePlanReview`, `getPendingPlanReview`, `ui.select`, `ui.setStatus`, `ui.notify`.
- `agent_end` payload: `{ type, messages }`; `turn_end`: `{ type, turnIndex, message, toolResults }`.
- `tool_approval_requested`: `{ type, sessionId, toolName, toolCallId, approvalMode }`; `tool_approval_resolved` adds `approved`, `reason`. No answering API.
- `tool_call` handlers time out at 30 s (fail closed) unless awaiting an extension UI dialog.
- `ask` tool input is `{ html: "<form>…</form>" }`; blocking it with a reason delivers that reason to the model, which treats it as the answer.
- `ask` is unavailable in print mode; tests use `--mode rpc-ui --no-ui`.
- `ctx.ui.select(title, options, { signal })`: aborting the signal cancels the dialog and resolves `undefined`.
- Session id: `ctx.sessionManager.getSessionId()`.
