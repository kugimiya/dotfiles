#!/usr/bin/env bash

set -euo pipefail

killall -q polybar 2>/dev/null || true
while pgrep -x polybar >/dev/null; do
  sleep 0.1
done

if type polybar-msg >/dev/null 2>&1; then
  polybar-msg cmd quit 2>/dev/null || true
fi

for monitor in $(polybar --list-monitors | cut -d: -f1); do
  MONITOR=$monitor polybar --reload main &
done
