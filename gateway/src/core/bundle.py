"""Session bundles: how signed-in Firefox profiles travel from one machine to
the gateway.

A bundle is a `tar.gz` holding `manifest.json` and one directory per profile
under `profiles/<id>/`, each with a `cookies.sqlite` snapshot and, for a profile
holding a Qwen login, the localStorage database that carries its bearer token.
Nothing else from a profile ever travels: no history, no passwords, no
`cf_clearance` (bound to the browser and IP that earned it - copying one
invalidates it, AGENTS.md lesson 2).

Two producers write the format - `scripts/flow_profile_bundle.py` on a desktop
that has this package, and the lab's stdlib-only exporter that a dashboard
one-liner downloads - and one consumer installs it: `install_bundle`, behind
`POST /admin/sessions/import` and the CLI's `import`. Installation is a merge:
each profile in the bundle replaces the one of the same id and every other
profile already on disk is left alone, so re-exporting one account never
signs the others out.

Which provider a profile serves is decided *here*, from the cookies it holds,
never from what the manifest claims.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import tarfile
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any

from core.accounts import GOOGLE_SSO_COOKIES, cookies_for, has_session, slugify
from core.firefox.local_storage import STORAGE_ROOT, read_local_storage
from core.identity import write_identity

BUNDLE_FORMAT = "api-wrapper.firefox-sessions"
BUNDLE_VERSION = 2
# The first format, still written by older checkouts of the CLI: cookies only,
# Flow/Gemini/ChatGPT, providers named in the manifest.
LEGACY_FORMAT = "api-wrapper.flow-firefox-profiles"

ACCOUNT_ID = re.compile(r"^[a-z0-9][a-z0-9-]*$")
EMAIL_SHAPE = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
PROVIDERS = ("flow", "gemini", "youtube", "chatgpt", "qwen", "facebook", "tiktok-ads")

COOKIE_FILE = "cookies.sqlite"
QWEN_STORAGE_FILE = str(STORAGE_ROOT / "https+++chat.qwen.ai" / "ls" / "data.sqlite")
BUNDLED_FILES = (COOKIE_FILE, QWEN_STORAGE_FILE)

# Cookie hosts a bundle may carry, with their subdomains. Everything else is
# stripped on export *and* on import.
# YouTube Studio reads its own `.youtube.com` session beside the Google one;
# Facebook is signed in to the same profile a Google account already lives in.
PROVIDER_COOKIE_HOSTS = ("google.com", "labs.google", "youtube.com", "chatgpt.com", "qwen.ai", "facebook.com", "tiktok.com")
# Never valid on another machine, and never useful to store here.
STRIPPED_COOKIES = ("cf_clearance", "__cf_bm")

# What proves a login, per provider - the same names each wrapper's own
# discovery requires, so "serves flow" here means "that pool will list it".
_GOOGLE_DOMAINS = ("labs.google", "google.com")
_CHATGPT_DOMAIN = "chatgpt.com"
_CHATGPT_LOGIN_COOKIE = "__Secure-next-auth.session-token.0"
_FACEBOOK_DOMAIN = "facebook.com"
# Facebook's own pair: the user id and the session secret, both required.
FACEBOOK_LOGIN_COOKIES = ("c_user", "xs")
_QWEN_DOMAIN = "qwen.ai"
_QWEN_STORAGE_ORIGIN = "chat.qwen.ai"
_QWEN_TOKEN_KEY = "token"
_TIKTOK_ADS_DOMAIN = "tiktok.com"
_TIKTOK_ADS_LOGIN_COOKIES = ("sessionid_ads", "sid_guard_ads", "sid_tt_ads")


class BundleError(RuntimeError):
    """A bundle that cannot be installed, with a message safe to show."""


@dataclass(frozen=True)
class BundleProfile:
    id: str
    path: str
    files: tuple[str, ...]
    # Learned on the exporting machine, where the real browser is signed in,
    # so an imported account has a name before any browser runs here.
    email: str | None = None
    label: str | None = None
    # Every account the profile holds, by provider - Google accounts, their
    # YouTube channels, ChatGPT, Facebook - with names and pictures, read by
    # the exporter where the browser is signed in (`identify` in exporter.py).
    accounts: dict[str, Any] | None = None


# A bundle's `accounts` is reading matter for the roster, never a credential:
# it is bounded, and only these providers may appear in it.
ACCOUNT_PROVIDERS = ("google", "youtube", "chatgpt", "qwen", "facebook", "tiktok-ads")
MAX_ACCOUNTS_BYTES = 64 * 1024


def _check_accounts(account_id: str, accounts: Any) -> dict[str, Any] | None:
    if accounts is None:
        return None
    if not isinstance(accounts, dict) or any(key not in ACCOUNT_PROVIDERS for key in accounts):
        raise BundleError(f"Profile {account_id!r} carries a malformed account list")
    if len(json.dumps(accounts)) > MAX_ACCOUNTS_BYTES:
        raise BundleError(f"Profile {account_id!r} carries an oversized account list")
    return accounts


@dataclass(frozen=True)
class InstalledProfile:
    id: str
    providers: tuple[str, ...]
    action: str  # "added" | "replaced"
    email: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {"id": self.id, "providers": list(self.providers), "action": self.action, "email": self.email}


def account_id_for(profile_dir: Path) -> str:
    """The id a profile directory gets, on the desktop and on the gateway alike.

    Mirrors `core.accounts._account_id`: Firefox's `xxxxxxxx.` hash prefix is
    dropped and the rest slugified, so `abcd1234.default-release` and a bundle's
    `default-release` are the same account and a re-import lands on it.
    """
    return slugify(re.sub(r"^[a-z0-9]{8}\.", "", profile_dir.name))


# ── Snapshots ────────────────────────────────────────────────────────────────


def snapshot_sqlite(source: Path, destination: Path) -> None:
    """A consistent copy of a SQLite database, live WAL included, verified."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    try:
        with (
            sqlite3.connect(f"{source.resolve().as_uri()}?mode=ro", uri=True) as src,
            sqlite3.connect(destination) as dst,
        ):
            src.backup(dst)
            # Firefox keeps its jar in WAL mode and the backup carries that
            # setting over, so the next write here would leave `-wal`/`-shm`
            # sidecars beside the snapshot - files a bundle may not carry.
            dst.execute("PRAGMA journal_mode=DELETE")
            verdict = dst.execute("PRAGMA integrity_check").fetchone()
    except sqlite3.Error as exc:
        raise BundleError(f"Could not snapshot {source.name} of {source.parent.name}: {exc}") from exc
    if verdict != ("ok",):
        raise BundleError(f"{source.parent.name} produced an invalid {source.name}")
    destination.chmod(0o600)


