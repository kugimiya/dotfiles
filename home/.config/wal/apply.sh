#!/usr/bin/env sh

set -eu

wal_bin="/home/kugichka/.local/bin/wal"
wallpaper="${1:-$HOME/.config/wal/wallpapers/default.jpg}"
hook="$HOME/.config/wal/postwal.sh"

if [ -n "${1:-}" ]; then
    "$wal_bin" -i "$wallpaper" -o "$hook"
elif [ -f "$HOME/.cache/wal/colors" ]; then
    "$wal_bin" -R -o "$hook"
else
    "$wal_bin" -i "$wallpaper" -o "$hook"
fi
