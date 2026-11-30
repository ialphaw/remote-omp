# remote-omp

Control live OMP TUI sessions from your phone: Telegram pings you with short cards, the Mini App is where you chat.

## Setup

1. @BotFather: `/newbot`. Leave Threaded Mode **off** (all cards go to one plain chat).
2. `~/.omp/remote/.env` (`chmod 600`):
   ```
   TELEGRAM_BOT_TOKEN=...
   TELEGRAM_ALLOWED_USER_ID=...   # your numeric Telegram id
   # optional
   REMOTE_OMP_SUMMARY_MODEL=haiku # model for one-line turn summaries
   REMOTE_OMP_SUMMARY=off         # use the reply's first sentence instead
   OMP_BIN=/opt/homebrew/bin/omp  # if launchd cannot find omp
   ```
3. `bun install && ./scripts/install-extension.sh && ./scripts/install-daemon.sh`
4. Mini App tunnel: `./scripts/install-tunnel.sh` runs it as the launchd agent `com.remote-omp.tunnel`
   (starts at login, restarts when it dies, survives closing the terminal; log `~/.omp/remote/tunnel.log`).
   - Recommended, your own domain on Cloudflare: a fixed address and four edge connections, so one dropped
     connection does not take the app down. Once: `cloudflared tunnel login`, `cloudflared tunnel create remote-omp`,
     `cloudflared tunnel route dns remote-omp omp.example.com`; then in `~/.omp/remote/.env`
     `TUNNEL_HOSTNAME=omp.example.com` (and `TUNNEL_METRICS_PORT=4124` if another cloudflared uses 4123).
   - Without `TUNNEL_HOSTNAME`, a quick tunnel (`*.trycloudflare.com`): one connection, no uptime guarantee
     (Cloudflare "Error 1033" when it drops), a new address on every start.

   The daemon finds the tunnel on its metrics port and points the bot's menu button at it.

## Use

- In an OMP session: `/remote on` (`off`, `status`).
- Telegram sends only cards, each with an **Open** button into that session:
  ✅ finished (time, cost, one-line summary; silent if you viewed the session in the last minute),
  🟡 needs you (a question, a plan review, or an approval waiting on the Mac), 🔴 error.
  `/sessions` (or any message) lists sessions with Open buttons.
- The Mini App (menu button, or Open): session list with "needs you" first; chat with prompts/steering,
  answers to the agent's questions and plan reviews, tool calls with output and images, Stop/Model/Compact/Mode, and an info sheet (todos, subagents, cost).
- Tool approvals are answered on the Mac only (OMP 18.22 has no extension API to answer them); the phone can Stop.
- Summaries: the last reply (secrets redacted, ≤6,000 chars) is sent through `omp -p --model haiku`, i.e. to the provider OMP already uses; on failure or after 20 s the first sentence is used.

## Operations

- Logs: `~/.omp/remote/daemon.log`
- Restart: `launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon`
- Checks: `bun run check` runs every test, the type check, and a syntax check of the Mini App. The pre-commit hook runs it on every commit; enable it once per clone with `git config core.hooksPath .githooks`.
- Phone tests: `bun run test:phone` (`test/e2e/`).
  - They run the real Mini App and daemon HTTP handler in headless Google Chrome set up like an iPhone: touch, a 390×844 screen, a virtual keyboard that opens when the message box is focused, and iOS's rule that drops a tap when the page changes during it.
  - Every fix or feature that touches what you do on the phone adds one test there.
