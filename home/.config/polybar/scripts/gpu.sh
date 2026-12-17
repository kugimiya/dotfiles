#!/usr/bin/env bash
set -euo pipefail

# dGPU (discrete NVIDIA card).
# Shows the same data nvtop shows for the dGPU via NVML:
#   utilization.gpu + temperature.gpu from nvidia-smi.

out=$(nvidia-smi --query-gpu=utilization.gpu,temperature.gpu --format=csv,noheader,nounits 2>/dev/null | head -n1) || out=""
out=${out//[[:space:]]/}

if [[ -z "$out" ]]; then
	printf '  ?%%\n'
	exit 0
fi

busy=${out%%,*}
temp=${out##*,}

if [[ -n "$temp" ]]; then
	printf '%3d%% %2dC\n' "$busy" "$temp"
else
	printf '%3d%%    \n' "$busy"
fi