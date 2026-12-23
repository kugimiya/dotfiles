#!/usr/bin/env python3
"""Sync cookies from the local Firefox profile into obscura storage.

Reads a hot snapshot copy of the active profile's cookies.sqlite (the
live DB stays locked by the running Firefox in WAL mode), keeps
non-expired cookies from the default container (originAttributes=''),
and writes them in obscura's cookies.json format:

    {name, value, domain, path, secure, httpOnly, sameSite, expires, hostOnly}

Domain is stored without the leading dot; hostOnly marks exact-host
cookies (Firefox host not starting with '.').

The profile is auto-detected: common profile roots are probed and
profiles.ini is parsed to find the active profile (installer Default,
else Default=1, else the first profile with a cookies.sqlite). Use
--cookies-sqlite to override.

Modes:
  (default)        sync the seed file <storage-dir>/cookies.json
  --print-cookies  sync, then print the cookie array as JSON on stdout
                   (used by the pi extension for CDP Network.setCookies)
  --print-ua       print the exact Firefox User-Agent string:
                   probes navigator.userAgent via headless Firefox,
                   falls back to the frozen UA format for the
                   installed major version
"""

import argparse
import html
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# Firefox keeps its profile root under ~/.mozilla on most distros, but
# XDG-relocated, snap and flatpak installs put it elsewhere; probe the
# common roots and resolve the active profile via profiles.ini.
FIREFOX_ROOTS = (
    Path.home() / ".mozilla/firefox",
    Path.home() / ".config/mozilla/firefox",
    Path.home() / "snap/firefox/common/.mozilla/firefox",
    Path.home() / ".var/app/org.mozilla.firefox/.mozilla/firefox",
)
DEFAULT_STORAGE_DIR = Path.home() / ".local/state/obscura"
FIREFOX_BINARIES = ("firefox-esr", "firefox")


def _ranked_profile_dirs(root: Path) -> list[Path]:
    """Profile dirs under root that hold a cookies.sqlite, best-first.

    Ranking: the profile an [Install*] section marks as Default, then
    any [ProfileN] with Default=1, then the remaining profiles in
    profiles.ini order. Falls back to a glob when profiles.ini is
    missing or unreadable.
    """
    import configparser

    ranked: list[tuple[int, Path]] = []
    entries: list[tuple[str, Path, bool]] = []
    install_default = ""
    try:
        parser = configparser.ConfigParser(interpolation=None)
        parser.read(root / "profiles.ini", encoding="utf-8")
        for section in parser.sections():
            if section.startswith("Install"):
                install_default = (
                    parser.get(section, "Default", fallback="") or install_default
                )
            elif section.startswith("Profile"):
                raw = parser.get(section, "Path", fallback="")
                if not raw:
                    continue
                name = parser.get(section, "Name", fallback="")
                relative = parser.getboolean(section, "IsRelative", fallback=True)
                path = Path(raw) if not relative else root / raw
                is_default = parser.getboolean(section, "Default", fallback=False)
                entries.append((name, path, is_default))
    except (OSError, ValueError, configparser.Error):
        entries = []
    if entries:
        if install_default:
            for name, path, _ in entries:
                if name == install_default or path.name == install_default:
                    ranked.append((0, path))
                    break
        for index, (_, path, is_default) in enumerate(entries):
            ranked.append((1 if is_default else 2 + index, path))
    else:
        ranked = [(0, path.parent) for path in root.glob("*/cookies.sqlite")]
    ranked.sort(key=lambda item: item[0])
    seen: set[Path] = set()
    ordered: list[Path] = []
    for _, path in ranked:
        if path not in seen and (path / "cookies.sqlite").exists():
            seen.add(path)
            ordered.append(path)
    return ordered


def find_firefox_cookies_db() -> Path | None:
    """Locate the cookies.sqlite of the active Firefox profile."""
    for root in FIREFOX_ROOTS:
        if not root.is_dir():
            continue
        for profile_dir in _ranked_profile_dirs(root):
            return profile_dir / "cookies.sqlite"
    return None


def firefox_binary() -> str:
    """First available Firefox launcher (ESR flavour preferred)."""
    for binary in FIREFOX_BINARIES:
        if shutil.which(binary):
            return binary
    raise RuntimeError(
        f"no Firefox binary found (tried: {', '.join(FIREFOX_BINARIES)})"
    )

# Mozilla nsICookie SameSite constants (netwerk/cookie/nsICookie.idl):
#   0 = None (explicit), 1 = Lax, 2 = Strict, 256 = Unset (absent).
# Obscura defaults an empty sameSite to Lax, matching Firefox's
# lax-by-default behaviour for Unset cookies.
SAMESITE_MAP = {0: "None", 1: "Lax", 2: "Strict", 256: ""}


def log(message: str) -> None:
    print(f"[sync-firefox-cookies] {message}", file=sys.stderr, flush=True)


def read_firefox_cookies(sqlite_path: Path) -> list[dict]:
    """Read cookies via a hot snapshot (db + wal + shm) temp copy."""
    last_error: Exception | None = None
    for _attempt in range(3):
        tmpdir = Path(tempfile.mkdtemp(prefix="pi-obscura-cookies-"))
        try:
            for suffix in ("", "-wal", "-shm"):
                src = Path(str(sqlite_path) + suffix)
                if src.exists():
                    shutil.copy2(src, tmpdir / ("cookies.sqlite" + suffix))
            conn = sqlite3.connect(str(tmpdir / "cookies.sqlite"))
            try:
                check = conn.execute("PRAGMA quick_check").fetchall()
                if not check or check[0][0] != "ok":
                    raise sqlite3.DatabaseError(f"quick_check failed: {check!r}")
                now = int(time.time())
                rows = conn.execute(
                    """
                    SELECT name, value, host, path, expiry, isSecure, isHttpOnly, sameSite
                    FROM moz_cookies
                    WHERE originAttributes = ''
                      AND (expiry = 0 OR expiry > ?)
                    """,
                    (now,),
                ).fetchall()
            finally:
                conn.close()
        except (sqlite3.DatabaseError, OSError) as exc:
            last_error = exc
            shutil.rmtree(tmpdir, ignore_errors=True)
            time.sleep(0.2)
            continue
        shutil.rmtree(tmpdir, ignore_errors=True)
        return [map_cookie(row) for row in rows if row[0]]
    raise RuntimeError(f"could not snapshot Firefox cookies: {last_error}")


