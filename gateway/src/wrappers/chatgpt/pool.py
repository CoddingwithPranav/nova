"""ChatGPT's account pool.

Heavier than Gemini's: ChatGPT is Playwright-driven, so an account costs a
persistent browser profile and a lease on it. Clients start lazily, so N accounts
is not N browsers at boot - only the accounts actually used ever open one.

What rotates and what does not: image generation is the quota-bound route, so it
rotates. Chat and search go through `pool.run()`, which prefers the primary - one
warm browser for text - and only spills onto another account when the primary's
tabs are all busy, or falls back to one when the primary fails.
"""

from core.accounts import discover_accounts
from core.pool import AccountPool, NoAccountAvailableError

from .client import COOKIE_DOMAIN, LOGIN_COOKIE, ChatGptClient

__all__ = ["AccountPool", "NoAccountAvailableError", "build_pool"]


def build_pool(settings) -> AccountPool:
    """One client per Firefox profile signed in to ChatGPT."""
    # A *root* holding one profile per account, never the profile itself: a
    # Firefox profile nested inside another Firefox profile is not a thing that
    # works, and it made every other request time out.
    profile_root = settings.chatgpt_profile_dir / "accounts"
    def discover():
        return discover_accounts(
            profile_root=profile_root,
            cookie_domains=(COOKIE_DOMAIN,),
            required_cookies=(LOGIN_COOKIE,),
            accounts_setting=getattr(settings, "chatgpt_accounts", None),
            identity="chatgpt",
        )

    accounts = discover()

    def make(account) -> ChatGptClient:
        return ChatGptClient(
            account=account,
            profile_dir=None if account else settings.chatgpt_profile_dir / "default",
            output_dir=settings.output_dir,
            headless=settings.chatgpt_headless,
            locale=settings.chatgpt_locale,
            timeout=settings.chatgpt_request_timeout,
            image_timeout=settings.chatgpt_image_timeout,
            max_concurrent=settings.chatgpt_max_concurrent,
            deep_probe_interval=settings.chatgpt_deep_probe_interval,
        )

    limits = {
        "cooldown_seconds": settings.chatgpt_cooldown_seconds,
        "max_concurrent": settings.chatgpt_max_concurrent,
        "queue_wait": settings.chatgpt_max_queue_wait,
    }

    if not accounts:
        # No profile is signed in: a pool of one un-attached client, which
        # behaves exactly as the single-account wrapper always has and reports
        # the same "sign in at chatgpt.com" guidance when used.
        return AccountPool.of([make(None)], **limits)

    pool = AccountPool(accounts, client_factory=make, **limits)
    # Accounts signed in later join without a restart (`adopt_new`).
    pool.discover = discover
    return pool
