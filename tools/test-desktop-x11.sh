#!/usr/bin/env bash
# Pick a folder and click a web link. Run inside a disposable X server and D-Bus session.
set -euo pipefail
app=${1:-dist/bloodvault}
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d)
export HOME="$root" XDG_CONFIG_HOME="$root/config" PATH="$root/bin:$PATH"
unset WAYLAND_DISPLAY
vault="$root/Café 100% notes"
mkdir -p "$vault" "$root/bin" "$XDG_CONFIG_HOME"
echo '[A web page](https://example.com/a?b=1&c=$HOME)' > "$vault/Note.md"
printf '#!/bin/sh\nprintf "%%s\\n" "$@" >> "%s/urls"\n' "$root" > "$root/bin/xdg-open"
chmod +x "$root/bin/xdg-open"
echo cancel > "$root/answer"
python3 "$here/fake-portal.py" "$root/calls" "$root/answer" &
portal=$!
"$app" &
pid=$!
trap 'kill "$pid" "$portal" 2>/dev/null || true' EXIT

fail() { echo "FAILED: $1"; import -window root shot-linux.png; exit 1; }
until_true() { for _ in {1..50}; do if "$@"; then return 0; fi; sleep 0.2; done; return 1; }
calls() { [ "$(cat "$root/calls" 2>/dev/null | wc -l)" -eq "$1" ]; }

window=$(timeout 30s xdotool search --sync --onlyvisible --name 'BloodVault' | head -1)
xdotool windowfocus --sync "$window"
sleep 2
xdotool key --delay 100 ctrl+shift+o
until_true calls 1 || fail 'the picker was not asked for'
sleep 1.5
# A portal that dies with the dialog open does not leave the picker stuck.
echo hang > "$root/answer"
xdotool key --delay 100 ctrl+shift+o
until_true calls 2 || fail 'the picker did not open again after a cancel'
kill "$portal"
python3 "$here/fake-portal.py" "$root/calls" "$root/answer" &
portal=$!
sleep 2
# KDE's dialog ends the folder with a slash.
echo "file://$root/Caf%C3%A9%20100%25%20notes/" > "$root/answer"
xdotool key --delay 100 ctrl+shift+o
until_true calls 3 || fail 'the picker did not open again after the portal died'
grep -Fxq 'Open a folder of notes|directory=True' "$root/calls" || fail 'the picker did not ask for a folder'
until_true xdotool search --name '100% notes.*BloodVault' > /dev/null || fail 'the chosen folder did not open'
sleep 2
xdotool mousemove --window "$window" 336 116 click 1
until_true test -s "$root/urls" || fail 'the link did not open'
[ "$(cat "$root/urls")" = 'https://example.com/a?b=1&c=$HOME' ] || fail 'the link changed on the way'
echo 'folder picker and web link: ok'
