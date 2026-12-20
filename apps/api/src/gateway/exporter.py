#!/usr/bin/env python3
"""Send this computer's signed-in Firefox sessions to the lab's AI gateway.

Run the one line Settings → Gateway shows; it downloads this file and runs it.
Python 3 standard library only, so any desktop with python3 and curl can run
it — nothing is installed and nothing is left behind.

What travels: for every Firefox profile on this machine that holds a Flow,
Gemini, YouTube, ChatGPT, Qwen, Facebook or TikTok Ads login, a *snapshot* of
its cookie jar with every cookie for any other site removed, Cloudflare's
per-machine clearance removed, and (for Qwen) the localStorage database
holding its token. Your profile is read, never written; passwords, history
and bookmarks are never touched.

    python3 exporter.py --to https://lab/api/gateway/import --token <token>
        [--profile-dir DIR ...]   only these profile directories
        [--replace-all]           also remove gateway profiles not in this export
        [--dry-run]               show what would be sent, send nothing
"""

from __future__ import annotations

import argparse
import configparser
import hashlib
import io
import json
import os
import re
import sqlite3
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

BUNDLE_FORMAT = "api-wrapper.firefox-sessions"
BUNDLE_VERSION = 2

PROVIDER_HOSTS = ("google.com", "labs.google", "youtube.com", "chatgpt.com", "qwen.ai", "facebook.com", "tiktok.com")
STRIPPED_COOKIES = ("cf_clearance", "__cf_bm")
QWEN_STORAGE = Path("storage/default/https+++chat.qwen.ai/ls/data.sqlite")

GOOGLE_LOGIN = ("SAPISID", "__Secure-1PSID")
CHATGPT_LOGIN = ("__Secure-next-auth.session-token.0",)
# Both are needed: `c_user` alone outlives a sign-out.
FACEBOOK_LOGIN = ("c_user", "xs")
# Any one proves a login to TikTok Ads Manager specifically - the plain
# `sessionid` (regular TikTok) is a different login and does not count.
TIKTOK_ADS_LOGIN = ("sessionid_ads", "sid_guard_ads", "sid_tt_ads")

# Chrome's own endpoint for "who is signed in here": one small POST with a
# profile's Google cookies answers with the address. It is what lets every
# account carry its Gmail instead of a directory slug, and it is read here
# rather than on the gateway so the operator sees the name at export time.
LIST_ACCOUNTS_URL = (
    "https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard"
)
EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
IDENTITY_TIMEOUT = 10


def firefox_roots() -> list[Path]:
    home = Path.home()
    return [
        home / ".config" / "mozilla" / "firefox",
        home / ".mozilla" / "firefox",
        home / "snap" / "firefox" / "common" / ".mozilla" / "firefox",
        home / ".var" / "app" / "org.mozilla.firefox" / ".mozilla" / "firefox",
    ]


def google_email(cookie_file: Path) -> str | None:
    """The address a profile's Google cookies are signed in as, or None.

    Best effort in every direction: no network, an odd answer or no Google
    login at all all mean "no name", never a failed export.
    """
    try:
        with sqlite3.connect(f"{cookie_file.resolve().as_uri()}?mode=ro", uri=True) as db:
            rows = db.execute(
                "SELECT name, value FROM moz_cookies WHERE host LIKE '%google.com'"
            ).fetchall()
    except sqlite3.Error:
        return None
    jar = "; ".join(f"{name}={value}" for name, value in rows if value)
    if not jar:
        return None
    request = urllib.request.Request(
        LIST_ACCOUNTS_URL,
        data=b"",
        headers={"Cookie": jar, "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"},
    )
    try:
        with urllib.request.urlopen(request, timeout=IDENTITY_TIMEOUT) as answer:
            body = answer.read().decode("utf-8", "replace")
    except (urllib.error.URLError, OSError, ValueError):
        return None
    found = EMAIL.search(body)
    return found.group(0) if found else None


