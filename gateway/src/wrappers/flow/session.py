"""Recover a Google Flow session from a Firefox profile.

Flow is served from `flow.google.com` and authenticates on Google's ordinary SSO
cookie set. `labs.google` keeps its own NextAuth session as well, and both are
loaded - the old surface still exists for un-migrated accounts - but the SSO
cookies are what decide whether the app comes up signed in. Every cookie keeps
the domain Firefox recorded for it (AGENTS.md lesson 1).

The readiness verdict deliberately does **not** come from a cookie. Measured:
`__Secure-next-auth.session-token` is indistinguishable from sending no cookies
at all to `flow.google.com`, which is a different registrable domain and never
receives it (lesson 98e). Whether a session works is answered by the loaded page
- see `signed_in()`.
"""

from dataclasses import dataclass
from pathlib import Path

from core.nova_browser import Page

from core.accounts import GOOGLE_SSO_COOKIES, has_session
from core.accounts import cookies_for as read_cookies
from core.firefox import discover_firefox_profiles
from core.firefox.profiles import logger

# `labs.google` first: it still gates the app for accounts Google has not yet
# migrated onto flow.google.com.
COOKIE_DOMAINS = ("labs.google", "google.com")
SESSION_COOKIE = "__Secure-next-auth.session-token"
# Where Firefox is sent when the session has gone stale. Loading the tool is what
# makes Google renew the cookies and write them back to the profile.
FLOW_URL = "https://labs.google/fx/tools/flow"
FLOW_HOME = "https://flow.google.com/"

# How a loaded page reports whether it is signed in. A logged-out visit is bounced
# to the marketing page and renders a sign-in call to action with no account
# avatar; a live session stays on the app and renders the avatar. Calibrated
# against both arms of a live account.
SIGNED_OUT_PATH = "/about"
ACCOUNT_LINK = 'a[aria-label^="Google Account"], button[aria-label^="Google Account"]'
SIGN_IN_CTA = '[aria-label*="Sign in" i], a:has-text("Sign in")'


@dataclass(frozen=True)
class FlowSession:
    """A Flow session recovered from a Firefox profile."""

    cookies: list[dict[str, str | bool]]
    profile_path: Path

    @property
    def source(self) -> str:
        return f"firefox:{self.profile_path.parent}"


def cookies_for(cookie_file: Path) -> list[dict[str, str | bool]]:
    """Every live cookie for Flow's domains in one profile.

    Thin wrapper over `core.accounts.cookies_for`, which is shared with every
    other provider; only the domain list is Flow's.
    """
    return read_cookies(cookie_file, COOKIE_DOMAINS)


def session_for(cookie_file: Path) -> FlowSession | None:
    """The session held by one named profile.

    Always read fresh from the profile: it is the single source of truth for the
    login (see `core.google_session`), kept current by whoever is rotating it.
    """
    cookies = cookies_for(cookie_file)
    if not has_session(cookies, GOOGLE_SSO_COOKIES):
        logger.debug(f"Firefox profile {cookie_file.parent} has no Google session.")
        return None
    return FlowSession(cookies=cookies, profile_path=cookie_file)


def load_flow_session() -> FlowSession | None:
    """Return the first Firefox profile holding a signed-in Google session."""
    candidates = discover_firefox_profiles(include_unlisted=True)
    if not candidates:
        logger.warning(
            "No Firefox profile found. Set FIREFOX_PROFILE_DIR to the profile "
            "directory holding cookies.sqlite."
        )
        return None

    for cookie_file in candidates:
        session = session_for(cookie_file)
        if session is not None:
            logger.info(f"Loaded Flow session from Firefox profile {cookie_file.parent}.")
            return session

    logger.warning(
        f"No signed-in Google session in any Firefox profile ({len(candidates)} checked). "
        "Sign in at https://flow.google.com in Firefox."
    )
    return None


def session_token(session: FlowSession | None) -> str | None:
    """The NextAuth token a session is carrying, if any.

    Still read, but only to tell one *load* of the profile from another when
    deciding whether opening Firefox refreshed anything. It is not evidence that
    the session works - see the module docstring.
    """
    if session is None:
        return None
    for cookie in session.cookies:
        if cookie["name"] == SESSION_COOKIE:
            value = cookie["value"]
            return value if isinstance(value, str) else None
    return None


def session_refreshed(stale_token: str | None, cookie_file: Path | None = None) -> bool:
    """Whether Firefox now holds a token different from the failing one.

    Requiring a *different* token - not merely a present one - is what makes this
    mean "the browser refreshed it"; a presence check passes instantly on the same
    expired value.
    """
    session = session_for(cookie_file) if cookie_file is not None else load_flow_session()
    token = session_token(session)
    return token is not None and token != stale_token


async def signed_in(page: Page) -> bool:
    """Whether the loaded Flow page belongs to a signed-in account.

    This is the readiness oracle. A cookie's presence is not: the one that looks
    like the session marker is not even sent to the host that serves the app.
    """
    if SIGNED_OUT_PATH in page.url:
        return False
    if await page.locator(ACCOUNT_LINK).count():
        return True
    return not await page.locator(SIGN_IN_CTA).count()


async def account_email(page: Page) -> str | None:
    """The signed-in address, read off the Google account bar.

    Its `aria-label` is prose Google writes for screen readers - "Google Account:
    Pranav \n(someone@gmail.com), Google membership" - which makes it a far more
    stable source than any hashed class name in the app itself.
    """
    import re

    link = page.locator(ACCOUNT_LINK).first
    if not await link.count():
        return None
    label = await link.get_attribute("aria-label") or ""
    found = re.search(r"[\w.+-]+@[\w-]+\.[\w.]+", label)
    return found.group(0) if found else None