# Kept for the CLI, which named it this way.
snapshot_cookie_database = snapshot_sqlite


def _host_clause() -> tuple[str, list[str]]:
    clauses: list[str] = []
    params: list[str] = []
    for host in PROVIDER_COOKIE_HOSTS:
        clauses.append("host = ? OR host = ? OR host LIKE ? OR host LIKE ?")
        params += [host, f".{host}", f"%.{host}", f".%.{host}"]
    return " OR ".join(clauses), params


def strip_cookies(cookie_file: Path) -> int:
    """Remove every cookie a bundle must not carry; returns how many were kept."""
    where, params = _host_clause()
    try:
        with sqlite3.connect(cookie_file) as db:
            db.execute(f"DELETE FROM moz_cookies WHERE NOT ({where})", params)
            placeholders = ",".join("?" * len(STRIPPED_COOKIES))
            db.execute(f"DELETE FROM moz_cookies WHERE name IN ({placeholders})", STRIPPED_COOKIES)
            (kept,) = db.execute("SELECT count(*) FROM moz_cookies").fetchone()
            db.commit()
            # Deleted rows stay in the file's free pages until it is vacuumed -
            # a stripped jar must not still carry the bytes it stripped.
            db.execute("VACUUM")
    except sqlite3.Error as exc:
        raise BundleError(f"Could not sanitise {cookie_file.parent.name}: {exc}") from exc
    return int(kept)


# ── Detection ────────────────────────────────────────────────────────────────


def detect_providers(profile_dir: Path) -> tuple[str, ...]:
    """Which providers this profile can serve, from what it actually holds."""
    cookie_file = profile_dir / COOKIE_FILE
    if not cookie_file.is_file():
        return ()
    found: list[str] = []
    if has_session(cookies_for(cookie_file, _GOOGLE_DOMAINS), GOOGLE_SSO_COOKIES):
        found += ["flow", "gemini", "youtube"]
    if has_session(cookies_for(cookie_file, (_CHATGPT_DOMAIN,)), (_CHATGPT_LOGIN_COOKIE,)):
        found.append("chatgpt")
    if cookies_for(cookie_file, (_QWEN_DOMAIN,)) and read_local_storage(
        profile_dir, _QWEN_STORAGE_ORIGIN, _QWEN_TOKEN_KEY
    ):
        found.append("qwen")
    facebook = cookies_for(cookie_file, (_FACEBOOK_DOMAIN,))
    # Both, unlike Google's any-of: `c_user` outlives a sign-out on its own.
    if all(has_session(facebook, (name,)) for name in FACEBOOK_LOGIN_COOKIES):
        found.append("facebook")
    if has_session(cookies_for(cookie_file, (_TIKTOK_ADS_DOMAIN,)), _TIKTOK_ADS_LOGIN_COOKIES):
        found.append("tiktok-ads")
    return tuple(found)


