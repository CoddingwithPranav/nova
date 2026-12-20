"""One Google login, refreshed by exactly one party at a time.

Why Firefox kept getting signed out: Google rotates `__Secure-1PSIDTS`, and once a
newer value is issued the older copy is refused - the holder of the older copy is
signed out. This gateway used to hold three copies of each Firefox login, each
rotating on its own and never telling the others:

* the user's own Firefox, while it is open;
* `gemini_webapi`'s `auto_refresh`, every ten minutes, into its private cache
  (its README: this "may require you to log in to your Google account again in
  the browser. This is expected behavior");
* Flow's headless Playwright browser, where Google's page loads
  `accounts.google.com/RotateCookiesPage` within seconds - measured - and the
  result lived only in memory and died with the context.

Chrome never suffered because nothing here reads Chrome's cookies.

The rule now: **the Firefox profile is the single source of truth, and only one
party rotates it.** While Firefox holds the profile, Firefox rotates and everyone
else only reads. While it is closed, `SessionKeeper` rotates and writes the new
values straight back into the profile's `cookies.sqlite`, so the browser opens
signed in. Wrappers never rotate on their own: Gemini's `auto_refresh` is off and
Flow's browser has Google's rotation endpoint blocked.
"""

import asyncio
import hashlib
import json
import os
import sqlite3
import time
from collections.abc import Callable
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path

from core.firefox.profiles import logger
from core.firefox.warmup import _lock_is_live

ROTATE_URL = "https://accounts.google.com/RotateCookies"
ROTATE_HEADERS = {
    "Content-Type": "application/json",
    "Origin": "https://accounts.google.com",
}
ROTATE_BODY = '[000,"-0000000000000000000"]'
PSID = "__Secure-1PSID"
PSIDTS = "__Secure-1PSIDTS"
GOOGLE_HOST = ".google.com"
# gemini_webapi's cookie cache. It loads that file *before* the cookies it is
# handed, so it has to mirror Firefox or it would resurrect a superseded value.
CACHE_ENV = "GEMINI_COOKIE_PATH"
DEFAULT_CACHE = Path("var/cookies/gemini")
# Google answers 429 to rotations closer together than about a minute.
MIN_ROTATE_INTERVAL = 60.0
KEEP_ALIVE_ENV = "GOOGLE_SESSION_KEEPALIVE"
# gemini_webapi's own default, which this replaces.
DEFAULT_KEEP_ALIVE = 600.0
# How often Firefox's copy is re-read, so a rotation Firefox made reaches the
# wrappers promptly. A file read, not a request to Google.
WATCH_INTERVAL = 30.0

Cookie = dict[str, str | bool]

_last_rotation: dict[Path, float] = {}
# Profiles Google refused to rotate: the PSIDTS that was refused and how many
# times in a row. Until the jar's value changes, the next try waits
# `refused_backoff(count)` rather than the keep-alive's ten minutes: sixteen
# refused profiles were asked again every ten minutes, 2,300 refusals a day
# from one datacentre address (nova, 2026-10-18).
_refused: dict[Path, tuple[str, int]] = {}
REFUSED_BACKOFF_MAX = 6 * 3600.0


def refused_backoff(count: int) -> float:
    """How long to leave a refused profile before asking Google again: 10 min, doubling, to 6 h."""
    return min(REFUSED_BACKOFF_MAX, DEFAULT_KEEP_ALIVE * 2 ** max(0, count - 1))


def fingerprint(value: str | None) -> str:
    """Eight hex characters naming a cookie value in a log, never the value."""
    if not value:
        return "none"
    return hashlib.sha256(value.encode()).hexdigest()[:8]


def _is_google(domain: object) -> bool:
    host = str(domain or "").lstrip(".").lower()
    return host == "google.com" or host.endswith(".google.com")


def _value(cookies: list[Cookie], name: str) -> str | None:
    for cookie in cookies:
        if cookie["name"] == name and _is_google(cookie.get("domain")):
            value = cookie["value"]
            return value if isinstance(value, str) else None
    return None


def psidts(cookies: list[Cookie]) -> str | None:
    """The rotating half of the session, which is what tells two jars apart."""
    return _value(cookies, PSIDTS)


def psid(cookies: list[Cookie]) -> str | None:
    """The long-lived half. A re-auth can reissue this without touching PSIDTS,
    so a caller that only compares `psidts` can miss a real login change."""
    return _value(cookies, PSID)


def read(cookie_file: Path) -> list[Cookie]:
    """This profile's Google cookies, as Firefox currently has them."""
    from core.accounts import GOOGLE_DOMAINS, cookies_for

    return cookies_for(cookie_file, GOOGLE_DOMAINS)


