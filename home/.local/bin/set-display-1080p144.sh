#!/bin/sh
# DP-1 (Acer VG270U) at 1920x1080@144 with custom reduced-blanking timing.
# T420/HD3000 DP link cannot carry 2560x1440@120 (497 MHz rejected by i915),
# but 342.70 MHz (~8.2 Gbit/s) fits. Custom modes do not persist across
# X sessions, so this script re-creates the mode each login. 2026-12-14.
xrandr --newmode "1080p144RB2" 342.70 1920 1968 2000 2080 1080 1083 1088 1144 +hsync -vsync 2>/dev/null
xrandr --addmode DP-1 1080p144RB2 2>/dev/null
xrandr --output DP-1 --mode 1080p144RB2
