#!/usr/bin/env bash
# Runs the Mini App's Cloudflare quick tunnel as a launchd user agent: it starts at login, restarts when it
# dies, and does not depend on a terminal tab (quitting the terminal used to take the Mini App down).
# The daemon finds the tunnel through its metrics port and points the bot's menu button at the new address.
set -euo pipefail
cloudflared="$(command -v cloudflared)"
label="com.remote-omp.tunnel"
plist="$HOME/Library/LaunchAgents/$label.plist"
logdir="$HOME/.omp/remote"
mkdir -p "$logdir" && chmod 700 "$logdir"
# Same command as tunnelCommand() in src/daemon/tunnel.ts: HTTP/2 because QUIC hangs behind the Mac's VPN.
cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$cloudflared</string><string>tunnel</string><string>--no-autoupdate</string>
    <string>--protocol</string><string>http2</string>
    <string>--metrics</string><string>127.0.0.1:4123</string>
    <string>--url</string><string>http://127.0.0.1:4122</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$logdir/tunnel.log</string>
  <key>StandardErrorPath</key><string>$logdir/tunnel.log</string>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "loaded $label; logs: $logdir/tunnel.log"
