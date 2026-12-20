"""TikTok Ads' account pool: the shared core, wired to its own settings.

Mirrors `wrappers.flow.pool` / `wrappers.chatgpt.pool` — one Firefox profile is
one TikTok Ads account, discovered automatically under `TIKTOK_ADS_PROFILE_DIR`
rather than pinned to a single hardcoded profile. There is no public "who am
I" endpoint checked yet for this provider, so `identity=None`.
"""

from core.accounts import discover_accounts
from core.pool import AccountPool, NoAccountAvailableError

from .client import BrowserUnavailableError, TikTokAdsClient

__all__ = ["AccountPool", "BrowserUnavailableError", "NoAccountAvailableError", "build_pool"]

TIKTOK_ADS_COOKIE_DOMAINS = ("tiktok.com",)
TIKTOK_ADS_LOGIN_COOKIES = ("sessionid_ads", "sid_guard_ads", "sid_tt_ads")


def build_pool(settings) -> AccountPool:
    """Discover TikTok Ads' accounts and wrap them in the shared pool."""
    def discover():
        return discover_accounts(
            profile_root=settings.tiktok_ads_profile_dir,
            cookie_domains=TIKTOK_ADS_COOKIE_DOMAINS,
            required_cookies=TIKTOK_ADS_LOGIN_COOKIES,
            accounts_setting=settings.tiktok_ads_accounts,
            identity=None,
        )

    accounts = discover()
    pool = AccountPool(
        accounts,
        client_factory=lambda account: TikTokAdsClient(
            account=account,
            output_dir=settings.output_dir,
            headless=settings.tiktok_ads_headless,
            locale=settings.tiktok_ads_locale,
            timeout=settings.tiktok_ads_request_timeout,
            video_timeout=settings.tiktok_ads_video_timeout,
            max_concurrent=settings.tiktok_ads_max_concurrent,
            deep_probe_interval=settings.tiktok_ads_deep_probe_interval,
        ),
        pacing=(0, 0),
        max_concurrent=settings.tiktok_ads_max_concurrent,
        queue_wait=settings.tiktok_ads_max_queue_wait,
    )
    # Accounts signed in later join without a restart (`adopt_new`).
    pool.discover = discover
    return pool
