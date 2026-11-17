#!/usr/bin/env bash
# Installs remote-omp as a launchd user agent that starts at login and restarts on crash.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
bun="$(command -v bun)"
label="com.remote-omp.daemon"
plist="$HOME/Library/LaunchAgents/$label.plist"
logdir="$HOME/.omp/remote"
mkdir -p "$logdir" && chmod 700 "$logdir"
cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>$bun</string><string>run</string><string>$repo/src/daemon/main.ts</string></array>
  <key>WorkingDirectory</key><string>$repo</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$logdir/daemon.log</string>
  <key>StandardErrorPath</key><string>$logdir/daemon.log</string>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "loaded $label; logs: $logdir/daemon.log"
