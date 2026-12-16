#!/usr/bin/env sh

# Re-apply wal colors (incl. *VT100* overrides) then custom Xresources (fonts).
[ -f "$HOME/.cache/wal/colors.Xresources" ] && xrdb -merge "$HOME/.cache/wal/colors.Xresources"
xrdb -merge "$HOME/.Xresources"

# Ensure polybar picks up new xrdb colors.
if command -v polybar-msg >/dev/null 2>&1; then
    polybar-msg cmd restart >/dev/null 2>&1 || true
fi