# ── Who each profile is signed in as ─────────────────────────────────────────
#
# Read here, on the operator's machine, where the real browser is signed in,
# and carried to the server inside the bundle: every account a profile holds -
# its Google account (and every YouTube channel it manages), and the optional
# ChatGPT and Facebook logins - with a name and a picture, so Settings ->
# Gateway shows people rather than directory names. Best effort throughout: a
# lookup that fails leaves that account nameless, never fails the export.

BROWSER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"
SWITCHER_URL = "https://www.youtube.com/getAccountSwitcherEndpoint"
CHATGPT_SESSION_URL = "https://chatgpt.com/api/auth/session"
FACEBOOK_PICTURE = "https://graph.facebook.com/{id}/picture?type=large"
TITLE = re.compile(r"<title[^>]*>([^<]{1,200})</title>", re.IGNORECASE)


def _jar(cookie_file: Path, *hosts: str) -> str:
    try:
        with sqlite3.connect(f"{cookie_file.resolve().as_uri()}?mode=ro", uri=True) as db:
            rows = db.execute("SELECT host, name, value FROM moz_cookies").fetchall()
    except sqlite3.Error:
        return ""
    return "; ".join(
        f"{name}={value}" for host, name, value in rows if value and any(host.lstrip(".").endswith(h) for h in hosts)
    )


def _sapisid_hash(jar: str, origin: str) -> str | None:
    """Google's signed-request header, made from the jar's own SAPISID - what
    youtube.com's pages send with their own API calls."""
    found = re.search(r"(?:^|; )(?:SAPISID|__Secure-3PAPISID)=([^;]+)", jar)
    if not found:
        return None
    stamp = str(int(datetime.now(UTC).timestamp()))
    digest = hashlib.sha1(f"{stamp} {found.group(1)} {origin}".encode()).hexdigest()
    return f"SAPISIDHASH {stamp}_{digest}"


def _fetch(url: str, jar: str, *, data: bytes | None = None, origin: str | None = None) -> str | None:
    if not jar:
        return None
    headers = {"Cookie": jar, "User-Agent": BROWSER_AGENT, "Accept-Language": "en-US"}
    if origin:
        signed = _sapisid_hash(jar, origin)
        if signed:
            headers.update({"Authorization": signed, "X-Origin": origin, "X-Goog-AuthUser": "0", "Origin": origin, "Referer": origin + "/"})
    request = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=IDENTITY_TIMEOUT) as answer:
            return answer.read(4_000_000).decode("utf-8", "replace")
    except (urllib.error.URLError, OSError, ValueError):
        return None


def google_accounts(cookie_file: Path) -> list[dict]:
    """Every Google account signed in to the profile: name, address, photo.

    ListAccounts answers `["gaia.l.a.r", [[kind, n, name, email, photo, ...], ...]]`.
    """
    body = _fetch(LIST_ACCOUNTS_URL, _jar(cookie_file, "google.com"), data=b"")
    if not body:
        return []
    try:
        listed = json.loads(body)[1]
    except (ValueError, IndexError, TypeError):
        found = EMAIL.search(body)
        return [{"email": found.group(0)}] if found else []
    accounts = []
    for item in listed if isinstance(listed, list) else []:
        if not isinstance(item, list):
            continue
        email = next((v for v in item if isinstance(v, str) and EMAIL.fullmatch(v)), None)
        if not email:
            continue
        name = item[2] if len(item) > 2 and isinstance(item[2], str) and "@" not in item[2] else None
        photo = next((v for v in item if isinstance(v, str) and v.startswith("https://")), None)
        accounts.append({"email": email, "name": name, "photo": photo, "authuser": len(accounts)})
    return accounts


def _text(node: object) -> str | None:
    if isinstance(node, dict):
        if isinstance(node.get("simpleText"), str):
            return node["simpleText"].strip()
        runs = node.get("runs")
        if isinstance(runs, list):
            return "".join(str(run.get("text", "")) for run in runs if isinstance(run, dict)).strip() or None
    return None


