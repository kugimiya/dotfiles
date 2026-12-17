#!/bin/sh
# Ordered i3 session bootstrap — ASUS ROG Zephyrus G14 (GA401IV),
# external monitor on HDMI-A-0 @ 2560x1440x144 (internal eDP mirrors it).
#
# Why this exists: i3 fires every exec/exec_always line CONCURRENTLY at
# login. The old setup let polybar start while display-policy.sh (triggered
# via dex, +3 s) was still rearranging outputs — X comes up 5120x1440
# side-by-side, then the policy mirrors everything to 2560x1440 — and pywal's
# wallpaper setter (ImageMagick `display`, since feh/nitrogen are not
# installed here) positioned the wallpaper against the *transient* root size.
# Result: wallpaper offset to one side and a missing/broken bar until an i3
# restart. The fix is ordering, not luck:
#
#   1. displays  -> final state (display-policy.sh, idempotent)
#   2. wait until the RandR topology stops changing
#   3. stamp "display ready" (polybar/launch.sh waits for this stamp)
#   4. pywal colors + wallpaper (needs the final topology)
#
# Plain `exec` in the i3 config: runs once per X session. i3 does NOT re-run
# plain exec lines on restart ($mod+Shift+r) — that is fine here, display
# state and colors persist; only the bar is restarted (exec_always launch.sh).

set -u

RT_DIR="${XDG_RUNTIME_DIR:-/tmp}"
READY_STAMP="$RT_DIR/i3-session-display-ready"
log() { logger -t i3-session-start -- "$*" 2>/dev/null || true; }

rm -f "$READY_STAMP"

# 1. Final display state (lid policy: mirror the external output when the lid
#    is open, eDP off when closed). Same script acpid/udev invoke; safe to
#    re-run — it only touches xrandr when state differs.
/usr/local/bin/display-policy.sh || log "display-policy.sh failed (continuing)"

# 2. Wait for the topology to settle: 3 identical `xrandr --current` reads in
#    a row (0.5 s apart), max ~10 s.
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

# 3. Display phase done — launch.sh may start bars now.
touch "$READY_STAMP" 2>/dev/null || true

# 4. Pywal colors + wallpaper. The wallpaper itself is set by pywal ->
#    `display --backdrop -window root`; it must see the FINAL root size,
#    hence it runs only after the topology has settled.
"$HOME/.config/wal/apply.sh" || log "wal/apply.sh failed (continuing)"

exit 0