# ── Writing ──────────────────────────────────────────────────────────────────


def write_bundle(
    profiles: Sequence[tuple[str, Path]],
    archive_path: Path,
    *,
    identities: dict[str, dict[str, str | None]] | None = None,
) -> list[BundleProfile]:
    """Snapshot `(id, profile_dir)` pairs into `archive_path`.

    Each profile's files are snapshotted into a scratch directory, the cookie
    jar stripped to provider hosts, and only then archived - the user's own
    profile is never written to.
    """
    if not profiles:
        raise BundleError("No profile holds a provider session")
    entries: list[BundleProfile] = []
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="session-bundle-") as scratch:
        root = Path(scratch)
        for account_id, profile_dir in profiles:
            if not ACCOUNT_ID.fullmatch(account_id):
                raise BundleError(f"Invalid account id {account_id!r}")
            target = root / "profiles" / account_id
            files: list[str] = []
            for relative in BUNDLED_FILES:
                source = profile_dir / relative
                if not source.is_file():
                    continue
                snapshot_sqlite(source, target / relative)
                files.append(relative)
            if COOKIE_FILE not in files:
                raise BundleError(f"Profile {profile_dir.name} has no {COOKIE_FILE}")
            strip_cookies(target / COOKIE_FILE)
            who = (identities or {}).get(account_id, {})
            entries.append(
                BundleProfile(account_id, f"profiles/{account_id}", tuple(files), email=who.get("email"), label=who.get("label"))
            )
        manifest = {
            "format": BUNDLE_FORMAT,
            "version": BUNDLE_VERSION,
            "created_at": datetime.now(UTC).isoformat(),
            "profiles": [
                {
                    "id": entry.id,
                    "path": entry.path,
                    "files": list(entry.files),
                    **({"email": entry.email} if entry.email else {}),
                    **({"label": entry.label} if entry.label else {}),
                }
                for entry in entries
            ],
        }
        (root / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        with tarfile.open(archive_path, "w:gz") as archive:
            archive.add(root / "manifest.json", arcname="manifest.json")
            for entry in entries:
                archive.add(root / entry.path, arcname=entry.path)
    archive_path.chmod(0o600)
    return entries


# ── Reading ──────────────────────────────────────────────────────────────────


def safe_extract(archive_path: Path, destination: Path) -> None:
    destination.mkdir(parents=True, mode=0o700)
    try:
        archive = tarfile.open(archive_path, "r:gz")  # noqa: SIM115 - closed by the `with` below
    except (tarfile.TarError, OSError, EOFError) as exc:
        raise BundleError("The profile bundle is not a gzipped tar archive") from exc
    with archive:
        for member in archive.getmembers():
            relative = PurePosixPath(member.name)
            if relative.is_absolute() or ".." in relative.parts:
                raise BundleError("The profile bundle contains an unsafe path")
            target = destination.joinpath(*relative.parts)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True, mode=0o700)
                continue
            if not member.isfile():
                raise BundleError("The profile bundle contains an unsupported entry")
            source = archive.extractfile(member)
            if source is None:
                raise BundleError(f"Could not read {member.name} from the profile bundle")
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with source, target.open("wb") as output:
                shutil.copyfileobj(source, output)
            target.chmod(0o600)


def _check_sqlite(path: Path, what: str) -> None:
    try:
        with sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True) as db:
            verdict = db.execute("PRAGMA integrity_check").fetchone()
    except sqlite3.Error as exc:
        raise BundleError(f"{what} is not a valid database") from exc
    if verdict != ("ok",):
        raise BundleError(f"{what} is not a valid database")


