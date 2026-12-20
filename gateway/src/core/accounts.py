"""Find every account a provider can use, one per Firefox profile.

A web session belongs to a browser profile, so N accounts means N profiles.
Discovery is automatic: any Firefox profile carrying the cookie that proves a
login becomes an account, which means adding another account is "sign in inside a
new Firefox profile" and never an edit to `.env`.

Written for Flow and generalised once Gemini and ChatGPT needed the same thing.
The provider supplies only its own two facts - which domains to read and which
cookie proves a session - and everything else here is shared.

Two findings shape this module, both from Flow and both general:

* **The obvious cookie is not always the session.** Flow's `labs.google`
  NextAuth token is indistinguishable from sending nothing at all to
  `flow.google.com`, a different registrable domain that never receives it
  (AGENTS.md lesson 98e). Name the cookie that actually authenticates.
* Firefox leaves a removed profile's directory - cookies and all - on disk while
  dropping it from `profiles.ini`, so discovery has to look at directories too
  (`include_unlisted=True`). A live second account was invisible for exactly this
  reason.
"""

import json
import re
import shutil
import sqlite3
import tempfile
import time
import unicodedata
from collections.abc import Sequence
from contextlib import closing
from dataclasses import dataclass, field, replace
from pathlib import Path

from core.firefox import discover_firefox_profiles
from core.identity import read_identity, resolve_email
from core.firefox.profiles import logger, profile_names

# Google's SSO pair, kept here because three providers want exactly it. Either is
# enough: Google sets both on a normal sign-in, but the pair a given profile
# carries varies with how it was signed in, so requiring both would reject
# working accounts.
GOOGLE_SSO_COOKIES = ("SAPISID", "__Secure-1PSID")
GOOGLE_DOMAINS = ("google.com",)
# Firefox's `<hash>.<name>` directory convention. A convention, not a rule, so the
# name is only stripped when the prefix actually looks like one.
DIR_PREFIX = re.compile(r"^[a-z0-9]{8}\.")
CACHE_NAME = "account.json"


@dataclass(frozen=True)
class Account:
    """One account, and the two directories that make it usable."""

    id: str
    label: str
    cookie_file: Path
    # This account's own Playwright profile. Never shared: a second process on one
    # profile dir dies on a browser lock (AGENTS.md lesson 18). Providers that
    # need no browser (Gemini talks HTTP) simply never open it.
    profile_dir: Path
    email: str | None = None
    # Whatever else a provider has learned about this account and wants cached -
    # Flow keeps its project URL here. Free-form so `core` needs no knowledge of
    # any particular provider.
    extra: dict[str, str] = field(default_factory=dict)

    @property
    def source(self) -> str:
        return f"firefox:{self.cookie_file.parent}"

    @property
    def project_url(self) -> str | None:
        """Flow's project, read from `extra`. Harmless elsewhere."""
        return self.extra.get("project_url")


def slugify(value: str) -> str:
    """A filesystem- and URL-safe id. Stable across restarts, so it can be an API key."""
    normalised = unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode()
    slug = re.sub(r"[^a-z0-9]+", "-", normalised.lower()).strip("-")
    return slug or "profile"


def _account_id(profile_dir: Path) -> str:
    """A stable id, derived from the profile's directory name.

    The directory, not Firefox's `Name=`: names are not unique - two profiles here
    are both called `default-release` - and an id that collides would make two
    accounts share one Playwright profile and one lock. Directory names are unique
    within a root by construction. The id is also part of the API surface
    (`?account=`), so it must not change between runs.
    """
    return slugify(DIR_PREFIX.sub("", profile_dir.name))


