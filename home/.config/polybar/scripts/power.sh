#!/usr/bin/env bash

mode="${1:-}"
battery="/sys/class/power_supply/BAT0"

# Adapter may be named AC, AC0, ACAD, ... depending on the machine
adapter=""
for a in /sys/class/power_supply/AC*; do
	if [[ -r "$a/online" ]]; then
		adapter="$a"
		break
	fi
done

[[ "$mode" == "ac" || "$mode" == "bat" ]] || exit 1
[[ -r "$battery/capacity" ]] || exit 1

read -r capacity <"$battery/capacity"
online=0
[[ -r "$adapter/online" ]] && read -r online <"$adapter/online"

case "$mode" in
ac)
	[[ "$online" == "1" ]] || exit 1
	;;
bat)
	[[ "$online" != "1" ]] || exit 1
	;;
esac

printf '%3d%%\n' "$capacity"