def youtube_channels(cookie_file: Path) -> list[dict]:
    """The YouTube channel of each Google account in the profile, with its avatar."""
    body = _fetch(SWITCHER_URL, _jar(cookie_file, "google.com", "youtube.com"), origin="https://www.youtube.com")
    if not body:
        return []
    try:
        payload = json.loads(body.removeprefix(")]}'").lstrip())
    except ValueError:
        return []
    channels: list[dict] = []

    def visit(node: object) -> None:
        if isinstance(node, dict):
            item = node.get("accountItem")
            if isinstance(item, dict) and item.get("hasChannel", True):
                tokens = ((item.get("serviceEndpoint") or {}).get("selectActiveIdentityEndpoint") or {}).get("supportedTokens") or []
                key = next((t["offlineCacheKeyToken"].get("clientCacheKey") for t in tokens if isinstance(t, dict) and "offlineCacheKeyToken" in t), None)
                signin = next((t["accountSigninToken"].get("signinUrl") for t in tokens if isinstance(t, dict) and "accountSigninToken" in t), "") or ""
                match = re.search(r"authuser=(\d+)", signin)
                photos = ((item.get("accountPhoto") or {}).get("thumbnails")) or []
                channels.append(
                    {
                        "title": _text(item.get("accountName")),
                        "handle": _text(item.get("channelHandle")),
                        "channel_id": (key if str(key).startswith("UC") else f"UC{key}") if key else None,
                        "authuser": int(match.group(1)) if match else None,
                        "avatar": photos[-1].get("url") if photos and isinstance(photos[-1], dict) else None,
                        "subscribers": _text(item.get("accountByline")),
                    }
                )
                return
            for value in node.values():
                visit(value)
        elif isinstance(node, list):
            for value in node:
                visit(value)

    visit(payload)
    return channels


def chatgpt_account(cookie_file: Path) -> dict | None:
    """ChatGPT's own answer about who is signed in, when Cloudflare lets it through."""
    body = _fetch(CHATGPT_SESSION_URL, _jar(cookie_file, "chatgpt.com"))
    try:
        user = (json.loads(body or "") or {}).get("user") or {}
    except (ValueError, AttributeError):
        return None
    if not user:
        return None
    return {"email": user.get("email"), "name": user.get("name"), "photo": user.get("image") or user.get("picture")}


def facebook_account(cookie_file: Path) -> dict | None:
    """The Facebook login in the profile: its id, name and profile picture."""
    try:
        with sqlite3.connect(f"{cookie_file.resolve().as_uri()}?mode=ro", uri=True) as db:
            row = db.execute("SELECT value FROM moz_cookies WHERE name = 'c_user' AND host LIKE '%facebook.com'").fetchone()
    except sqlite3.Error:
        row = None
    if not row or not row[0]:
        return None
    user_id = str(row[0])
    page = _fetch(f"https://www.facebook.com/profile.php?id={user_id}", _jar(cookie_file, "facebook.com")) or ""
    title = TITLE.search(page)
    name = re.sub(r"\s*\|\s*Facebook$", "", title.group(1).strip()) if title else None
    if name and name.lower() in ("facebook", "log in or sign up to view", "log into facebook"):
        name = None
    return {"user_id": user_id, "name": name, "photo": FACEBOOK_PICTURE.format(id=user_id)}


def identify(cookie_file: Path, providers: list[str]) -> dict:
    """Every account one profile holds, by provider."""
    found: dict = {}
    if "flow" in providers or "gemini" in providers or "youtube" in providers:
        google = google_accounts(cookie_file)
        if google:
            found["google"] = google
        channels = youtube_channels(cookie_file)
        if channels:
            found["youtube"] = channels
    if "chatgpt" in providers:
        found["chatgpt"] = chatgpt_account(cookie_file) or {}
    if "qwen" in providers:
        found["qwen"] = {}
    if "facebook" in providers:
        facebook = facebook_account(cookie_file)
        if facebook:
            found["facebook"] = facebook
    if "tiktok-ads" in providers:
        # No public "who am I" endpoint checked yet; the login itself is the
        # signal, same as Qwen's entry below.
        found["tiktok-ads"] = {}
    return found