def cookies_for(
    cookie_file: Path, domains: Sequence[str]
) -> list[dict[str, str | bool]]:
    """Every live cookie for `domains` in one profile, shaped for Playwright.

    Each cookie keeps the domain Firefox recorded for it. Rewriting them onto one
    host makes an app render its signed-out page despite a perfectly valid
    session, because these products spread a login across several hosts and check
    all of them (AGENTS.md lesson 1).
    """
    import browser_cookie3 as bc3

    collected: list[dict[str, str | bool]] = []
    seen: set[tuple[str, str]] = set()
    # The profile's database *with its write-ahead log* first. browser_cookie3
    # copies `cookies.sqlite` alone, and Firefox keeps its recent writes in
    # `cookies.sqlite-wal` - so it served the Google login as it was before
    # Firefox last rotated it, and presenting that superseded value is what
    # gets a Google session signed out. browser_cookie3 still runs afterwards,
    # but once the database has been read it contributes only session cookies
    # (from sessionstore): its stale copy would otherwise resurrect cookies
    # Firefox has since deleted, such as a signed-out login.
    database = _read_database(cookie_file, domains)
    for cookie in database or []:
        key = (str(cookie["name"]), str(cookie["domain"]))
        if key not in seen:
            seen.add(key)
            collected.append(cookie)
    for domain in domains:
        try:
            jar = bc3.firefox(cookie_file=str(cookie_file), domain_name=domain)
        except (bc3.BrowserCookieError, PermissionError, OSError) as exc:
            logger.debug(f"Skipping {domain} cookies in {cookie_file.parent}: {exc}")
            continue
        except Exception as exc:  # noqa: BLE001
            # browser_cookie3 raises whatever the sqlite layer gave it when the
            # file is not a cookie database - including AttributeError from its
            # own error path. One unreadable profile must not end discovery for
            # the others.
            logger.debug(f"Unreadable cookie file in {cookie_file.parent}: {exc}")
            continue
        for cookie in jar:
            if cookie.is_expired() or not cookie.value:
                continue
            if database is not None and cookie.expires is not None:
                continue
            key = (cookie.name, cookie.domain)
            if key in seen:
                continue
            seen.add(key)
            collected.append(
                {
                    "name": cookie.name,
                    "value": cookie.value,
                    "domain": cookie.domain,
                    "path": cookie.path or "/",
                    "secure": True,
                    "sameSite": "Lax",
                }
            )
    return collected


def _read_database(
    cookie_file: Path, domains: Sequence[str]
) -> list[dict[str, str | bool]] | None:
    """Every live cookie for `domains`, read from a copy of the database and its WAL.

    Copied because a running Firefox may hold the file locked; both files
    together because the WAL is where the newest values are.
    """
    if not cookie_file.is_file():
        return None
    found: list[dict[str, str | bool]] = []
    try:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "cookies.sqlite"
            shutil.copyfile(cookie_file, target)
            wal = cookie_file.with_name(cookie_file.name + "-wal")
            if wal.is_file():
                shutil.copyfile(wal, target.with_name("cookies.sqlite-wal"))
            with closing(sqlite3.connect(target)) as db:
                for domain in domains:
                    rows = db.execute(
                        "SELECT host, path, expiry, name, value FROM moz_cookies "
                        "WHERE host LIKE ? ORDER BY originAttributes != ''",
                        (f"%{domain}%",),
                    ).fetchall()
                    now = time.time()
                    for host, path, expiry, name, value in rows:
                        # Recent Firefox stores expiry in milliseconds.
                        seconds = expiry / 1000 if expiry and expiry > 1e11 else expiry
                        if not value or (seconds and seconds < now):
                            continue
                        found.append(
                            {
                                "name": name,
                                "value": value,
                                "domain": host,
                                "path": path or "/",
                                "secure": True,
                                "sameSite": "Lax",
                            }
                        )
    except (OSError, sqlite3.Error) as exc:
        logger.debug(f"Could not read {cookie_file.parent.name} directly: {exc}")
        return None
    return found


def has_session(
    cookies: list[dict[str, str | bool]], required: Sequence[str]
) -> bool:
    """Whether the jar carries any of the cookies that prove a login.

    *Any*, not all: a provider often sets several and which ones a given profile
    holds varies with how it was signed in, so requiring all of them would reject
    working accounts.
    """
    names = {cookie["name"] for cookie in cookies}
    return any(marker in names for marker in required)


