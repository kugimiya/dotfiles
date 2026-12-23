#!/usr/bin/env bash

set -euo pipefail

# mawk in the ru_RU locale misparses decimals like "0.60" as 0 — force C locale
export LC_ALL=C

# Follows the system DEFAULT audio sink via PipeWire (wpctl), so the bar
# tracks whatever device is actually default (headphones, speakers, HDMI...),
# instead of a hardcoded ALSA control.
SINK="${VOLUME_SINK:-@DEFAULT_AUDIO_SINK@}"
STEP_PCT="${VOLUME_STEP:-2.5}"

usage() {
	echo "usage: volume.sh [show|toggle|up|down]" >&2
	exit 1
}

mode="${1:-show}"
[[ "$mode" == "show" || "$mode" == "toggle" || "$mode" == "up" || "$mode" == "down" ]] || usage

# wpctl get-volume prints: "Volume: 0.60" or "Volume: 0.60 MUTED"
read_state() {
	wpctl get-volume "$SINK" | awk '
		/Volume:/ {
			v = $2 + 0
			pct = int(v * 100 + 0.5)
			mute = ($0 ~ /MUTED/) ? "off" : "on"
			print pct, mute
			exit
		}
	'
}

case "$mode" in
toggle)
	wpctl set-mute "$SINK" toggle
	;;
up)
	wpctl set-volume --limit 1.0 "$SINK" "${STEP_PCT}%+"
	read -r pct mute < <(read_state)
	[[ "$mute" == "off" ]] && wpctl set-mute "$SINK" 0 || true
	;;
down)
	wpctl set-volume "$SINK" "${STEP_PCT}%-"
	;;
esac

read -r pct mute < <(read_state)
if [[ "$mute" == "off" ]]; then
	printf 'mut\n'
else
	printf '%3d%%\n' "$pct"
fi
