# Installing remote-omp: a runbook for coding agents

> **Human:** you don't need to read this. Give your agent this one line:
> *"Install remote-omp on this Mac by following https://github.com/ialphaw/remote-omp/blob/main/INSTALL.md."*
> It will ask you for three things only you can do: create a Telegram bot, tell it your Telegram id, and (optionally) log in to Cloudflare.

**Agent:** follow the steps in order. Each step ends with a **Check**; do not go on until it passes. Steps marked
**🙋 HUMAN** need the user. Ask them, wait, and continue with their answer.

## Ground rules

- **Never print or log secrets.** That means the bot token, the contents of `~/.omp/remote/.env`, and `~/.cloudflared/*.json`. Write the token straight into the env file; don't echo it back in a summary.
- **Only touch what this runbook names:** `~/.omp/remote/`, `~/.omp/agent/extensions/remote-omp.ts`, `~/Library/LaunchAgents/com.remote-omp.*.plist`, and the clone itself.
- **Don't restart the user's running OMP sessions.** Tell them which ones need a restart.
- **Stop on an unexpected failure.** Show the user the failing command and its output (with secrets removed), and ask how to proceed.

## 1. Preflight

```sh
sw_vers -productVersion            # macOS (launchd is required; Linux is not supported)
bun --version                      # any recent Bun
omp --version                      # 19.4 or newer
cloudflared --version
```

Install what is missing with Homebrew: `brew install oven-sh/bun/bun cloudflared`, `brew install can1357/tap/omp`, or `brew upgrade omp` if OMP is older than 19.4.
Optional: `brew install macmon` adds the Mac's temperatures and load to the home screen.

**Check:** all four commands print a version, and OMP's is 19.4 or newer.

## 2. Get the code

Clone to a **permanent** place. The OMP extension and the launchd agent point at this path, so moving or deleting the folder breaks the install.

```sh
git clone https://github.com/ialphaw/remote-omp.git ~/remote-omp   # or a path the user prefers
cd ~/remote-omp && bun install
```

**Check:** `ls ~/remote-omp/src/daemon/main.ts` exists, and `bun install` exited 0.

## 3. 🙋 HUMAN: create the Telegram bot

Ask the user to do this and send you two values:

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, pick a name and username, and copy the **token** (`123456789:AA…`). Leave *Threaded Mode* **off**.
2. Get their **numeric Telegram user id**, for example from [@userinfobot](https://t.me/userinfobot). Only this user will be able to use the bot.

Then write the config:

```sh
mkdir -p ~/.omp/remote && chmod 700 ~/.omp/remote
cp ~/remote-omp/.env.example ~/.omp/remote/.env
chmod 600 ~/.omp/remote/.env
```

Set `TELEGRAM_BOT_TOKEN=` and `TELEGRAM_ALLOWED_USER_ID=` in `~/.omp/remote/.env`, editing the file directly. Don't put the token on a command line that gets echoed.

**Check:** the token is valid. Print only the result, never the token:

```sh
( set -a; . ~/.omp/remote/.env; set +a
  curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getMe" | grep -o '"ok":true,.*"username":"[^"]*"' )
```

It must print `"ok":true` and the bot's username. `stat -f %Lp ~/.omp/remote/.env` must print `600`, because the daemon refuses a file others can read.

## 4. Publish the Mini App (Cloudflare tunnel)

Telegram opens the Mini App over HTTPS, so the local app needs a public address. Ask the user which they want:

- **A. 🙋 Their own domain on Cloudflare (recommended).** A fixed address and four connections.
- **B. A quick tunnel.** It needs no account, but it has one connection, no uptime guarantee, and a new address after every restart. Fine for a try-out.

First check whether port 4123 is free: `lsof -nP -iTCP:4123 -sTCP:LISTEN`. If something already listens there, for example another cloudflared, add `TUNNEL_METRICS_PORT=4124` to `~/.omp/remote/.env`, or another free port.

**A. Own domain:**

```sh
cloudflared tunnel login                              # 🙋 opens a browser: the user picks the domain's zone
cloudflared tunnel create remote-omp                  # skip if `cloudflared tunnel list` already shows remote-omp
cloudflared tunnel route dns remote-omp omp.<their-domain>
echo 'TUNNEL_HOSTNAME=omp.<their-domain>' >> ~/.omp/remote/.env
~/remote-omp/scripts/install-tunnel.sh
```

**B. Quick tunnel:**

```sh
~/remote-omp/scripts/install-tunnel.sh
```

**Check:** within about 20 seconds, `curl -s 127.0.0.1:4123/ready` shows `"readyConnections"` of at least 1. Use your `TUNNEL_METRICS_PORT` if you set one. If it stays at 0, read `~/.omp/remote/tunnel.log`. A VPN that blocks outbound port 7844 is the usual cause; ask the user to switch VPN server or turn it off.

## 5. Install the extension and the daemon

```sh
~/remote-omp/scripts/install-extension.sh   # writes ~/.omp/agent/extensions/remote-omp.ts (a one-line re-export)
~/remote-omp/scripts/install-daemon.sh      # launchd agent com.remote-omp.daemon, starts at login
```

**Check:** `tail -5 ~/.omp/remote/daemon.log` shows `remote-omp daemon up`, `tunnel found: https://…` and `telegram ready as @<bot>`. The Telegram line can take a few seconds.

## 6. Verify end to end

```sh
~/remote-omp/scripts/doctor.sh
```

**Check:** every line is ✓, and it exits 0. A `!` line is optional, for example macmon. For each ✗, the line says what to run.

## 7. 🙋 HUMAN: first use

Tell the user:

1. **In Telegram,** open the bot and send `/sessions`. The bot answers, and the menu button (bottom left) opens the Mini App.
2. **In an OMP session,** type `/remote on`. OMP sessions that were already running when you installed must be restarted first: quit, run `omp -r`, then `/remote on`.
3. **In the Mini App,** the session appears. Tap it to see the chat.

**Check:** `~/remote-omp/scripts/doctor.sh` now reports at least 1 session with `/remote on`.

Done. Report what you installed, the Mini App address, and anything that was a `!` in the doctor output.

---

## Updating

```sh
cd ~/remote-omp && git pull && bun install
launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon
```

The Mini App updates when it is reopened. If the update changed `src/extension/` or `src/protocol/`, each OMP session needs `omp -r` and `/remote on`; the app labels those sessions "runs older remote code".

## Uninstalling

```sh
for a in daemon tunnel; do
  launchctl bootout gui/$(id -u)/com.remote-omp.$a 2>/dev/null
  rm -f ~/Library/LaunchAgents/com.remote-omp.$a.plist
done
rm -f ~/.omp/agent/extensions/remote-omp.ts
rm -rf ~/.omp/remote            # config, logs, uploads: ask the user first
```

The user can delete the bot in @BotFather (`/deletebot`) and the tunnel with `cloudflared tunnel delete remote-omp`.