def map_cookie(row) -> dict:
    name, value, host, path, expiry, is_secure, is_http_only, same_site = row
    host = host or ""
    secure = bool(is_secure)
    mapped_same_site = SAMESITE_MAP.get(int(same_site or 0), "")
    if mapped_same_site == "None" and not secure:
        # Obscura (like modern browsers) rejects SameSite=None without
        # Secure; fall back to the default (Lax) instead of dropping.
        mapped_same_site = ""
    expiry_int = int(expiry or 0)
    return {
        "name": name,
        "value": value,
        "domain": host.lstrip("."),
        "path": path or "/",
        "secure": secure,
        "httpOnly": bool(is_http_only),
        "sameSite": mapped_same_site,
        "expires": expiry_int if expiry_int > 0 else None,
        "hostOnly": not host.startswith("."),
    }


def write_seed(cookies: list[dict], storage_dir: Path) -> bool:
    """Atomically write cookies.json (0600). Returns True if changed."""
    storage_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(storage_dir, 0o700)
    except OSError:
        pass
    target = storage_dir / "cookies.json"
    if target.exists():
        try:
            if json.loads(target.read_text(encoding="utf-8")) == cookies:
                log(f"cookies.json unchanged ({len(cookies)} cookies)")
                return False
        except (OSError, ValueError):
            pass
    fd, tmp_name = tempfile.mkstemp(
        dir=str(storage_dir), prefix=".cookies.", suffix=".tmp"
    )
    try:
        os.chmod(tmp_name, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(cookies, fh, indent=2, ensure_ascii=False)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, target)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    log(f"wrote {target} ({len(cookies)} cookies)")
    return True


def probe_user_agent() -> str | None:
    """Ask a headless Firefox for navigator.userAgent via a probe page."""
    with tempfile.TemporaryDirectory(prefix="ff-ua-probe-") as td:
        base = Path(td)
        page = base / "ua.html"
        page.write_text(
            "<!doctype html><html><body><pre id=\"ua\"></pre>"
            "<script>document.getElementById('ua').textContent = "
            "navigator.userAgent;</script></body></html>",
            encoding="utf-8",
        )
        profile = base / "profile"
        # Current Firefox refuses to start when the --profile directory
        # does not exist yet ("Could not find profile folder").
        profile.mkdir()
        env = dict(os.environ)
        env["MOZ_HEADLESS"] = "1"
        proc = subprocess.run(
            [
                firefox_binary(),
                "--no-remote",
                "--headless",
                "--profile",
                str(profile),
                "--dump-dom",
                page.as_uri(),
            ],
            capture_output=True,
            text=True,
            timeout=20,
            env=env,
        )
    text = html.unescape(re.sub(r"<[^>]+>", " ", proc.stdout or ""))
    match = re.search(r"Mozilla/5\.0 .*?Firefox/[0-9][^\s<]*", text, re.DOTALL)
    if match:
        return " ".join(match.group(0).split())
    return None


def derive_user_agent() -> str:
    """Frozen UA format derived from the installed major version."""
    binary = firefox_binary()
    out = subprocess.run(
        [binary, "--version"],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    ).stdout
    match = re.search(r"(\d+)\.", out or "")
    if not match:
        raise RuntimeError(f"cannot parse {binary} version from: {out!r}")
    major = match.group(1)
    return (
        f"Mozilla/5.0 (X11; Linux x86_64; rv:{major}.0) "
        f"Gecko/20100101 Firefox/{major}.0"
    )


def print_user_agent() -> None:
    try:
        ua = probe_user_agent()
    except Exception as exc:  # headless probe may hang/fail in some sessions
        log(f"UA probe failed ({exc}); deriving from installed version")
        ua = None
    if not ua:
        ua = derive_user_agent()
        log("UA derived from installed Firefox major version (frozen format)")
    print(ua)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--print-cookies",
        action="store_true",
        help="also print the synced cookie array as JSON to stdout",
    )
    parser.add_argument(
        "--print-ua",
        action="store_true",
        help="print the Firefox User-Agent string and exit",
    )
    parser.add_argument("--storage-dir", type=Path, default=DEFAULT_STORAGE_DIR)
    parser.add_argument(
        "--cookies-sqlite",
        type=Path,
        default=None,
        help="override the Firefox cookies.sqlite path (default: auto-detect)",
    )
    args = parser.parse_args()

    if args.print_ua:
        print_user_agent()
        return 0

    cookies_db = args.cookies_sqlite or find_firefox_cookies_db()
    if cookies_db is None or not cookies_db.exists():
        roots = ", ".join(str(root) for root in FIREFOX_ROOTS)
        log(
            f"error: Firefox cookies DB not found (searched: {roots}; "
            "pass --cookies-sqlite to override)"
        )
        return 1
    try:
        cookies = read_firefox_cookies(cookies_db)
        write_seed(cookies, args.storage_dir)
    except Exception as exc:
        log(f"error: {exc}")
        return 1

    if args.print_cookies:
        sys.stdout.write(json.dumps(cookies, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
