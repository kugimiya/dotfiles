#!/usr/bin/env bash

set -euo pipefail

mode="${1:-}"
cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/polybar"
cache_file="$cache_dir/vpn-status"
lock_file="$cache_dir/vpn-status.lock"
cache_max_age=60

CORP_HOST="cld-kfk-stg-04.brusnika.ltd"
GLOB_URL="http://facebook.com/"
GLOB_TIMEOUT=10
RUNET_HOST="yandex.ru"
PING_COUNT=1
PING_TIMEOUT=2

usage() {
	echo "usage: vpn-status.sh glob|corp|runet" >&2
	exit 1
}

[[ "$mode" == "glob" || "$mode" == "corp" || "$mode" == "runet" ]] || usage

mkdir -p "$cache_dir"

host_resolves() {
	getent ahostsv4 "$1" >/dev/null 2>&1
}

host_pings() {
	ping -4 -c "$PING_COUNT" -W "$PING_TIMEOUT" "$1" >/dev/null 2>&1
}

glob_reachable() {
	local code

	code="$(curl -s -o /dev/null -w '%{http_code}' --max-time "$GLOB_TIMEOUT" "$GLOB_URL" 2>/dev/null || true)"
	[[ "$code" == "301" ]]
}

corp_reachable() {
	host_resolves "$CORP_HOST" && host_pings "$CORP_HOST"
}

runet_reachable() {
	host_pings "$RUNET_HOST"
}

status_to_bit() {
	if "$1"; then
		printf '1'
	else
		printf '0'
	fi
}

refresh_cache() {
	printf '%s\n%s\n%s\n' \
		"$(status_to_bit glob_reachable)" \
		"$(status_to_bit corp_reachable)" \
		"$(status_to_bit runet_reachable)" >"$cache_file"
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

ensure_cache

{
	IFS= read -r glob_ok || glob_ok=0
	IFS= read -r corp_ok || corp_ok=0
	IFS= read -r runet_ok || runet_ok=0
} <"$cache_file"

case "$mode" in
glob)
	[[ "$glob_ok" == "1" ]] && printf 'on \n' || printf 'off\n'
	;;
corp)
	[[ "$corp_ok" == "1" ]] && printf 'on \n' || printf 'off\n'
	;;
runet)
	[[ "$runet_ok" == "1" ]] && printf 'on \n' || printf 'off\n'
	;;
esac
