"""Flow's account pool: the shared core, wired to Flow's own settings."""

from core.accounts import discover_accounts
from core.pool import AccountPool, AccountState, NoAccountAvailableError, looks_rejected

from .client import BrowserUnavailableError, FlowClient

__all__ = [
    "AccountPool",
    "AccountState",
    "BrowserUnavailableError",
    "NoAccountAvailableError",
    "build_pool",
    "looks_rejected",
]


def build_pool(settings) -> AccountPool:
    """Discover Flow's accounts and wrap them in the shared pool.

    Flow reads two domains because its session lives on `labs.google` while the
    app now serves from `flow.google.com`, and only the Google SSO cookies
    authenticate the app itself (AGENTS.md lesson 98e).
    """
    def discover():
        return discover_accounts(
            profile_root=settings.flow_profile_dir,
            cookie_domains=("labs.google", "google.com"),
            accounts_setting=settings.flow_accounts,
        )

    accounts = discover()
    pool = AccountPool(
        accounts,
        client_factory=lambda account: FlowClient(
            account=account,
            output_dir=settings.output_dir,
            headless=settings.flow_headless,
            locale=settings.flow_locale,
            timeout=settings.flow_request_timeout,
            video_timeout=settings.flow_video_timeout,
            min_credits=settings.flow_min_credits,
            display=settings.flow_headed_display,
            unusual_activity_retries=settings.flow_unusual_activity_retries,
            lite_mode=settings.flow_lite,
            submit_concurrency=settings.flow_submit_concurrency,
            lite_grace=settings.flow_lite_grace,
            lite_poll=settings.flow_lite_poll,
        ),
        cooldown_seconds=settings.flow_cooldown_seconds,
        flag_seconds=settings.flow_flag_seconds,
        flag_file=settings.flow_flag_file or settings.output_dir / "state" / "flow-flags.json",
    )
    # Accounts signed in later join without a restart (`adopt_new`).
    pool.discover = discover
    return pool