def read_cache(profile_dir: Path) -> dict[str, str]:
    """What a previous run learned about this account, or nothing.

    The email and the resolved project both cost a browser round-trip, so they are
    remembered. A corrupt or unreadable cache is not an error: it is re-learned.
    """
    try:
        data = json.loads((profile_dir / CACHE_NAME).read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def write_cache(profile_dir: Path, **fields: str | None) -> None:
    """Merge `fields` into the account's cache, atomically."""
    known = read_cache(profile_dir)
    known.update({key: value for key, value in fields.items() if value is not None})
    profile_dir.mkdir(parents=True, exist_ok=True)
    target = profile_dir / CACHE_NAME
    temporary = target.with_suffix(".json.tmp")
    try:
        temporary.write_text(json.dumps(known, indent=2))
        temporary.replace(target)
    except OSError as exc:
        logger.debug(f"Could not cache account details in {profile_dir}: {exc}")


def parse_accounts_setting(raw: str) -> list[tuple[str, Path, str | None]]:
    """Parse a `*_ACCOUNTS` setting: `name:/path/to/profile[:url]`, comma-separated.

    Splitting is deliberately not a plain `split(":")` - a URL contains one, and
    a profile path may too.
    """
    parsed: list[tuple[str, Path, str | None]] = []
    for entry in raw.split(","):
        entry = entry.strip()
        if not entry:
            continue
        name, _, remainder = entry.partition(":")
        if not remainder:
            logger.warning(f"Ignoring accounts entry without a profile path: {entry!r}")
            continue
        path_text, url = remainder, None
        for marker in (":http://", ":https://"):
            head, sep, tail = remainder.partition(marker)
            if sep:
                path_text, url = head, marker[1:] + tail
                break
        parsed.append((slugify(name), Path(path_text.strip()).expanduser(), url))
    return parsed


def discover_accounts(
    *,
    profile_root: Path,
    cookie_domains: Sequence[str] = GOOGLE_DOMAINS,
    required_cookies: Sequence[str] = GOOGLE_SSO_COOKIES,
    accounts_setting: str | None = None,
    default_url: str | None = None,
    identity: str | None = "google",
) -> list[Account]:
    """Every Firefox profile holding a session for this provider.

    `cookie_domains` and `required_cookies` are the only provider-specific
    inputs: which hosts to read, and which cookie proves a login. `identity`
    names which account the email is looked up for (`core.identity`) -
    `google` by default, `chatgpt` for that wrapper, None to skip.

    `accounts_setting` (a `*_ACCOUNTS` env var) pins the list explicitly when
    auto-detection picks the wrong profiles; it is exclusive, like
    `FIREFOX_PROFILE_DIR`, so a pinned setup can never be silently widened.
    """
    names = profile_names()
    if accounts_setting and accounts_setting.strip():
        candidates = [
            (name, directory / "cookies.sqlite", url)
            for name, directory, url in parse_accounts_setting(accounts_setting)
        ]
    else:
        candidates = [
            (_account_id(cookie_file.parent), cookie_file, None)
            for cookie_file in discover_firefox_profiles(include_unlisted=True)
        ]

    accounts: list[Account] = []
    seen: set[str] = set()
    for account_id, cookie_file, pinned_url in candidates:
        if not cookie_file.is_file():
            logger.warning(f"Account {account_id!r} has no cookies.sqlite at {cookie_file.parent}.")
            continue
        cookies = cookies_for(cookie_file, cookie_domains)
        if not has_session(cookies, required_cookies):
            logger.debug(f"Firefox profile {cookie_file.parent} holds no session here.")
            continue
        # Two profiles can slug to the same id (Firefox allows duplicate names);
        # a collision would make them share one Playwright profile and one lock.
        unique = account_id
        suffix = 2
        while unique in seen:
            unique, suffix = f"{account_id}-{suffix}", suffix + 1
        seen.add(unique)

        profile_dir = profile_root / unique
        cached = read_cache(profile_dir)
        # The email lives with the *source* profile, beside the cookies it was
        # read from, so every wrapper reading that profile sees the same one
        # and it survives a runtime profile being rebuilt.
        # Read here, looked up elsewhere: discovery runs at every pool build
        # and must not make network calls. `learn_identity` fills a missing
        # email on demand (the admin roster, an import).
        known = read_identity(cookie_file.parent)
        email = cached.get("email") or (known.get(f"{identity}Email") if identity else None)
        label = names.get(cookie_file.parent) or known.get("label") or cookie_file.parent.name
        accounts.append(
            Account(
                id=unique,
                label=str(label),
                cookie_file=cookie_file,
                profile_dir=profile_dir,
                email=email,
                extra=(
                    {"project_url": resolved}
                    if (resolved := pinned_url or cached.get("project_url") or default_url)
                    else {}
                ),
            )
        )

    if not accounts:
        logger.warning(
            "No Firefox profile holds a signed-in session for this provider. "
            "Sign in to it in Firefox, or pin one with the wrapper's *_ACCOUNTS "
            "setting."
        )
    else:
        logger.info(
            f"Discovered {len(accounts)} account(s): "
            f"{', '.join(account.id for account in accounts)}."
        )
    return accounts


def remember(
    account: Account, *, email: str | None = None, project_url: str | None = None
) -> Account:
    """Persist what a live session revealed, and return the updated account."""
    write_cache(account.profile_dir, email=email, project_url=project_url)
    extra = dict(account.extra)
    if project_url:
        extra["project_url"] = project_url
    return replace(account, email=email or account.email, extra=extra)


def learn_identity(account: Account, *, provider: str = "google") -> Account:
    """Fill `email` with one lookup on the account's own cookies, cached beside them.

    Not called from discovery (no network at pool build); the admin roster
    calls it for accounts still without an email, once per profile.
    """
    if account.email:
        return account
    domains = ("chatgpt.com",) if provider == "chatgpt" else ("google.com",)
    cookies = cookies_for(account.cookie_file, domains)
    email = resolve_email(account.cookie_file.parent, provider=provider, cookies=cookies)
    return replace(account, email=email) if email else account
