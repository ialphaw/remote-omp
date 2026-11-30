#!/usr/bin/env bash
# Runs the Mini App's Cloudflare tunnel as a launchd user agent: it starts at login, restarts when it dies, and does
# not depend on a terminal tab (quitting the terminal used to take the Mini App down).
#
# With TUNNEL_HOSTNAME in ~/.omp/remote/.env it is the named tunnel `remote-omp` on your own domain: a fixed address
# and four edge connections. Create it once (needs `cloudflared tunnel login` for the domain's zone):
#   cloudflared tunnel create remote-omp
#   cloudflared tunnel route dns remote-omp omp.example.com
# Without it, a quick tunnel (*.trycloudflare.com): one connection, no uptime guarantee, a new address per start.
# The daemon finds the tunnel through its metrics port and points the bot's menu button at its address.
set -euo pipefail
cloudflared="$(command -v cloudflared)"
label="com.remote-omp.tunnel"
plist="$HOME/Library/LaunchAgents/$label.plist"
logdir="$HOME/.omp/remote"
mkdir -p "$logdir" && chmod 700 "$logdir"
envval() { [ -f "$logdir/.env" ] && sed -n "s/^$1=//p" "$logdir/.env" | tail -1 | tr -d "\"'" || true; }
hostname="$(envval TUNNEL_HOSTNAME)"
metrics="$(envval TUNNEL_METRICS_PORT)"
metrics="${metrics:-4123}"
# Same command as tunnelCommand() in src/daemon/tunnel.ts: HTTP/2 because QUIC hangs behind the Mac's VPN.
args=(tunnel --no-autoupdate --protocol http2 --metrics "127.0.0.1:$metrics")
if [ -n "$hostname" ]; then args+=(run --url http://127.0.0.1:4122 remote-omp); else args+=(--url http://127.0.0.1:4122); fi
{
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$cloudflared</string>
EOF
  for a in "${args[@]}"; do echo "    <string>$a</string>"; done
  cat <<EOF
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$logdir/tunnel.log</string>
  <key>StandardErrorPath</key><string>$logdir/tunnel.log</string>
</dict>
</plist>
EOF
} > "$plist"
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "loaded $label (${hostname:-quick tunnel}, metrics 127.0.0.1:$metrics); logs: $logdir/tunnel.log"