def firefox_running(cookie_file: Path) -> bool:
    """Whether a live Firefox holds this profile - and so is the one rotating it."""
    return _lock_is_live(cookie_file.parent)


# -- gemini_webapi's cache ---------------------------------------------------


def cache_path(cookies: list[Cookie]) -> Path | None:
    psid = _value(cookies, PSID)
    if not psid:
        return None
    root = Path(os.getenv(CACHE_ENV) or DEFAULT_CACHE)
    return root / f".cached_cookies_{psid}.json"


def remember(cookies: list[Cookie]) -> bool:
    """Mirror this jar into gemini_webapi's cache, in the format it reads."""
    path = cache_path(cookies)
    fresh = psidts(cookies)
    if path is None or not fresh:
        return False
    try:
        current = json.loads(path.read_text()) if path.is_file() else []
    except (OSError, ValueError):
        current = []
    if any(c.get("name") == PSIDTS and c.get("value") == fresh for c in current):
        return False
    entries = [
        {
            "name": cookie["name"],
            "value": cookie["value"],
            "domain": cookie.get("domain"),
            "path": cookie.get("path") or "/",
            "expires": cookie.get("expires"),
        }
        for cookie in cookies
        if str(cookie.get("domain") or "").lower() == GOOGLE_HOST
        and "PSID" in str(cookie["name"])
    ]
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(entries))
        path.chmod(0o600)
    except OSError as exc:
        logger.debug(f"Could not update the Google cookie cache: {exc}")
        return False
    return True


# -- writing back into Firefox -----------------------------------------------


def write_back(cookie_file: Path, psid: str, changed: dict[str, str]) -> int:
    """Store rotated values in the Firefox profile, so the browser stays signed in.

    `changed` is only what Google just issued - never a whole jar, which could
    carry values older than the profile's and overwrite them. Only while Firefox
    is closed (a running one holds its own copy in memory and would write it back
    over ours), and only on the same sign-in: the profile's `__Secure-1PSID`
    must still be `psid`. Returns how many cookies were updated.
    """
    if firefox_running(cookie_file):
        return 0
    updates = [(value, name) for name, value in changed.items() if name != PSID]
    if not psid or not updates:
        return 0
    try:
        with closing(sqlite3.connect(cookie_file, timeout=5)) as db, db:
            row = db.execute(
                "SELECT value FROM moz_cookies WHERE name = ? AND host = ? "
                "AND originAttributes = ''",
                (PSID, GOOGLE_HOST),
            ).fetchone()
            if row is None or row[0] != psid:
                # A different sign-in now: never graft one session onto another.
                return 0
            changed = 0
            for value, name in updates:
                changed += db.execute(
                    "UPDATE moz_cookies SET value = ? WHERE name = ? AND host = ? "
                    "AND originAttributes = '' AND value != ?",
                    (value, name, GOOGLE_HOST, value),
                ).rowcount
            return changed
    except sqlite3.Error as exc:
        logger.warning(f"Could not write the refreshed Google session to Firefox: {exc}")
        return 0


# -- rotating ----------------------------------------------------------------


