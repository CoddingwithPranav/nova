"""Gemini's account pool.

The cheapest multi-account of any wrapper here: a Gemini session is just a
`GeminiClient(1PSID, 1PSIDTS)` speaking HTTP, so an account costs one cookie pair
and no browser at all - no Playwright profile, and no lease, because there is no
profile for a second process to collide on.

What the rotation is *for*: image, video, music and deep research are the
quota-bound routes. Plain text generation is not, so it goes through
`pool.run()`: the primary serves it, another account only when the primary is
busy or fails.
"""

from core.accounts import GOOGLE_DOMAINS, GOOGLE_SSO_COOKIES, discover_accounts
from core.pool import AccountPool, NoAccountAvailableError

from .service import GeminiService
from .session import GeminiSessionManager

__all__ = ["AccountPool", "NoAccountAvailableError", "build_pool"]


def build_pool(settings) -> AccountPool:
    """One `GeminiService` per Firefox profile holding a Google session.

    `SECURE_1PSID` in `.env` pins the pool to that one account - exclusive, the
    same rule `FIREFOX_PROFILE_DIR` follows - because a caller who named a
    session did not ask for their other accounts to be used as well.
    """
    if settings.secure_1psid:
        accounts = []
    else:
        def discover():
            return discover_accounts(
                # Gemini opens no browser, so this directory only holds the small
                # per-account cache (the signed-in email).
                profile_root=settings.gemini_cookie_path / "accounts",
                cookie_domains=GOOGLE_DOMAINS,
                required_cookies=GOOGLE_SSO_COOKIES,
                accounts_setting=getattr(settings, "gemini_accounts", None),
            )

        accounts = discover()

    def make(account) -> GeminiService:
        return GeminiService(
            GeminiSessionManager(settings, account=account),
            settings.output_dir,
            settings.max_concurrent_requests,
            settings.media_download_timeout,
            settings.video_generation_timeout,
        )

    limits = {
        # What each account cannot make (its image or music tool did not run),
        # kept across restarts so the lab can mark it for a person.
        "capability_file": settings.output_dir / "state" / "gemini-capabilities.json",
        "cooldown_seconds": settings.gemini_cooldown_seconds,
        "max_concurrent": settings.max_concurrent_requests,
        "queue_wait": settings.gemini_max_queue_wait,
    }
    if not accounts:
        # No profile carries a session, or `.env` pinned one: a pool of exactly
        # one un-attached manager, which behaves as the wrapper always has.
        return AccountPool.of([make(None)], **limits)

    pool = AccountPool(accounts, client_factory=make, **limits)
    # Accounts signed in later join without a restart (`adopt_new`).
    pool.discover = discover
    return pool
