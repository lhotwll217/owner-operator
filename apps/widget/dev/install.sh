#!/usr/bin/env bash
# Install oo-widget as a macOS LaunchAgent so the menu bar glance is ALWAYS there —
# relaunched at login and if it ever crashes. Re-run anytime to pick up a rebuild.
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
LABEL="com.owner-operator.widget"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DAEMON_LABEL="com.owner-operator.daemon"
DAEMON_PLIST="$HOME/Library/LaunchAgents/$DAEMON_LABEL.plist"
BIN="$DIR/.build/release/oo-widget"
WIDGET_JOB="gui/$UID/$LABEL"
OO_HOME="${OO_HOME:-$HOME/.owner-operator}"

echo "building release…"
( cd "$DIR" && swift build -c release >/dev/null )

mkdir -p "$HOME/Library/LaunchAgents"
mkdir -p "$OO_HOME"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$BIN</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>EnvironmentVariables</key>
  <dict><key>OO_HOME</key><string>$OO_HOME</string></dict>
</dict>
</plist>
EOF

# Remove supervision before stopping copies, so KeepAlive cannot respawn the old widget.
launchctl bootout "$WIDGET_JOB" 2>/dev/null || true
pkill -u "$UID" -x 'oo-widget' || [[ $? = 1 ]]
launchctl enable "$WIDGET_JOB"
launchctl bootstrap "gui/$UID" "$PLIST"
WIDGET_PID="$(launchctl kickstart -p "$WIDGET_JOB")"
deadline=$((SECONDS + 5))
until widget_pids="$(pgrep -u "$UID" -x 'oo-widget')" && [[ "$widget_pids" = "$WIDGET_PID" ]]; do
  if (( SECONDS >= deadline )); then
    echo "install: expected widget PID $WIDGET_PID alone, found ${widget_pids:-none}" >&2
    exit 1
  fi
  sleep 0.1
done

cat > "$DAEMON_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$DAEMON_LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$ROOT/oo</string><string>daemon</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <!-- launchd agents get a minimal PATH; the oo launcher resolves node via env. -->
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>OO_HOME</key>
    <string>$OO_HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$OO_HOME/daemon.log</string>
  <key>StandardErrorPath</key><string>$OO_HOME/daemon.log</string>
</dict>
</plist>
EOF

launchctl unload "$DAEMON_PLIST" 2>/dev/null || true
launchctl load "$DAEMON_PLIST"
launchctl kickstart -k "gui/$UID/$DAEMON_LABEL" 2>/dev/null || true
echo "loaded $LABEL and $DAEMON_LABEL — widget + daemon now survive logout/reboot."
echo "remove it with: dev/uninstall.sh"
