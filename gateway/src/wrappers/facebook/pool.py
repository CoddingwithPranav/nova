"""Business Suite's accounts: one per Firefox profile signed in to Facebook.

A Facebook login is the unit and a Page is a level below it - one person
manages several - so the pool is keyed by profile and every request names
its Page.
"""

from core.accounts import discover_accounts
from core.pool import AccountPool, NoAccountAvailableError

from .client import COOKIE_DOMAINS, FacebookSuiteClient

__all__ = ["AccountPool", "NoAccountAvailableError", "build_pool"]


def build_pool(settings) -> AccountPool:
    def discover():
        return discover_accounts(
            profile_root=settings.facebook_profile_dir / "accounts",
            cookie_domains=COOKIE_DOMAINS,
            # `xs` is the session itself; `c_user` alone outlives a sign-out. Both
            # are checked again at launch (LOGIN_COOKIES).
            required_cookies=("xs",),
            accounts_setting=settings.facebook_accounts,
            identity=None,
        )

    accounts = discover()

    def make(account) -> FacebookSuiteClient:
        return FacebookSuiteClient(
            account=account,
            profile_dir=None if account else settings.facebook_profile_dir / "default",
            output_dir=settings.output_dir,
            headless=settings.facebook_headless,
            locale=settings.facebook_locale,
            timeout=settings.facebook_timeout,
            upload_timeout=settings.facebook_upload_timeout,
        )

    limits = {"cooldown_seconds": 0, "max_concurrent": 1, "queue_wait": 3600, "pacing": (0, 0)}
    if not accounts:
        return AccountPool.of([make(None)], **limits)
    pool = AccountPool(accounts, client_factory=make, **limits)
    # Accounts signed in later join without a restart (`adopt_new`).
    pool.discover = discover
    return pool
