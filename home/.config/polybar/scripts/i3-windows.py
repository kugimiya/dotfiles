#!/usr/bin/env python3

import os

import i3ipc

COLORS_FILE = os.path.expanduser("~/.cache/wal/colors")


def wal_color(index: int, fallback: str) -> str:
    try:
        with open(COLORS_FILE, encoding="utf-8") as handle:
            return handle.readlines()[index].strip()
    except (OSError, IndexError):
        return fallback


ICONS = {
    "firefox": "\uf269",
    "firefox-esr": "\uf269",
    "cursor": "\uf120",
    "code": "\uf120",
    "code-oss": "\uf120",
    "google-chrome": "\uf268",
    "chromium": "\uf268",
    "chromium-browser": "\uf268",
    "xterm": "\uf120",
    "uxterm": "\uf120",
    "kitty": "\uf120",
    "alacritty": "\uf120",
    "wezterm": "\uf120",
    "org.wezfurlong.wezterm": "\uf120",
    "thunar": "\uf07b",
    "nautilus": "\uf07b",
    "pcmanfm": "\uf07b",
    "keepassx": "\uf084",
    "keepassxc": "\uf084",
    "happ": "\uf0ac",
    "nm-connection-editor": "\uf1eb",
    "pavucontrol": "\uf028",
    "rofi": "\uf002",
    "dmenu": "\uf002",
    "telegram": "\uf2c6",
    "telegram-desktop": "\uf2c6",
    "discord": "\uf392",
    "slack": "\uf198",
    "spotify": "\uf1bc",
    "vlc": "\uf03d",
    "mpv": "\uf03d",
    "gimp": "\uf1fc",
    "inkscape": "\uf1fc",
    "libreoffice": "\uf1c2",
    "soffice": "\uf1c2",
    "evince": "\uf1c1",
    "okular": "\uf1c1",
    "zathura": "\uf1c1",
}

DEFAULT_ICON = "\uf0c8"


def icon_for(window):
    if window.window_class:
        return ICONS.get(window.window_class.lower(), DEFAULT_ICON)
    return DEFAULT_ICON


def render_workspace_windows(conn):
    tree = conn.get_tree()
    focused = tree.find_focused()
    if focused is None:
        return ""

    workspace = focused.workspace()
    if workspace is None:
        return ""

    focused_color = wal_color(4, "#89b4fa")
    unfocused_color = wal_color(8, "#6c7086")

    parts = []
    for leaf in workspace.leaves():
        if leaf.type != "con" or not leaf.window:
            continue

        color = focused_color if leaf.focused else unfocused_color
        glyph = icon_for(leaf)
        parts.append(
            f"%{{T1}}%{{F{color}}}%{{A1:i3-msg '[con_id={leaf.id}] focus':}}"
            f"{glyph}"
            f"%{{A}}%{{F-}}%{{T-}}"
        )

    return " ".join(parts)


def emit(conn, *_args):
    print(render_workspace_windows(conn), flush=True)


def main():
    conn = i3ipc.Connection()
    emit(conn)

    for event in ("window", "workspace", "binding"):
        conn.on(event, emit)

    conn.main()


if __name__ == "__main__":
    main()
