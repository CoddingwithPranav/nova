"""Recover the signed-in Google session from a local Firefox profile.

The profile discovery and cookie reading are shared with the other wrappers and
live in `core.firefox`; this module only names the Google-specific cookies.
"""

from dataclasses import dataclass
from pathlib import Path

from core.firefox import load_cookies

SECURE_1PSID = "__Secure-1PSID"
SECURE_1PSIDTS = "__Secure-1PSIDTS"
# Where Firefox is sent to refresh the session. Loading the app is what makes
# Google rotate `__Secure-1PSIDTS` and write it back to the profile.
GEMINI_URL = "https://gemini.google.com/app"


@dataclass(frozen=True)
class FirefoxSession:
    """A Google session recovered from a Firefox profile."""

    secure_1psid: str
    secure_1psidts: str | None
    profile_path: Path

    @property
    def source(self) -> str:
        return f"firefox:{self.profile_path.parent}"


def load_gemini_cookies() -> FirefoxSession | None:
    """Return the first Firefox profile holding a signed-in gemini.google.com session."""
    cookies = load_cookies("google.com", SECURE_1PSID)
    if cookies is None:
        return None
    return FirefoxSession(
        secure_1psid=cookies.values[SECURE_1PSID],
        secure_1psidts=cookies.get(SECURE_1PSIDTS),
        profile_path=cookies.profile_path,
    )


def session_refreshed(
    stale: tuple[str | None, str | None], cookie_file: Path | None = None
) -> bool:
    """Whether the profile now holds different cookies than the ones that failed.

    Comparing against the stale pair - rather than merely checking that a cookie
    exists - is what makes this mean "Firefox refreshed it". A presence check
    would pass instantly on the same dead value.

    `cookie_file` names the account's own profile. Without it this reads the
    *first* profile, which for any other account compared its stale cookies with
    a different account's and cut every warm-up short as "ready".
    """
    if cookie_file is not None:
        psid, psidts, _ = cookies_from_profile(cookie_file)
        return psid is not None and (psid, psidts) != stale
    session = load_gemini_cookies()
    if session is None:
        return False
    return (session.secure_1psid, session.secure_1psidts) != stale


def cookies_from_profile(cookie_file: Path) -> tuple[str | None, str | None, str | None]:
    """Read one named profile's Google session, and only that one.

    The multi-account path. `load_gemini_cookies` takes whichever profile comes
    first, which is right for a single account and wrong for a pool: serving a
    different Google account than the one asked for would spend the wrong quota.
    """
    from core.accounts import GOOGLE_DOMAINS
    from core.accounts import cookies_for as read_cookies

    values = {
        str(cookie["name"]): str(cookie["value"])
        for cookie in read_cookies(cookie_file, GOOGLE_DOMAINS)
    }
    secure_1psid = values.get(SECURE_1PSID)
    if not secure_1psid:
        return None, None, None
    return secure_1psid, values.get(SECURE_1PSIDTS), f"firefox:{cookie_file.parent}"