async def rotate(cookie_file: Path) -> list[Cookie] | None:
    """Rotate this profile's Google session and write it back everywhere.

    Returns the refreshed jar, or None when there is nothing this may do: a
    running Firefox is already the rotator (re-read the profile instead), a
    rotation happened under a minute ago, or Google refused - a 401 means the
    login itself is gone and only a real sign-in brings it back.
    """
    from curl_cffi.requests import AsyncSession

    if firefox_running(cookie_file):
        return None
    now = time.monotonic()
    if now - _last_rotation.get(cookie_file, -MIN_ROTATE_INTERVAL) < MIN_ROTATE_INTERVAL:
        return None
    cookies = await asyncio.to_thread(read, cookie_file)
    if not _value(cookies, PSID):
        return None
    current = psidts(cookies) or ""
    refused = _refused.get(cookie_file)
    if refused is not None:
        if refused[0] != current:
            # The jar moved on (a sign-in, Firefox, a browser's value adopted):
            # what was refused is gone, so ask afresh.
            _refused.pop(cookie_file, None)
        elif now - _last_rotation.get(cookie_file, 0.0) < refused_backoff(refused[1]):
            return None
    _last_rotation[cookie_file] = now
    try:
        async with AsyncSession(impersonate="firefox", timeout=20) as client:
            for cookie in cookies:
                client.cookies.set(
                    str(cookie["name"]), str(cookie["value"]), domain=str(cookie["domain"])
                )
            response = await client.post(ROTATE_URL, headers=ROTATE_HEADERS, data=ROTATE_BODY)
            if response.status_code != 200:
                count = (_refused.get(cookie_file, ("", 0))[1] + 1) if response.status_code == 401 else 0
                if count:
                    _refused[cookie_file] = (current, count)
                logger.warning(
                    f"Google refused to refresh the session in {cookie_file.parent.name} "
                    f"({response.status_code}, PSIDTS {fingerprint(current)}, refusal {count or '-'}); "
                    + (
                        f"next try in {refused_backoff(count) / 60:.0f} min unless the profile changes."
                        if count
                        else "will try again."
                    )
                )
                return None
            _refused.pop(cookie_file, None)
            issued = {
                c.name: c.value
                for c in client.cookies.jar
                if c.value and str(c.domain or "").lower() == GOOGLE_HOST
            }
    except Exception as exc:  # noqa: BLE001
        logger.warning(f"Could not reach Google to refresh the session: {exc}")
        return None
    before = {
        str(c["name"]): c["value"]
        for c in cookies
        if str(c.get("domain") or "").lower() == GOOGLE_HOST
    }
    changed = {name: value for name, value in issued.items() if before.get(name) != value}
    if PSIDTS not in changed:
        return None
    rotated = [
        {**c, "value": changed.get(str(c["name"]), c["value"])}
        if str(c.get("domain") or "").lower() == GOOGLE_HOST
        else c
        for c in cookies
    ]
    known = set(before)
    rotated += [
        {"name": n, "value": v, "domain": GOOGLE_HOST, "path": "/", "secure": True, "sameSite": "Lax"}
        for n, v in changed.items()
        if n not in known
    ]
    written = await asyncio.to_thread(
        write_back, cookie_file, str(_value(cookies, PSID)), changed
    )
    await asyncio.to_thread(remember, rotated)
    logger.info(
        f"Refreshed the Google session in {cookie_file.parent.name} "
        f"({written} cookie(s) written back to Firefox)."
    )
    return rotated


def adopt(cookie_file: Path, cookies: list[Cookie], *, holder: str) -> bool:
    """Keep a newer Google session a browser was handed, in the profile.

    Flow's Playwright browser blocks `RotateCookies`, yet Google still hands
    it a fresh `__Secure-1PSIDTS` while it renders — and that value lived only
    in the browser's memory. Google then refused the profile's older copy:
    the keep-alive's rotation answered 401 on sixteen of eighteen profiles,
    and Gemini, which reads the profile, called them UNAUTHENTICATED while
    Flow rendered on every one (nova, 2026-10-18). Written back, the profile
    is the single truth again and everyone reading it follows.

    Only the same sign-in (`write_back` checks `__Secure-1PSID`) and only
    while no Firefox holds the profile. Returns whether anything was written.
    """
    fresh = psidts(cookies)
    stored = read(cookie_file)
    held = psidts(stored)
    if not fresh or fresh == held:
        return False
    before = {str(c["name"]): c["value"] for c in stored if str(c.get("domain") or "").lower() == GOOGLE_HOST}
    changed = {
        str(c["name"]): str(c["value"])
        for c in cookies
        if str(c.get("domain") or "").lower() == GOOGLE_HOST
        and c.get("value")
        and before.get(str(c["name"])) not in (None, c["value"])
    }
    written = write_back(cookie_file, str(psid(stored) or ""), changed) if psid(cookies) == psid(stored) else 0
    logger.info(
        f"{holder} was handed a newer Google session for {cookie_file.parent.name} "
        f"(PSIDTS {fingerprint(held)} → {fingerprint(fresh)}); "
        + (f"{written} cookie(s) written back to the profile." if written else "not written back (Firefox holds the profile, or a different sign-in).")
    )
    if not written:
        return False
    _refused.pop(cookie_file, None)
    _last_rotation[cookie_file] = time.monotonic()
    remember([{**c, "value": changed.get(str(c["name"]), c["value"])} for c in stored])
    return True


# -- asking Google -------------------------------------------------------------

LIST_ACCOUNTS_URL = "https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard"


