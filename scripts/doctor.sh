#!/usr/bin/env bash
# Checks a remote-omp install end to end and prints one line per check: ✓ ok, ! optional/warning, ✗ broken.
# Safe to run any time; it changes nothing and never prints secrets. Exit status 1 when something is broken.
set -uo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
dir="$HOME/.omp/remote"
env_file="$dir/.env"
uid="$(id -u)"
failed=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$1"; }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; failed=1; }
envval() { [ -f "$env_file" ] && sed -n "s/^$1=//p" "$env_file" | tail -1 | tr -d "\"'" || true; }

echo "Tools"
command -v bun >/dev/null && ok "bun $(bun --version)" || bad "bun not found (https://bun.sh)"
if command -v omp >/dev/null; then
  v="$(omp --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
  major="${v%%.*}"; rest="${v#*.}"; minor="${rest%%.*}"
  if [ -n "$v" ] && { [ "$major" -gt 19 ] || { [ "$major" -eq 19 ] && [ "$minor" -ge 4 ]; }; }; then ok "omp $v"; else bad "omp $v is older than 19.4 (brew upgrade omp)"; fi
else bad "omp not found (https://omp.sh)"; fi
command -v cloudflared >/dev/null && ok "cloudflared $(cloudflared --version 2>/dev/null | awk '{print $3}')" || bad "cloudflared not found (brew install cloudflared)"
command -v macmon >/dev/null && ok "macmon (Mac readings)" || warn "macmon not found: no Mac readings on the home screen (brew install macmon)"

echo "Config ($env_file)"
if [ -f "$env_file" ]; then
  mode="$(stat -f %Lp "$env_file")"
  [ "$mode" = "600" ] && ok "permissions 600" || bad "permissions $mode; the daemon refuses it: chmod 600 $env_file"
  token="$(envval TELEGRAM_BOT_TOKEN)"; user="$(envval TELEGRAM_ALLOWED_USER_ID)"
  [ -n "$token" ] && ok "TELEGRAM_BOT_TOKEN set" || bad "TELEGRAM_BOT_TOKEN missing"
  [[ "$user" =~ ^[0-9]+$ ]] && ok "TELEGRAM_ALLOWED_USER_ID set" || bad "TELEGRAM_ALLOWED_USER_ID missing or not a number"
  if [ -n "$token" ]; then
    me="$(curl -s -m 10 "https://api.telegram.org/bot$token/getMe")"
    case "$me" in
      *'"ok":true'*) ok "bot token valid: @$(printf '%s' "$me" | sed -n 's/.*"username":"\([^"]*\)".*/\1/p')" ;;
      *'"ok":false'*) bad "Telegram rejects the bot token" ;;
      *) warn "could not reach api.telegram.org to check the token" ;;
    esac
  fi
else bad "missing: cp $repo/.env.example $env_file && chmod 600 $env_file"; fi

echo "Extension"
shim="$HOME/.omp/agent/extensions/remote-omp.ts"
if [ -f "$shim" ] && grep -q "$repo/src/extension/index.ts" "$shim"; then ok "shim points at $repo"
elif [ -f "$shim" ]; then bad "shim points elsewhere: $(cat "$shim") (re-run scripts/install-extension.sh)"
else bad "not installed (scripts/install-extension.sh)"; fi

echo "Daemon"
if launchctl print "gui/$uid/com.remote-omp.daemon" 2>/dev/null | grep -q 'state = running'; then ok "launchd agent running"; else bad "launchd agent not running (scripts/install-daemon.sh; log $dir/daemon.log)"; fi
port="$(envval HTTP_PORT)"; port="${port:-4122}"
code="$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/")"
[ "$code" = "200" ] && ok "Mini App served on 127.0.0.1:$port" || bad "nothing on 127.0.0.1:$port (HTTP $code)"
if [ "$code" = "200" ] && [ -n "${token:-}" ] && [ -n "${user:-}" ]; then
  api="$(cd "$repo" && TELEGRAM_BOT_TOKEN="$token" TELEGRAM_ALLOWED_USER_ID="$user" HTTP_PORT="$port" bun -e "
    import { sign } from './test/daemon/http/sign'
    const init = sign({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: Number(process.env.TELEGRAM_ALLOWED_USER_ID) }) }, process.env.TELEGRAM_BOT_TOKEN)
    const r = await fetch('http://127.0.0.1:' + process.env.HTTP_PORT + '/api/sessions', { headers: { 'x-telegram-init-data': init } })
    const j = await r.json().catch(() => ({}))
    console.log(r.status, (j.sessions ?? []).length)" 2>/dev/null)"
  case "$api" in
    "200 "*) ok "signed API call accepted; ${api#200 } session(s) with /remote on" ;;
    *) bad "signed API call failed ($api): token or user id differ from what the daemon loaded? restart it" ;;
  esac
fi
grep -q 'telegram ready as' "$dir/daemon.log" 2>/dev/null && ok "Telegram connected ($(grep -o 'telegram ready as @[^ ]*' "$dir/daemon.log" | tail -1 | sed 's/telegram ready as //'))" || warn "daemon has not reached Telegram yet ($dir/daemon.log)"

echo "Tunnel"
if launchctl print "gui/$uid/com.remote-omp.tunnel" 2>/dev/null | grep -q 'state = running'; then ok "launchd agent running"; else bad "launchd agent not running (scripts/install-tunnel.sh; log $dir/tunnel.log)"; fi
mport="$(envval TUNNEL_METRICS_PORT)"; mport="${mport:-4123}"
ready="$(curl -s -m 5 "http://127.0.0.1:$mport/ready" | sed -n 's/.*"readyConnections":\([0-9]*\).*/\1/p')"
[ "${ready:-0}" -gt 0 ] && ok "$ready edge connection(s)" || bad "no edge connections (metrics 127.0.0.1:$mport; see $dir/tunnel.log)"
host="$(envval TUNNEL_HOSTNAME)"
[ -z "$host" ] && host="$(curl -s -m 5 "http://127.0.0.1:$mport/quicktunnel" | sed -n 's/.*"hostname":"\([^"]*\)".*/\1/p')"
if [ -n "$host" ]; then
  pcode="$(curl -s -m 15 -o /dev/null -w '%{http_code}' "https://$host/")"
  [ "$pcode" = "200" ] && ok "https://$host/ answers" || bad "https://$host/ answers HTTP $pcode (530 = Cloudflare cannot reach the tunnel)"
else bad "no public address yet"; fi

echo
[ "$failed" = 0 ] && echo "All good. Open the bot in Telegram and send /sessions." || echo "Something is broken: see the ✗ lines."
exit "$failed"