def profile_labels(root: Path) -> dict[Path, str]:
    """Firefox's own name for each profile (`profiles.ini` `Name=`)."""
    labels: dict[Path, str] = {}
    ini = root / "profiles.ini"
    if not ini.is_file():
        return labels
    parser = configparser.ConfigParser(interpolation=None)
    try:
        parser.read(ini, encoding="utf-8")
    except configparser.Error:
        return labels
    for section in parser.sections():
        raw, name = parser[section].get("Path"), parser[section].get("Name")
        if not raw or not name:
            continue
        path = Path(raw)
        if parser[section].get("IsRelative", "1") == "1" or not path.is_absolute():
            path = root / path
        labels[path] = name
    return labels


def profiles_in(root: Path) -> list[Path]:
    """Every profile directory under a Firefox root, `profiles.ini` or not."""
    if not root.is_dir():
        return []
    found: list[Path] = []
    ini = root / "profiles.ini"
    if ini.is_file():
        parser = configparser.ConfigParser(interpolation=None)
        parser.read(ini, encoding="utf-8")
        for section in parser.sections():
            raw = parser[section].get("Path")
            if not raw:
                continue
            path = Path(raw)
            if parser[section].get("IsRelative", "1") == "1" or not path.is_absolute():
                path = root / path
            found.append(path)
    for child in sorted(root.iterdir()):
        if child.is_dir() and (child / "cookies.sqlite").is_file() and child not in found:
            found.append(child)
    return [path for path in found if (path / "cookies.sqlite").is_file()]


def account_id_for(profile_dir: Path) -> str:
    """The same id the gateway derives: hash prefix dropped, then slugified."""
    name = re.sub(r"^[a-z0-9]{8}\.", "", profile_dir.name)
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return slug or "profile"


