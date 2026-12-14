<div align="center">

# remote-omp

**Your [OMP](https://omp.sh) coding sessions, in your pocket.**

Turn on `/remote` in a terminal session on your Mac, then follow it, steer it and answer it from a Telegram Mini App on your phone.

![macOS](https://img.shields.io/badge/macOS-launchd-000?logo=apple&logoColor=white)
![Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun&logoColor=black)
![OMP](https://img.shields.io/badge/OMP-%E2%89%A5%2019.4-4b6bfb)
![Telegram](https://img.shields.io/badge/Telegram-Mini%20App-26a5e4?logo=telegram&logoColor=white)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

<table>
  <tr>
    <td align="center"><img src="docs/images/home.png" width="200" alt="Home: Mac readings, AI usage, sessions"><br><sub><b>Every session at a glance</b></sub></td>
    <td align="center"><img src="docs/images/chat.png" width="200" alt="A working session: tools, reply, todos"><br><sub><b>Watch and steer a run</b></sub></td>
    <td align="center"><img src="docs/images/ask.png" width="200" alt="The agent asks a question"><br><sub><b>Answer when it needs you</b></sub></td>
    <td align="center"><img src="docs/images/usage.png" width="200" alt="Usage per AI account"><br><sub><b>Know your limits</b></sub></td>
  </tr>
</table>

</div>

---

## Why

Long agent runs end, stall on a question, or go the wrong way while you're away from the desk. remote-omp keeps you in the loop
without a laptop. Telegram pings you when a session finishes, fails or needs you. One tap opens that session in a Mini App, where
you can read what happened and tell the agent what to do next. It runs in the terminal you left, with nothing copied anywhere.

## What you can do from the phone

| | |
|---|---|
| **Get pinged** | Short Telegram cards: ✅ finished (time, cost, one-line summary), 🟡 needs you (a question, a plan review, an approval), 🔴 error. Each card has an **Open** button. |
| **See every session** | The ones that need you come first, each with a live status: working, idle or offline. |
| **Chat and steer** | Send prompts, or steer a running turn. A message sent while the agent is busy shows as *Queued* until the agent reads it. |
| **Attach and dictate** | Add photos and files to a prompt, or dictate it: 🎙 transcribes through your OMP ChatGPT (Codex) login. |
| **Read like on the Mac** | Markdown, tables, Mermaid diagrams, pictures from the Mac, and tool calls you can open for their command and output. You also see todo progress, subagents and background jobs. |
| **Answer the agent** | Reply to the agent's questions and plan reviews on the phone. |
| **Take the controls** | Stop, switch model or thinking level, compact, plan mode, loop, a side question (`/btw`), rename, and New session / Resume. |
| **Watch your Mac and your AI usage** | CPU and GPU temperature, load, power, memory and battery. Each AI account's limits, with reset times and pace. Turn accounts on or off. |

> **Not from the phone:** tool approval prompts. OMP gives extensions no way to answer them, so the phone tells you one is waiting and can **Stop** the run.

## How it works

```mermaid
flowchart LR
  subgraph Mac
    T1["OMP session<br/>(/remote on)"] -- unix socket --> D["remote-omp daemon<br/>launchd, 127.0.0.1:4122"]
    T2["OMP session<br/>(/remote on)"] -- unix socket --> D
    D -- serves --> M["Mini App<br/>(static files)"]
    C["cloudflared<br/>launchd"] -- forwards to --> D
  end
  D -- Bot API --> TG["Telegram"]
  TG -- cards + Open --> P["📱 Your phone"]
  P -- HTTPS --> CF["Cloudflare"] --> C
```

- **The extension** (`src/extension`) loads into every OMP session but stays silent until you type `/remote on` there. It then streams that session's events to the daemon and carries out commands from the phone.
- **The daemon** (`src/daemon`) is one small Bun process run by launchd. It keeps the state of each session, sends the Telegram cards, and serves the Mini App and its API on localhost.
- **The Mini App** (`src/miniapp`) is plain HTML, CSS and JS with no build step. A Cloudflare tunnel publishes it at an `https://` address. The daemon finds the tunnel itself and points the bot's menu button at it.

## Install

**Requirements:** macOS · [Bun](https://bun.sh) · [OMP](https://omp.sh) 19.4 or newer · [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) · a Telegram account.
Optional: [`macmon`](https://github.com/vladkens/macmon) for the Mac readings. A ChatGPT (Codex) login in OMP turns on voice input.

### 🤖 The easy way: ask your coding agent

Paste this into OMP, Claude Code, Codex or any agent that can run commands on your Mac:

```text
Install remote-omp on this Mac by following the runbook at
https://github.com/ialphaw/remote-omp/blob/main/INSTALL.md
Stop and ask me whenever it needs something only I can give (the bot token, my Telegram id, a Cloudflare login).
```

[`INSTALL.md`](INSTALL.md) is written for agents. It gives exact commands, a check after every step, and stops at the points only you can do: creating the bot and logging in to Cloudflare. Expect about five minutes of your own time.

### 🛠 By hand

1. **Create the bot.** In Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot` and copy the token. Leave *Threaded Mode* off.
2. **Find your Telegram user id**, for example by messaging [@userinfobot](https://t.me/userinfobot). Only this id can use the bot.
3. **Clone, install and configure:**
   ```sh
   git clone https://github.com/ialphaw/remote-omp.git && cd remote-omp
   bun install
   mkdir -p ~/.omp/remote && cp .env.example ~/.omp/remote/.env && chmod 600 ~/.omp/remote/.env
   $EDITOR ~/.omp/remote/.env          # TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID
   ```
4. **Publish the Mini App.** Pick one:
   - **Your own domain on Cloudflare (recommended):** a fixed address and four edge connections.
     ```sh
     cloudflared tunnel login
     cloudflared tunnel create remote-omp
     cloudflared tunnel route dns remote-omp omp.example.com
     echo 'TUNNEL_HOSTNAME=omp.example.com' >> ~/.omp/remote/.env
     ./scripts/install-tunnel.sh
     ```
   - **No domain:** just run `./scripts/install-tunnel.sh` for a quick tunnel (`*.trycloudflare.com`). It needs no account, but it has one connection, no uptime guarantee, and a new address after every restart.
5. **Install the extension and the daemon:**
   ```sh
   ./scripts/install-extension.sh      # a one-line shim in ~/.omp/agent/extensions/
   ./scripts/install-daemon.sh         # launchd agent com.remote-omp.daemon
   ```
   The daemon reads `~/.omp/remote/.env` when it starts. After you edit that file later, restart it: `launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon`.
6. **Check and try it.** `./scripts/doctor.sh` checks every piece and prints ✓ or ✗ for each. Then open your bot in Telegram and send `/sessions`. In any OMP session, type `/remote on` (a session started before the install needs a restart first: `omp -r`).

## Use

| Where | What |
|---|---|
| OMP | `/remote on` · `/remote off` · `/remote status` |
| Telegram | `/sessions`, or any message, lists your sessions with **Open** buttons. The menu button opens the Mini App. |
| Mini App | The chips over the message box: **Stop · Model · Compact · btw · Mode**. Everything else is in the Controls sheet (Model or Mode): thinking level, plan mode, loop, New session, Resume…. Typed `/new`, `/resume` and `/btw <question>` work too. |

Phone gestures: swipe right to go back, swipe an offline session left to remove it, pull a sheet down to close it, and hold a link to copy it.

## Configuration

Everything lives in `~/.omp/remote/.env`, which must be `chmod 600`. See [`.env.example`](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | **required** | Token from @BotFather. |
| `TELEGRAM_ALLOWED_USER_ID` | **required** | The only Telegram user the bot and Mini App answer. |
| `TUNNEL_HOSTNAME` | unset (quick tunnel) | Your named tunnel's address, e.g. `omp.example.com`. |
| `TUNNEL_METRICS_PORT` | `4123` | Port of cloudflared's metrics server. Change it if another cloudflared already uses 4123. |
| `HTTP_PORT` | `4122` | Local port of the daemon. |
| `REMOTE_OMP_SUMMARY_MODEL` | `haiku` | Model that writes the one-line summary on "finished" cards. |
| `REMOTE_OMP_SUMMARY` | on | `off` uses the reply's first sentence instead of asking a model. |
| `REMOTE_OMP_STT` | on | `off` hides voice input. |
| `OMP_BIN`, `MACMON_BIN` | found on `PATH` | Full paths, for when launchd cannot find them. |
| `OMP_AGENT_DB` | `~/.omp/agent/agent.db` | OMP's database, used by the account switches on the Usage screen. |

After changing it, restart the daemon: `launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon`.

## Security and privacy

- **One user.** Every API call must carry Telegram's signed `initData` for `TELEGRAM_ALLOWED_USER_ID`. The daemon checks it with your bot token and rejects anything older than 24 hours. The tunnel publishes only the static app files; the API answers nothing without that signature.
- **Opt-in per session.** A session is visible only after `/remote on`, and `/remote off` drops it again.
- **Localhost only.** The daemon listens on `127.0.0.1`. The only way in from outside is the Cloudflare tunnel, through that check.
- **Secrets redacted.** Text leaving the Mac (cards and summaries) passes through a redactor that masks tokens, keys and passwords.
- **Where data goes:** to Telegram (the cards), to Cloudflare (the tunnel), to the model provider OMP already uses (the one-line summaries; turn them off with `REMOTE_OMP_SUMMARY=off`), and to ChatGPT's transcription endpoint (voice input; `REMOTE_OMP_STT=off`). Files you send from the phone are saved under `~/.omp/remote/uploads/`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| The Mini App shows Cloudflare **530 / Error 1033** | The tunnel has no live connection. The daemon restarts it by itself after 3 minutes. To do it now: `launchctl kickstart -k gui/$(id -u)/com.remote-omp.tunnel`. Behind a VPN, try another server: the tunnel needs outbound port 7844. |
| A session says **"runs older remote code"** | The extension changed since that session started. Quit OMP there, run `omp -r`, then `/remote on`. |
| The bot doesn't answer | Read `~/.omp/remote/daemon.log`. `getUpdates failed` means the Mac can't reach Telegram. Check `TELEGRAM_ALLOWED_USER_ID`. |
| No Mac readings | `brew install macmon`, or set `MACMON_BIN`. |

Start with `./scripts/doctor.sh`: it checks the tools, the config, the extension, the daemon, a signed API call, and the tunnel from the outside.
Logs: `~/.omp/remote/daemon.log`, `~/.omp/remote/tunnel.log`, and `~/.omp/remote/perf.log` (timings reported by the phone).

## Development

```sh
git config core.hooksPath .githooks    # every commit runs the full check
bun run check                          # all tests + phone e2e + tsc + Mini App syntax
bun run test:phone                     # the Mini App on a simulated iPhone (needs Google Chrome)
```

The phone tests in `test/e2e/` drive the real Mini App and the daemon's HTTP handler in headless Chrome, set up like an iPhone: touch, a 390×844 screen, a virtual keyboard, and iOS's habit of dropping a tap when the page changes under it.
Working on the code with an agent? [`AGENTS.md`](AGENTS.md) has the rules and the verification loop.

| Changed | To see it |
|---|---|
| `src/miniapp/*` | Reopen the Mini App. The daemon serves the files straight from disk. |
| `src/daemon/*` | `launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon` |
| `src/extension/*`, `src/protocol/*` | In each OMP session: quit, `omp -r`, then `/remote on`. |

## License

[MIT](LICENSE) © Amirabbas Vaziri