async def login_state(cookie_file: Path) -> str | None:
    """What Google itself says of this profile's login: `signed_in`, `signed_out`, or None.

    The jar alone cannot tell: a signed-out profile keeps every cookie, Google
    just stops honouring them. On nova (2026-10-18) sixteen of eighteen
    profiles held a full jar and read "ready" while Google listed their
    account as signed out (`state 0`) — only the two it listed as valid
    rendered on Flow or opened Gemini. One read-only request, no browser, no
    rotation: the same call a browser makes to draw its account switcher.
    None when Google could not be asked or answered in a shape not known.
    """
    from curl_cffi.requests import AsyncSession

    cookies = await asyncio.to_thread(read, cookie_file)
    if not _value(cookies, PSID):
        return "signed_out"
    try:
        async with AsyncSession(impersonate="firefox", timeout=20) as client:
            for cookie in cookies:
                client.cookies.set(str(cookie["name"]), str(cookie["value"]), domain=str(cookie["domain"]))
            response = await client.post(LIST_ACCOUNTS_URL, headers={"Origin": "https://www.google.com"}, data="")
        listed = json.loads(response.text)[1] if response.status_code == 200 else None
    except Exception as exc:  # noqa: BLE001 - unknown, never a verdict
        logger.debug(f"Could not ask Google about {cookie_file.parent.name}: {exc}")
        return None
    return login_state_of(listed)


def login_state_of(listed: object) -> str | None:
    """`ListAccounts`' account rows as a verdict: any row flagged valid (index 5 == 1) is signed in."""
    if not isinstance(listed, list):
        return None
    rows = [row for row in listed if isinstance(row, list) and len(row) > 5]
    if not rows:
        return "signed_out"
    return "signed_in" if any(row[5] == 1 for row in rows) else "signed_out"


# -- the one rotator ---------------------------------------------------------


def keep_alive_interval() -> float:
    raw = os.getenv(KEEP_ALIVE_ENV)
    try:
        return max(0.0, float(raw)) if raw is not None else DEFAULT_KEEP_ALIVE
    except ValueError:
        return DEFAULT_KEEP_ALIVE


@dataclass
class _Watched:
    listeners: list[Callable[[list[Cookie]], None]] = field(default_factory=list)
    seen: str | None = None


class SessionKeeper:
    """Keeps every watched profile's login alive, and tells its users when it moves.

    One per process, shared by every Google wrapper, so a profile used by both
    Gemini and Flow is still rotated by one party only.
    """

    def __init__(self) -> None:
        self._watched: dict[Path, _Watched] = {}
        self._task: asyncio.Task[None] | None = None

    def watch(
        self,
        cookie_file: Path,
        on_change: Callable[[list[Cookie]], None] | None = None,
    ) -> None:
        """Keep `cookie_file`'s login alive; call `on_change` with each new jar."""
        watched = self._watched.setdefault(cookie_file, _Watched())
        if on_change is not None:
            watched.listeners.append(on_change)
        if self._task is None and keep_alive_interval() > 0:
            self._task = asyncio.get_running_loop().create_task(
                self._run(), name="google-session-keeper"
            )

    async def stop(self) -> None:
        task, self._task = self._task, None
        self._watched.clear()
        if task is not None:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    async def check(self, cookie_file: Path, *, interval: float) -> None:
        """One pass over one profile: notice Firefox's rotations, or rotate."""
        watched = self._watched.get(cookie_file)
        if watched is None:
            return
        cookies = await asyncio.to_thread(read, cookie_file)
        current = psidts(cookies)
        if current is None:
            return
        if watched.seen is None:
            watched.seen = current
            # Not a rotation, just the starting point: rotating the moment the
            # gateway starts would gain nothing over the value just read.
            _last_rotation.setdefault(cookie_file, time.monotonic())
        if current != watched.seen:
            await asyncio.to_thread(remember, cookies)
            self._notify(watched, cookies, current)
        if firefox_running(cookie_file):
            return
        since = time.monotonic() - _last_rotation.get(cookie_file, 0.0)
        if since >= interval and (rotated := await rotate(cookie_file)) is not None:
            self._notify(watched, rotated, psidts(rotated))

    @staticmethod
    def _notify(watched: _Watched, cookies: list[Cookie], current: str | None) -> None:
        watched.seen = current
        for listener in watched.listeners:
            try:
                listener(cookies)
            except Exception as exc:  # noqa: BLE001
                logger.debug(f"A Google session listener failed: {exc}")

    async def _run(self) -> None:
        while True:
            interval = keep_alive_interval()
            for cookie_file in list(self._watched):
                try:
                    await self.check(cookie_file, interval=interval)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    logger.debug(f"Keep-alive skipped {cookie_file.parent.name}: {exc}")
            await asyncio.sleep(WATCH_INTERVAL)


keeper = SessionKeeper()


__all__ = [
    "SessionKeeper",
    "cache_path",
    "firefox_running",
    "keeper",
    "psidts",
    "read",
    "remember",
    "rotate",
    "write_back",
]
