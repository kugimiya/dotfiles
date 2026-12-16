#!/usr/bin/env bash

set -euo pipefail

mode="${1:-}"
cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/polybar"
cache_file="$cache_dir/docker-stats"
lock_file="$cache_dir/docker-stats.lock"
cache_max_age=2

usage() {
	echo "usage: docker-stats.sh check|cnt|ram|cpu" >&2
	exit 1
}

[[ "$mode" == "check" || "$mode" == "cnt" || "$mode" == "ram" || "$mode" == "cpu" ]] || usage

mkdir -p "$cache_dir"

mem_to_bytes() {
	local value="${1// /}"
	local number="${value%[KMG]iB}"
	local unit="${value:${#number}}"

	case "$unit" in
	KiB) awk -v n="$number" 'BEGIN { printf "%.0f\n", n * 1024 }' ;;
	MiB) awk -v n="$number" 'BEGIN { printf "%.0f\n", n * 1024 * 1024 }' ;;
	GiB) awk -v n="$number" 'BEGIN { printf "%.0f\n", n * 1024 * 1024 * 1024 }' ;;
	*) echo 0 ;;
	esac
}

format_bytes() {
	local bytes="$1"

	if (( bytes >= 1024 * 1024 * 1024 )); then
		awk -v b="$bytes" 'BEGIN { printf "%5.1fGB", b / (1024 * 1024 * 1024) }'
	elif (( bytes >= 1024 * 1024 )); then
		awk -v b="$bytes" 'BEGIN { printf "%5.0fMB", b / (1024 * 1024) }'
	else
		awk -v b="$bytes" 'BEGIN { printf "%5.0fKB", b / 1024 }'
	fi
}

running_container_count() {
	local ids

	mapfile -t ids < <(docker ps -q 2>/dev/null || true)
	echo "${#ids[@]}"
}

refresh_cache() {
	local count total_mem total_cpu mem_usage cpu_pct mem_part line

	count="$(running_container_count)"

	if (( count == 0 )); then
		printf '0\n0\n0\n' >"$cache_file"
		return
	fi

	total_mem=0
	total_cpu=0

	while IFS= read -r line; do
		[[ -z "$line" ]] && continue
		mem_usage="${line%%$'\t'*}"
		cpu_pct="${line#*$'\t'}"
		mem_part="${mem_usage%%/*}"
		mem_part="${mem_part// /}"

		total_mem=$(( total_mem + $(mem_to_bytes "$mem_part") ))
		total_cpu=$(awk -v total="$total_cpu" -v cpu="${cpu_pct%\%}" 'BEGIN { printf "%.2f", total + cpu }')
	done < <(docker stats --no-stream --format '{{.MemUsage}}\t{{.CPUPerc}}' 2>/dev/null || true)

	printf '%s\n%s\n%s\n' "$count" "$total_mem" "$total_cpu" >"$cache_file"
}

ensure_cache() {
	local now mtime

	exec 9>"$lock_file"
	flock 9

	now=$(date +%s)
	mtime=0
	[[ -f "$cache_file" ]] && mtime=$(stat -c %Y "$cache_file" 2>/dev/null || echo 0)

	if [[ ! -f "$cache_file" ]] || (( now - mtime >= cache_max_age )); then
		refresh_cache
	fi
}

if [[ "$mode" == "check" ]]; then
	count="$(running_container_count)"
	(( count > 0 ))
	exit 0
fi

ensure_cache

{
	IFS= read -r count || count=0
	IFS= read -r total_mem || total_mem=0
	IFS= read -r total_cpu || total_cpu=0
} <"$cache_file"

(( count > 0 )) || exit 1

case "$mode" in
cnt)
	printf '%2d\n' "$count"
	;;
ram)
	printf '%s\n' "$(format_bytes "$total_mem")"
	;;
cpu)
	printf '%s\n' "$(awk -v cpu="$total_cpu" 'BEGIN { printf "%4.0f%%", cpu }')"
	;;
esac
