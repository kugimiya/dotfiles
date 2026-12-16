#!/usr/bin/env bash

set -euo pipefail

# ALSA "Headphone" on the built-in HDA card (see /proc/asound/cards).
CARD="${VOLUME_CARD:-PCH}"
CONTROL="${VOLUME_CONTROL:-Headphone}"
STEP_PCT="${VOLUME_STEP:-2.5}"

usage() {
	echo "usage: volume.sh [show|toggle|up|down]" >&2
	exit 1
}

mode="${1:-show}"
[[ "$mode" == "show" || "$mode" == "toggle" || "$mode" == "up" || "$mode" == "down" ]] || usage

read_state() {
	# Front Left: Playback 38 [51%] [-36.00dB] [on]
	amixer -c "$CARD" sget "$CONTROL" | awk -F'[][]' '
		BEGIN { max = 0 }
		/Limits: Playback/ {
			n = split($0, a, " - ")
			max = a[n] + 0
		}
		/Playback/ && $2 ~ /%/ {
			gsub(/%/, "", $2)
			pct = $2 + 0
			mute = "on"
			for (i = 1; i <= NF; i++)
				if ($i == "on" || $i == "off")
					mute = $i
			# raw level before first bracket group
			raw = $0
			sub(/.*Playback /, "", raw)
			raw = raw + 0
			print raw, max, pct, mute
			exit
		}
	'
}

case "$mode" in
toggle)
	amixer -c "$CARD" sset "$CONTROL" toggle >/dev/null
	;;
up|down)
	read -r raw max pct mute < <(read_state)
	if (( max <= 0 )); then
		max=74
	fi
	delta="$(awk -v m="$max" -v s="$STEP_PCT" 'BEGIN {
		d = m * s / 100
		if (d < 1) d = 1
		printf "%.0f", d
	}')"
	if [[ "$mode" == "up" ]]; then
		raw=$((raw + delta))
		(( raw > max )) && raw=$max
	else
		raw=$((raw - delta))
		(( raw < 0 )) && raw=0
	fi
	amixer -c "$CARD" sset "$CONTROL" "$raw" >/dev/null
	[[ "$mode" == "up" && "$mute" == "off" ]] && amixer -c "$CARD" sset "$CONTROL" unmute >/dev/null || true
	;;
esac

read -r raw max pct mute < <(read_state)
if [[ "$mute" == "off" ]]; then
	printf 'mut\n'
else
	printf '%3d%%\n' "$pct"
fi
