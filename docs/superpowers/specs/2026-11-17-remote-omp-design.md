# remote-omp — Design

Date: 2026-11-17
Status: approved in brainstorming, pending written-spec review

## Goal

Control live OMP (v18.22) TUI sessions running on the MacBook from a phone via Telegram, with parity for the core in-terminal controls (prompt, steer, stop, model, thinking level, compact, modes, answering agent requests, tool approvals) and notifications when a turn finishes or the agent needs input.

## Decisions

| Topic | Decision |
|---|---|
| Surface | Chat-first (one topic per session in the bot DM) + Telegram Mini App for depth |
| Session scope | Only live TUI sessions explicitly opted in with `/remote on`. No headless start/resume from phone. No `caffeinate`; sleeping Mac ⇒ sessions offline. |
| Notifications | Buzz on: turn done, agent needs you, error. One silent status message per turn, edited in place. |
| Mini App reachability | Cloudflare quick tunnel started by the user; daemon discovers hostname via cloudflared metrics port and re-points the bot menu button (iapply pattern, `../iapply/src/mastra/board/tunnel.ts`). No domain. |
| Remote approvals | Allowed; writes/bash require two taps (Approve → shows full command → Confirm). |
| Architecture | OMP extension per session + one local daemon over a Unix socket. Rejected: building on `/collab` (guests cannot run `/model`, `/compact`; depends on internal relay protocol); extension-only (one long-poll consumer per bot token, no shared Mini App host). |

## Components

Stack: TypeScript on Bun. One repo, three parts plus a shared protocol module.

### `extension/`
Loaded by every OMP TUI process. Dormant until `/remote on`.
- Registers `/remote on|off|status`.
- When on: connects to `~/.omp/remote/daemon.sock`, sends `hello`, forwards session events, executes daemon commands through the extension API.
- API surface used: `pi.registerCommand`, `pi.on("turn_start"|"turn_end"|"agent_end"|tool lifecycle|"auto_compaction_*"|plan_review_requested|...)`, `pi.sendUserMessage` (steer vs new turn via `deliverAs`), `pi.setModel`, `pi.setThinkingLevel`, `ctx.compact`, `ctx.sessionModes.set`, `ctx.resolvePlanReview`, abort, ask/approval answering hooks.
- Never blocks the session: daemon unavailable ⇒ status line notice, background retry every 5 s for up to 60 s, then `/remote` reports off.

### `daemon/`
Single process, launchd user agent (starts at login).
- Session registry (connected extensions, last-known state, bounded in-memory event ring per session).
- Telegram bot via long-polling (`getUpdates`), DM private-chat topics (Bot API 9.4): one topic per session id.
- Persists only `~/.omp/remote/topics.json` (session id → topic id).
- Mini App HTTP server + JSON API bound to `127.0.0.1` only.
- Tunnel watcher: polls cloudflared metrics port (20 s; 5 s while none found), on hostname change calls `setChatMenuButton` for the allowed chat (immediate) and bot-wide default.
- Logic core (registry, topic map, throttling, request arbitration, approval state machine) separated from I/O adapters (Telegram, socket, HTTP) for testability.

### `miniapp/`
Static assets served by the daemon. Polls daemon API every 2–3 s while visible (quick tunnels do not support SSE).

### Protocol (`protocol/`)
Newline-delimited JSON over Unix socket (`0600`).
- Extension → daemon: `hello {sessionId, title, cwd, model, thinking}`, `event {kind, ...}` (turn_start, text, tool_start, tool_end, todos, cost, error, turn_done {summary, costUsd, durationMs}), `request {requestId, kind: ask|plan|approval, payload}`, `request_settled {requestId, by: mac|remote}`, `bye`.
- Daemon → extension: `command {commandId, kind: prompt|abort|set_model|set_thinking|compact|mode|answer|resolve_plan|approve|deny, args}`.
- Extension → daemon: `ack {commandId, ok, error?}`.
- Unknown message types are rejected and logged; partial lines buffered.

## Data flow

1. `/remote on` → `hello`. Daemon creates a topic `"<project> · <model>"` only for unseen session ids; known ids reuse the stored topic.
2. User message in topic → `command prompt`. Agent busy ⇒ delivered as steer; idle ⇒ new turn. Daemon reacts 👀 on ack ok, replies with error text on ack failure.
3. Topic slash commands: `/model`, `/think`, `/compact [focus]`, `/stop`, `/plan`, `/goal`, `/status` → protocol commands; result reported inline (✓ or error).
4. During a turn: one silent status message, edited ≤ 1 per 3 s: current tool, todo progress, elapsed, cost. Finalized to a done line at turn end.
5. Turn done: separate notifying message `✅ <title> · turn done · <duration> · $<cost>` + last reply truncated to 800 chars + buttons [Compact] [Model] [📄 Full reply] [Open]. Full reply is sent split at 4096-char boundaries.
6. Requests (ask / plan review / approval): ❓ message with inline buttons. First answer wins (phone or Mac). Answered on Mac ⇒ message edited to "answered on Mac", buttons removed.
7. Approvals for writes/bash: Approve → message edited to show full command + [Confirm] [Cancel]; only Confirm sends `approve`.
8. [Open] buttons are callback buttons: the daemon sets the per-chat menu button target to that session, then the user opens the Mini App from the menu button. Notification messages never embed tunnel URLs (they would break on tunnel restart).

## Mini App

Opens on the most recently touched/selected session; follows Telegram theme params; phone-first.

1. **Sessions** — cards: title, project, model, status (🟢 working, ⚪ idle, ❓ waiting, ⚫ offline), cost, context %, last activity.
2. **Session view** — tabs:
   - Chat: transcript, tool calls as collapsible one-line cards, thinking hidden; composer at bottom.
   - Activity: todo progress, current tool, subagent roster (status, model, task); tap ⇒ subagent transcript.
   - Info: model, thinking level, mode, cost, tokens, context bar.
3. **Controls sheet** — model picker (from OMP model registry), thinking level, mode toggles (plan/goal/loop), Compact (optional focus), Stop, Remote off.
4. **Request banner** — native rendering of ask forms, plan review, approval with two-tap confirm.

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
- Daemon core: topic map persistence and reuse, edit throttle ≤ 1/3 s, first-answer-wins arbitration, two-tap approval state machine, offline handling, non-allowlisted updates ignored.
- Telegram adapter against a fake Bot API server: expected `createForumTopic`/`sendMessage`/`editMessageText`/`setChatMenuButton` calls, 429 `retry_after`.
- `initData` validation: valid passes; tampered hash, expired `auth_date`, wrong user fail.
- Extension against a fake `pi`/`ctx`: each command maps to the correct API call; events map to protocol messages.

Live acceptance (manual, real phone):
1. Daemon + real TUI, `/remote on` ⇒ topic appears.
2. Prompt from phone ⇒ 👀, edited status message, ✅ notification.
3. Model switch and compact from phone ⇒ TUI footer reflects them.
4. Bash approval answered via two-tap confirm.
5. Mini App opens via tunnel and sends a prompt.
6. TUI closed ⇒ session ⚫ offline.

## Pre-implementation spike

Before building, verify on OMP 18.22 that each relied-on extension API exists and behaves as assumed: `setModel`, `setThinkingLevel`, `ctx.compact`, `sendUserMessage` steer while streaming, abort, `agent_end` payload (final text, cost, duration), ask-tool and tool-approval request interception/answering, plan review resolution, `sessionModes`. Any missing API is reported to the user before designing around it.