def load_manifest(root: Path) -> list[BundleProfile]:
    try:
        manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise BundleError("The profile bundle has no valid manifest") from exc
    fmt, version = manifest.get("format"), manifest.get("version")
    if (fmt, version) not in ((BUNDLE_FORMAT, BUNDLE_VERSION), (LEGACY_FORMAT, 1)):
        raise BundleError("The profile bundle format or version is not supported")
    profiles = manifest.get("profiles")
    if not isinstance(profiles, list) or not profiles:
        raise BundleError("The profile bundle contains no profiles")

    checked: list[BundleProfile] = []
    seen: set[str] = set()
    for profile in profiles:
        if not isinstance(profile, dict):
            raise BundleError("The profile bundle has an invalid profile entry")
        account_id = profile.get("id")
        relative = profile.get("path")
        if (
            not isinstance(account_id, str)
            or not ACCOUNT_ID.fullmatch(account_id)
            or account_id in seen
            or relative != f"profiles/{account_id}"
        ):
            raise BundleError("The profile bundle has an invalid account mapping")
        files = profile.get("files", [COOKIE_FILE])
        email = profile.get("email")
        label = profile.get("label")
        if email is not None and not (isinstance(email, str) and EMAIL_SHAPE.fullmatch(email)):
            raise BundleError(f"Profile {account_id!r} carries a malformed email")
        if label is not None and not (isinstance(label, str) and 0 < len(label) <= 120):
            raise BundleError(f"Profile {account_id!r} carries a malformed label")
        if (
            not isinstance(files, list)
            or COOKIE_FILE not in files
            or any(name not in BUNDLED_FILES for name in files)
        ):
            raise BundleError(f"Profile {account_id!r} names a file a bundle may not carry")
        for name in files:
            path = root / relative / name
            if not path.is_file():
                raise BundleError(f"Profile {account_id!r} is missing {name}")
            _check_sqlite(path, f"{name} of profile {account_id!r}")
        # Only the declared files may exist: a bundle is not a profile backup.
        for path in (root / relative).rglob("*"):
            if path.is_file() and str(path.relative_to(root / relative)) not in files:
                raise BundleError(f"Profile {account_id!r} carries an undeclared file")
        accounts = _check_accounts(account_id, profile.get("accounts"))
        seen.add(account_id)
        checked.append(BundleProfile(account_id, relative, tuple(files), email=email, label=label, accounts=accounts))
    return checked


def _lock_down(root: Path) -> None:
    for path in [root, *root.rglob("*")]:
        path.chmod(0o700 if path.is_dir() else 0o600)


def install_bundle(
    archive_path: Path, destination: Path, *, replace_all: bool = False
) -> list[InstalledProfile]:
    """Merge a bundle into `destination/<id>/`, one atomic rename per profile.

    `replace_all` first removes every profile the bundle does not name - the
    old CLI's behaviour, for a machine being set up from scratch.
    """
    destination = destination.expanduser().resolve()
    destination.mkdir(parents=True, exist_ok=True, mode=0o700)
    installed: list[InstalledProfile] = []
    with tempfile.TemporaryDirectory(prefix="session-import-") as temporary:
        extracted = Path(temporary) / "extracted"
        safe_extract(archive_path, extracted)
        profiles = load_manifest(extracted)
        for profile in profiles:
            strip_cookies(extracted / profile.path / COOKIE_FILE)
        if replace_all:
            keep = {profile.id for profile in profiles}
            for child in destination.iterdir():
                if child.is_dir() and not child.name.startswith(".") and child.name not in keep:
                    shutil.rmtree(child)
        for profile in profiles:
            target = destination / profile.id
            incoming = destination / f".{profile.id}.incoming-{os.getpid()}"
            backup = destination / f".{profile.id}.backup-{os.getpid()}"
            for stale in (incoming, backup):
                if stale.exists():
                    shutil.rmtree(stale)
            shutil.copytree(extracted / profile.path, incoming)
            _lock_down(incoming)
            existed = target.exists()
            try:
                if existed:
                    target.replace(backup)
                incoming.replace(target)
                if backup.exists():
                    shutil.rmtree(backup)
            except Exception:
                if not target.exists() and backup.exists():
                    backup.replace(target)
                raise
            if profile.email or profile.label or profile.accounts:
                write_identity(
                    target,
                    googleEmail=profile.email,
                    label=profile.label,
                    accounts=json.dumps(profile.accounts) if profile.accounts else None,
                )
            installed.append(
                InstalledProfile(
                    profile.id, detect_providers(target), "replaced" if existed else "added", email=profile.email
                )
            )
    return installed


def installed_profiles(destination: Path) -> dict[str, tuple[str, ...]]:
    """`{id: providers}` for every profile under an imported root."""
    if not destination.is_dir():
        return {}
    return {
        child.name: detect_providers(child)
        for child in sorted(destination.iterdir())
        if child.is_dir() and not child.name.startswith(".") and (child / COOKIE_FILE).is_file()
    }