def snapshot(source: Path, destination: Path) -> None:
    """A consistent copy through SQLite's backup API — safe while Firefox runs."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    with (
        sqlite3.connect(f"{source.resolve().as_uri()}?mode=ro", uri=True) as src,
        sqlite3.connect(destination) as dst,
    ):
        src.backup(dst)
        # Firefox keeps its jar in WAL mode and the backup carries that over;
        # the strip below would then leave `-wal`/`-shm` files beside the
        # snapshot, which the gateway refuses as undeclared.
        dst.execute("PRAGMA journal_mode=DELETE")
        if dst.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            raise RuntimeError(f"{source} did not copy cleanly")
    destination.chmod(0o600)


def strip_cookies(cookie_file: Path) -> dict[str, int]:
    """Keep only provider cookies; drop the clearance. Returns per-host counts."""
    clauses, params = [], []
    for host in PROVIDER_HOSTS:
        clauses.append("host = ? OR host = ? OR host LIKE ? OR host LIKE ?")
        params += [host, f".{host}", f"%.{host}", f".%.{host}"]
    with sqlite3.connect(cookie_file) as db:
        db.execute(f"DELETE FROM moz_cookies WHERE NOT ({' OR '.join(clauses)})", params)
        db.execute(
            f"DELETE FROM moz_cookies WHERE name IN ({','.join('?' * len(STRIPPED_COOKIES))})",
            STRIPPED_COOKIES,
        )
        db.commit()
        db.execute("VACUUM")
        rows = db.execute("SELECT host, name FROM moz_cookies").fetchall()
    counts: dict[str, int] = {}
    for host, _ in rows:
        counts[host] = counts.get(host, 0) + 1
    return counts


def logins(cookie_file: Path, storage: Path | None) -> list[str]:
    """Which providers this (already stripped) jar can sign in to."""
    with sqlite3.connect(cookie_file) as db:
        names = {(host, name) for host, name in db.execute("SELECT host, name FROM moz_cookies")}
    found = []
    if any(name in GOOGLE_LOGIN and host.endswith("google.com") for host, name in names):
        found += ["flow", "gemini", "youtube"]
    if any(name in CHATGPT_LOGIN and host.endswith("chatgpt.com") for host, name in names):
        found.append("chatgpt")
    if storage is not None and any(host.endswith("qwen.ai") for host, _ in names):
        try:
            with sqlite3.connect(f"file:{storage}?immutable=1", uri=True) as db:
                row = db.execute("SELECT value FROM data WHERE key = 'token'").fetchone()
        except sqlite3.Error:
            row = None
        if row and row[0]:
            found.append("qwen")
    facebook = {name for host, name in names if host.endswith("facebook.com")}
    if all(name in facebook for name in FACEBOOK_LOGIN):
        found.append("facebook")
    if any(name in TIKTOK_ADS_LOGIN and host.endswith("tiktok.com") for host, name in names):
        found.append("tiktok-ads")
    return found


def describe(accounts: dict) -> list[str]:
    """One line per account, for the terminal."""
    lines = []
    for google in accounts.get("google") or []:
        lines.append(f"Google    {google.get('name') or '?'} <{google.get('email')}>")
    for channel in accounts.get("youtube") or []:
        handle = f" {channel['handle']}" if channel.get("handle") else ""
        lines.append(f"YouTube   {channel.get('title') or '?'}{handle} ({channel.get('channel_id') or '?'})")
    if "chatgpt" in accounts:
        chat = accounts["chatgpt"]
        lines.append(f"ChatGPT   {chat.get('name') or ''} <{chat.get('email') or 'signed in'}>")
    if "qwen" in accounts:
        lines.append("Qwen      signed in")
    if accounts.get("facebook"):
        lines.append(f"Facebook  {accounts['facebook'].get('name') or '?'} ({accounts['facebook'].get('user_id')})")
    if "tiktok-ads" in accounts:
        lines.append("TikTok Ads  signed in")
    return lines


def build(profile_dirs: list[Path], scratch: Path) -> tuple[bytes, list[dict]]:
    entries = []
    labels = {path: name for root in firefox_roots() for path, name in profile_labels(root).items()}
    seen: set[str] = set()
    for profile_dir in profile_dirs:
        base = account_id_for(profile_dir)
        account_id, suffix = base, 2
        while account_id in seen:
            account_id, suffix = f"{base}-{suffix}", suffix + 1
        target = scratch / "profiles" / account_id
        try:
            snapshot(profile_dir / "cookies.sqlite", target / "cookies.sqlite")
        except (sqlite3.Error, RuntimeError, OSError) as exc:
            print(f"  skip {profile_dir}: {exc}", file=sys.stderr)
            continue
        counts = strip_cookies(target / "cookies.sqlite")
        files = ["cookies.sqlite"]
        storage = None
        if (profile_dir / QWEN_STORAGE).is_file():
            try:
                snapshot(profile_dir / QWEN_STORAGE, target / QWEN_STORAGE)
                storage = target / QWEN_STORAGE
                files.append(str(QWEN_STORAGE))
            except (sqlite3.Error, RuntimeError, OSError):
                pass
        providers = logins(target / "cookies.sqlite", storage)
        if not providers:
            print(f"  skip {profile_dir.name}: no provider login ({sum(counts.values())} provider cookies)")
            for path in sorted(target.rglob("*"), reverse=True):
                path.unlink() if path.is_file() else path.rmdir()
            continue
        seen.add(account_id)
        accounts = identify(target / "cookies.sqlite", providers)
        google = accounts.get("google") or []
        email = google[0].get("email") if google else google_email(target / "cookies.sqlite")
        # The Gmail signed in there names the account on the gateway; the
        # Firefox profile's own name ("default-release") only when there is none.
        label = None if email else labels.get(profile_dir)
        who = f" — {email}" if email else ""
        print(f"  {account_id}{who}: {', '.join(providers)}   ({profile_dir})")
        for line in describe(accounts):
            print(f"      {line}")
        entry = {"id": account_id, "path": f"profiles/{account_id}", "files": files, "providers": providers}
        if email:
            entry["email"] = email
        if label:
            entry["label"] = label
        if accounts:
            entry["accounts"] = accounts
        entries.append(entry)
    if not entries:
        raise SystemExit("No Firefox profile on this machine is signed in to Flow, Gemini, YouTube, ChatGPT, Qwen, Facebook or TikTok Ads.")
    manifest = {
        "format": BUNDLE_FORMAT,
        "version": BUNDLE_VERSION,
        "created_at": datetime.now(UTC).isoformat(),
        "profiles": [{k: v for k, v in entry.items() if k != "providers"} for entry in entries],
    }
    (scratch / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        tar.add(scratch / "manifest.json", arcname="manifest.json")
        for entry in entries:
            tar.add(scratch / entry["path"], arcname=entry["path"])
    return buffer.getvalue(), entries


def upload(url: str, token: str, payload: bytes, *, replace_all: bool) -> dict:
    target = f"{url}?token={token}" + ("&replace_all=true" if replace_all else "")
    request = urllib.request.Request(
        target, data=payload, method="POST", headers={"Content-Type": "application/gzip"}
    )
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            return json.loads(response.read().decode())
    except urllib.error.HTTPError as exc:
        body = exc.read().decode(errors="replace")
        try:
            message = json.loads(body).get("message") or body
        except json.JSONDecodeError:
            message = body
        raise SystemExit(f"The lab refused the import ({exc.code}): {message}") from None
    except urllib.error.URLError as exc:
        raise SystemExit(f"Could not reach the lab at {url}: {exc.reason}") from None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--to", help="the lab's import URL")
    parser.add_argument("--token", help="the one-time token Settings → Gateway showed")
    parser.add_argument("--profile-dir", type=Path, action="append", default=[])
    parser.add_argument("--replace-all", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument(
        "--identify",
        action="store_true",
        help="only list who every profile is signed in as (names, addresses, pictures, channels, Pages); send nothing",
    )
    parser.add_argument("--json", type=Path, help="with --identify, also write the result here")
    args = parser.parse_args()
    if not args.identify and not (args.to and args.token):
        parser.error("--to and --token are required (or --identify to only list the accounts)")

    os.umask(0o077)
    profile_dirs = [d.expanduser() for d in args.profile_dir] or [
        p for root in firefox_roots() for p in profiles_in(root)
    ]
    if not profile_dirs:
        raise SystemExit("No Firefox profile found. Pass --profile-dir <directory holding cookies.sqlite>.")
    print("Reading Firefox profiles:")
    with tempfile.TemporaryDirectory(prefix="lab-sessions-") as scratch:
        payload, entries = build(profile_dirs, Path(scratch))
    if args.identify:
        found = [
            {"id": e["id"], "label": e.get("label"), "providers": e["providers"], "accounts": e.get("accounts", {})}
            for e in entries
        ]
        if args.json:
            args.json.write_text(json.dumps(found, indent=2, ensure_ascii=False), encoding="utf-8")
            print(f"Wrote {args.json}.")
        return 0
    print(f"Bundle: {len(entries)} profile(s), {len(payload) // 1024} KB.")
    if args.dry_run:
        print("Dry run: nothing sent.")
        return 0
    result = upload(args.to, args.token, payload, replace_all=args.replace_all)
    for profile in result.get("profiles", []):
        served = ", ".join(profile.get("providers") or []) or "no login recognised"
        who = f" — {profile['email']}" if profile.get("email") else ""
        print(f"  {profile['action']} {profile['id']}{who}: {served}")
        same = profile.get("same_account_as") or []
        if same:
            print(f"      same Google account as {', '.join(same)}")
    if result.get("restart_required"):
        print("New accounts: the gateway is restarting to load them (about a minute).")
    else:
        print("Done: the gateway picked the sessions up without a restart.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
