#!/usr/bin/env bash

read -r load1 load5 load15 _ < /proc/loadavg
# awk keeps fixed width independent of locale decimal separator
awk -v l="$load1" 'BEGIN { printf "%5.2f\n", l }'
