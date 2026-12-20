"""Recover the Qwen session from a local Firefox profile.

Qwen needs both halves of a browser session: the cookies, and the bearer token
its web app keeps in localStorage. The cookies alone leave the app signed out, so
the token is read straight out of the profile's localStorage database and
injected before the first navigation.
"""

from dataclasses import dataclass
from pathlib import Path

import browser_cookie3 as bc3

from core.firefox import discover_firefox_profiles, read_local_storage
from core.firefox.profiles import logger

COOKIE_DOMAIN = "qwen.ai"
TOKEN_KEY = "token"
STORAGE_ORIGIN = "chat.qwen.ai"


@dataclass(frozen=True)
class QwenSession:
    """A Qwen session recovered from a Firefox profile."""

    cookies: list[dict[str, str | bool]]
    token: str
    profile_path: Path

    @property
    def source(self) -> str:
        return f"firefox:{self.profile_path.parent}"


def load_qwen_session() -> QwenSession | None:
    """Return the first Firefox profile holding a signed-in Qwen session.

    Unlisted profiles too, after the listed ones: current Firefox moves profiles
    into its "Profile Groups" store and out of `profiles.ini`, and a live Qwen
    login sat in exactly such a profile while this reported "not signed in"
    (the same finding as AGENTS.md's note on `include_unlisted`).
    """
    candidates = discover_firefox_profiles(include_unlisted=True)
    if not candidates:
        logger.warning(
            "No Firefox profile found. Set FIREFOX_PROFILE_DIR to the profile "
            "directory holding cookies.sqlite."
        )
        return None

    for cookie_file in candidates:
        profile_dir = cookie_file.parent
        token = read_local_storage(profile_dir, STORAGE_ORIGIN, TOKEN_KEY)
        if not token:
            logger.debug(f"Firefox profile {profile_dir} has no Qwen token.")
            continue
        try:
            jar = bc3.firefox(cookie_file=str(cookie_file), domain_name=COOKIE_DOMAIN)
        except (bc3.BrowserCookieError, PermissionError, OSError) as exc:
            logger.debug(f"Skipping Firefox profile {profile_dir}: {exc}")
            continue

        logger.info(f"Loaded Qwen session from Firefox profile {profile_dir}.")
        return QwenSession(
            cookies=[
                {
                    "name": cookie.name,
                    "value": cookie.value,
                    # Qwen's cookies span .qwen.ai and chat.qwen.ai, and it checks
                    # both, so each keeps the domain Firefox recorded.
                    "domain": cookie.domain,
                    "path": cookie.path or "/",
                    "secure": True,
                    "sameSite": "Lax",
                }
                for cookie in jar
                if not cookie.is_expired() and cookie.value
            ],
            token=token,
            profile_path=cookie_file,
        )

    logger.warning(
        f"No signed-in Qwen session in any Firefox profile ({len(candidates)} checked). "
        "Sign in at https://chat.qwen.ai in Firefox."
    )
    return None
