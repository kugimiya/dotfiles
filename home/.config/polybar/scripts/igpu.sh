#!/usr/bin/env bash
set -euo pipefail

# iGPU (integrated AMD Radeon on the Ryzen APU, driver amdgpu).
# Shows the same data nvtop shows for the iGPU:
#   utilization  -> /sys/class/drm/cardX/device/gpu_busy_percent
#   temperature  -> amdgpu hwmon temp1_input (label "edge")

busy=""
temp=""

for card in /sys/class/drm/card[0-9]; do
	[[ -f "$card/device/vendor" ]] || continue
	[[ "$(cat "$card/device/vendor")" == "0x1002" ]] || continue

	if [[ -r "$card/device/gpu_busy_percent" ]]; then
		busy=$(<"$card/device/gpu_busy_percent")
	fi

	for hwmon in "$card"/device/hwmon/hwmon*; do
		[[ -d "$hwmon" ]] || continue
		[[ "$(cat "$hwmon/name" 2>/dev/null)" == "amdgpu" ]] || continue
		if [[ -r "$hwmon/temp1_input" ]]; then
			temp=$(( $(<"$hwmon/temp1_input") / 1000 ))
		fi
	done
done

[[ -n "$busy" ]] || busy=0

if [[ -n "$temp" ]]; then
	printf '%3d%% %2dC\n' "$busy" "$temp"
else
	printf '%3d%%    \n' "$busy"
fi