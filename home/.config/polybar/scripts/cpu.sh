#!/usr/bin/env bash

set -euo pipefail

cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/polybar"
stat_cache="$cache_dir/cpu-stat"

mkdir -p "$cache_dir"

read_cpu_stat() {
	local user nice system idle iowait irq softirq steal guest guest_nice

	IFS=' ' read -r _ user nice system idle iowait irq softirq steal guest guest_nice \
		< /proc/stat

	idle=$((idle + iowait))
	echo "$((user + nice + system + idle + irq + softirq + steal)) $idle"
}

cpu_usage_percent() {
	local total_now idle_now total_prev idle_prev
	local total_diff idle_diff

	read -r total_now idle_now < <(read_cpu_stat)

	if [[ -f "$stat_cache" ]]; then
		read -r total_prev idle_prev <"$stat_cache"
	else
		total_prev=0
		idle_prev=0
	fi

	printf '%s %s\n' "$total_now" "$idle_now" >"$stat_cache"

	total_diff=$((total_now - total_prev))
	idle_diff=$((idle_now - idle_prev))

	if (( total_diff <= 0 )); then
		printf '0'
		return
	fi

	printf '%.0f' "$(awk -v t="$total_diff" -v i="$idle_diff" 'BEGIN { printf "%.0f", (t - i) * 100 / t }')"
}

avg_core_temp_c() {
	local hwmon input label_file label temp
	local sum=0 count=0

	for hwmon in /sys/devices/platform/coretemp.*/hwmon/hwmon*; do
		[[ -d "$hwmon" ]] || continue

		for input in "$hwmon"/temp[0-9]*_input; do
			[[ -f "$input" ]] || continue
			label_file="${input%_input}_label"
			[[ -f "$label_file" ]] || continue

			read -r label <"$label_file"
			[[ "$label" == Core* ]] || continue

			read -r temp <"$input"
			sum=$((sum + temp))
			count=$((count + 1))
		done
	done

	if (( count == 0 )); then
		# AMD: k10temp exposes CPU temp (Tctl/Tdie) as temp1_input
		for hwmon in /sys/class/hwmon/hwmon*; do
			[[ -f "$hwmon/name" ]] || continue
			[[ "$(cat "$hwmon/name")" == "k10temp" ]] || continue

			input="$hwmon/temp1_input"
			[[ -f "$input" ]] || continue

			read -r temp <"$input"
			sum=$((sum + temp))
			count=$((count + 1))
		done
	fi

	if (( count == 0 )); then
		return 1
	fi

	printf '%d' "$((sum / count / 1000))"
}

cpu="$(cpu_usage_percent)"
temp="$(avg_core_temp_c || true)"

if [[ -n "$temp" ]]; then
	printf '%3d%% %2dC\n' "$cpu" "$temp"
else
	printf '%3d%%    \n' "$cpu"
fi
