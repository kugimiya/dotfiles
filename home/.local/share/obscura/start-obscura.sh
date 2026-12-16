#!/usr/bin/env bash
# Start the obscura CDP daemon for the pi web_fetch/web_search tools.
# Environment (systemd EnvironmentFile=~/.config/obscura/obscura.env):
#   OBSCURA_FIREFOX_UA   exact Firefox ESR User-Agent (passed as --user-agent)
#   OBSCURA_TIMEZONE     e.g. Europe/Samara (forwarded as OBSCURA_TIMEZONE)
#   OBSCURA_PROXY        optional HTTP/SOCKS5 proxy; unset = direct home IP
#   OBSCURA_CDP_PORT     default 9222
#   OBSCURA_STORAGE_DIR  default ~/.local/state/obscura
set -euo pipefail

STORAGE_DIR="${OBSCURA_STORAGE_DIR:-$HOME/.local/state/obscura}"
mkdir -p "$STORAGE_DIR"
chmod 700 "$STORAGE_DIR" 2>/dev/null || true

if [[ -n "${OBSCURA_TIMEZONE:-}" ]]; then
  export OBSCURA_TIMEZONE
fi

args=(
  serve
  --host 127.0.0.1
  --port "${OBSCURA_CDP_PORT:-9222}"
  --stealth
  --storage-dir "$STORAGE_DIR"
)

if [[ -n "${OBSCURA_FIREFOX_UA:-}" ]]; then
  args+=(--user-agent "$OBSCURA_FIREFOX_UA")
fi

if [[ -n "${OBSCURA_PROXY:-}" ]]; then
  args+=(--proxy "$OBSCURA_PROXY")
fi

exec "$HOME/.local/bin/obscura" "${args[@]}"
