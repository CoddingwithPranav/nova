"""YouTube Studio's accounts: one per Firefox profile signed in to Google.

A Google account is the unit here and a channel is a level below it: one
login manages a personal channel and any number of brand channels, and the
client switches between them. So the pool is keyed exactly as Flow's and
Gemini's are - by profile - and every request names its channel.
"""

from core.accounts import GOOGLE_SSO_COOKIES, discover_accounts
from core.pool import AccountPool, NoAccountAvailableError

from .client import YouTubeStudioClient

__all__ = ["AccountPool", "NoAccountAvailableError", "build_pool"]


def build_pool(settings) -> AccountPool:
    def discover():
        return discover_accounts(
            profile_root=settings.youtube_profile_dir / "accounts",
            cookie_domains=("google.com", "youtube.com"),
            required_cookies=GOOGLE_SSO_COOKIES,
            accounts_setting=settings.youtube_accounts,
            identity="google",
        )

    accounts = discover()

    def make(account) -> YouTubeStudioClient:
        return YouTubeStudioClient(
            account=account,
            profile_dir=None if account else settings.youtube_profile_dir / "default",
            output_dir=settings.output_dir,
            headless=settings.youtube_headless,
            locale=settings.youtube_locale,
            timeout=settings.youtube_timeout,
            upload_timeout=settings.youtube_upload_timeout,
        )

    # Writes queue in `core.upload_jobs`, never in the pool: a pooled wait of
    # an hour would hold a request open behind a running upload.
    limits = {"cooldown_seconds": 0, "max_concurrent": 1, "queue_wait": 3600}
    if not accounts:
        return AccountPool.of([make(None)], **limits)
    pool = AccountPool(accounts, client_factory=make, **limits)
    # Accounts signed in later join without a restart (`adopt_new`).
    pool.discover = discover
    return pool
