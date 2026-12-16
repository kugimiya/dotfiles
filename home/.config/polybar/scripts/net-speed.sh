#!/usr/bin/env bash

set -euo pipefail

cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/polybar"
stat_cache="$cache_dir/net-speed"

mkdir -p "$cache_dir"

find_main_iface() {
	local path name state wired="" wireless=""

	for path in /sys/class/net/*; do
		name="${path##*/}"
		[[ "$name" == lo ]] && continue
		[[ -e "$path/device" ]] || continue

		read -r state <"$path/operstate"
		[[ "$state" == "up" ]] || continue

		if [[ -d "$path/wireless" ]]; then
			wireless="$name"
		else
			wired="$name"
		fi
	done

	if [[ -n "$wired" ]]; then
		printf '%s\n' "$wired"
	elif [[ -n "$wireless" ]]; then
		printf '%s\n' "$wireless"
	fi
}

# bits/s -> compact kbit/Mbit (decimal, as on network gear), fixed width 6
format_bps() {
	awk -v b="$1" 'BEGIN {
		if (b < 0) b = 0
		if (b >= 1000000) s = sprintf("%.1fM", b / 1000000)
		else if (b >= 1000) s = sprintf("%.0fk", b / 1000)
		else s = "0k"
		printf "%6s", s
	}'
}

iface="$(find_main_iface || true)"
if [[ -z "$iface" ]]; then
	printf 'n/a\n'
	exit 0
fi

rx=$(<"/sys/class/net/$iface/statistics/rx_bytes")
tx=$(<"/sys/class/net/$iface/statistics/tx_bytes")
now=$(date +%s%N)

down_bps=0
up_bps=0

if [[ -f "$stat_cache" ]]; then
	read -r prev_now prev_iface prev_rx prev_tx <"$stat_cache" || true
	if [[ "${prev_iface:-}" == "$iface" && -n "${prev_now:-}" && "$prev_now" -gt 0 ]]; then
		dt_ns=$((now - prev_now))
		if (( dt_ns > 0 && rx >= prev_rx && tx >= prev_tx )); then
			down_bps=$(awk -v d="$((rx - prev_rx))" -v dt="$dt_ns" 'BEGIN { printf "%.0f", (d * 8 * 1000000000) / dt }')
			up_bps=$(awk -v d="$((tx - prev_tx))" -v dt="$dt_ns" 'BEGIN { printf "%.0f", (d * 8 * 1000000000) / dt }')
		fi
	fi
fi

printf '%s %s %s %s\n' "$now" "$iface" "$rx" "$tx" >"$stat_cache"

printf '%s↓ %s↑\n' "$(format_bps "$down_bps")" "$(format_bps "$up_bps")"
