#!/usr/bin/env bash
# Start one polybar per distinct monitor geometry.
#
#  * Waits for the session bootstrap to finish the display phase (stamp file
#    from i3-session-start.sh), then for the topology to settle: at login i3
#    runs this concurrently with display-policy.sh, and bars started
#    mid-reconfiguration are what used to end up missing/broken. On i3
#    restart the stamp already exists, so the wait is a no-op.
#  * Mirrored outputs share one geometry -> a single bar (it shows on every
#    panel rendering that geometry). External (non-eDP) outputs are preferred
#    when mirroring, since closing the lid turns eDP off.
#  * Side-by-side (extended) outputs -> one bar each, pinned via $MONITOR
#    (config.ini: monitor = ${env:MONITOR}).

set -uo pipefail

# --- stop existing bars ------------------------------------------------------
if pgrep -x polybar >/dev/null 2>&1; then
    killall -q polybar 2>/dev/null || true
    while pgrep -x polybar >/dev/null 2>&1; do
        sleep 0.1
    done
fi
if command -v polybar-msg >/dev/null 2>&1; then
    polybar-msg cmd quit 2>/dev/null || true
fi

# --- wait for the display phase (only while the bootstrap is actually running;
#     manual mid-session runs must not stall on a missing stamp) --------------
stamp="${XDG_RUNTIME_DIR:-/tmp}/i3-session-display-ready"
if pgrep -f i3-session-start.sh >/dev/null 2>&1; then
    i=0
    while [ ! -e "$stamp" ] && [ "$i" -lt 60 ]; do
        sleep 0.5
        i=$((i + 1))
    done
fi

# --- wait for a stable topology (3 identical reads, max ~10 s) ---------------
prev=""
stable=0
i=0
while [ "$i" -lt 20 ]; do
    cur=$(xrandr --current 2>/dev/null | md5sum)
    if [ "$cur" = "$prev" ]; then
        stable=$((stable + 1))
    else
        stable=0
    fi
    prev="$cur"
    [ "$stable" -ge 3 ] && break
    sleep 0.5
    i=$((i + 1))
done

# --- one bar per unique geometry; prefer external when mirrored --------------
# `polybar --list-monitors` prints "NAME: WxH+X+Y" per active output.
declare -A best
while read -r name geom; do
    [ -n "$name" ] && [ -n "$geom" ] || continue
    cur="${best[$geom]:-}"
    if [ -z "$cur" ]; then
        best[$geom]=$name
    elif [[ "$cur" == eDP* && "$name" != eDP* ]]; then
        best[$geom]=$name
    fi
done < <(polybar --list-monitors 2>/dev/null | sed 's/: */ /')

if [ "${#best[@]}" -eq 0 ]; then
    echo "polybar: no active monitors" >&2
    exit 1
fi

for geom in "${!best[@]}"; do
    MONITOR="${best[$geom]}" polybar --reload main &
done