# remote-omp

Control live OMP TUI sessions from Telegram: one topic per session in your bot DM, plus a Mini App.

## Setup

1. @BotFather: `/newbot`, then Bot Settings → Threaded Mode → on.
2. `~/.omp/remote/.env` (`chmod 600`):
   ```
   TELEGRAM_BOT_TOKEN=...
   TELEGRAM_ALLOWED_USER_ID=...   # your numeric Telegram id
   ```
3. `bun install && ./scripts/install-extension.sh && ./scripts/install-daemon.sh`
4. Mini App tunnel (keep running):
   ```
   cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:4123 --url http://127.0.0.1:4122
   ```
   The daemon finds it and points the bot's menu button at it; restarting the tunnel is fine.

## Use

- In an OMP session: `/remote on` (`off`, `status`).
- In the session's topic: reply to prompt or steer; `/stop`, `/compact [focus]`, `/model [name]`, `/think [level]`,
  `/plan [on|off]`, `/goal <objective>|pause|resume|drop`, `/loop [prompt]|off`, `/status`, `/sessions`, `/remote_off`, `/help`.
- Notifications: turn done, the agent asking you, plan reviews, errors, and tool approvals waiting on the Mac.
- The agent's `ask` questions can be answered from the phone (buttons, free-text reply, or the Mini App).
- Tool approvals are answered on the Mac only (OMP 18.22 has no extension API to answer them); the phone can Stop.
- The Mini App (menu button **OMP**): session list, transcript, todos, subagents, model/thinking/mode controls.

## Operations

- Logs: `~/.omp/remote/daemon.log`
- Restart: `launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon`
- Tests: `bun test`; types: `bunx tsc --noEmit`
