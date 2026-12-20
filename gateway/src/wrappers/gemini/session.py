"""Owns the `GeminiClient` lifecycle and keeps its browser session current.

`gemini_webapi`'s own `auto_refresh` is deliberately **off**. It rotated
`__Secure-1PSIDTS` into a private cache and never told Firefox, so the user's
browser - holding the superseded value - was signed out every time (the
library's README calls this "expected behavior"). The login is rotated by
`core.google_session.keeper` instead, which writes the new value back into the
Firefox profile and hands it to this client in place. This manager also
re-reads the cookies from Firefox on an interval, so signing back in in the
browser is enough to bring the wrapper back.
"""

import asyncio
import random
import time
from contextlib import suppress
from datetime import UTC, datetime

from gemini_webapi import GeminiClient, logger
from gemini_webapi.constants import AccountStatus

from core.accounts import Account
from core.errors import SignedOutError as CoreSignedOutError
from core.firefox import WarmupResult, warm_up
from core.google_session import keeper, read, remember
from core.stamped import StampsErrors

from .browser_session import (
    GEMINI_URL,
    FirefoxSession,
    cookies_from_profile,
    load_gemini_cookies,
    session_refreshed,
)
from .config import Settings

# `GeminiClient.init` is one page fetch and a handful of small RPCs: seconds when
# it works. It is bounded because it can also never return: it holds the
# client's own lock while those RPCs run, a failed one closes the client, and
# the library's `@running` retry then calls `init()` again - which waits on the
# lock its caller holds. That froze the wrapper's startup on nova for two days
# (2026-12-07), and every Gemini route, music included, queued behind it.
INIT_TIMEOUT_SECONDS = 120.0

SETUP_GUIDANCE = (
    "Sign in at https://gemini.google.com in Firefox (the wrapper reads that "
    "profile's cookies), or set SECURE_1PSID and SECURE_1PSIDTS in .env."
)


class SessionUnavailableError(RuntimeError):
    """Raised when a request arrives while no authenticated Gemini session exists."""


class GeminiSignedOutError(CoreSignedOutError, SessionUnavailableError):
    """The Google session is gone, not merely unavailable: a person must sign in.

    `CoreSignedOutError` first, so the 401 handler wins the MRO lookup.
    """


# What "signed out" looks like from gemini_webapi's side: no cookie at all, the
# status RPC saying the cookies are not authenticated any more, or one of the
# other states that also need a person before this account can serve anything
# (a pending Terms of Service, an account Google rejected or untrusted). None
# of these clear themselves by retrying, so they all get the same treatment as
# a sign-in: pool.py skips them for free instead of burning a retry attempt,
# and rests them instead of hammering them on every request.
# ACCESS_TEMPORARILY_UNAVAILABLE is deliberately left out - its own
# description calls it "possibly regional or temporary", so it keeps the
# ordinary retry/cooldown path instead of being parked for a person.
SIGNED_OUT_STATUSES = (
    AccountStatus.UNAUTHENTICATED,
    AccountStatus.TOS_PENDING,
    AccountStatus.ACCOUNT_REJECTED,
    AccountStatus.ACCOUNT_UNTRUSTED,
)
NO_SESSION = "No signed-in Google session was found in Firefox."


# The longest a refused session waits before it is tried again on its own.
REFUSED_CEILING = 2 * 3600.0


class GeminiSessionManager(StampsErrors):
    def __init__(self, settings: Settings, account: "Account | None" = None):
        self.settings = settings
        # Which Firefox profile this manager speaks for. `None` keeps the old
        # single-account behaviour: take whichever profile comes first.
        self.account = account
        self._client: GeminiClient | None = None
        self._lock = asyncio.Lock()
        self._refresh_task: asyncio.Task[None] | None = None
        self.cookie_source: str | None = None
        self.account_status: AccountStatus | None = None
        self.last_error: str | None = None
        self.last_refreshed_at: str | None = None
        self._secure_1psid: str | None = None
        self.last_warmup: WarmupResult | None = None
        self._retry_interval = max(10.0, settings.gemini_session_retry_interval)
        self._wake = asyncio.Event()

    # -- state -------------------------------------------------------------

    @property
    def client(self) -> GeminiClient | None:
        return self._client

    @property
    def available(self) -> bool:
        return (
            self._client is not None
            and self._client.account_status == AccountStatus.AVAILABLE
        )

    @property
    def signed_out(self) -> bool:
        if self.available:
            return False
        status = self._client.account_status if self._client else self.account_status
        return status in SIGNED_OUT_STATUSES or self.last_error == NO_SESSION

    def require_client(self) -> GeminiClient:
        if not self.available:
            error = GeminiSignedOutError if self.signed_out else SessionUnavailableError
            raise error(f"{self.status_detail} {SETUP_GUIDANCE}")
        assert self._client is not None
        return self._client

    @property
    def status_detail(self) -> str:
        if self.last_error:
            return f"Gemini session unavailable: {self.last_error}"
        if self._client is None:
            return "Gemini session unavailable: no signed-in Google session was found."
        status = self._client.account_status
        return f"Gemini session unavailable: {status.name} - {status.description}"

    def session_available(self) -> bool:
        """Whether this account's profile still holds a Google session.

        A cookie read, not a connection: accounts start lazily, so reporting
        `ready: false` merely because one has not been used yet would describe a
        perfectly good account as broken.
        """
        if self.settings.secure_1psid:
            return True
        if self.account is None:
            return load_gemini_cookies() is not None
        return cookies_from_profile(self.account.cookie_file)[0] is not None

    def state(self) -> dict[str, object]:
        """This account's status without doing any work, for the pool's report."""
        started = self._client is not None
        return {
            "account": self.account.id if self.account else "default",
            "email": self.account.email if self.account else None,
            "label": self.account.label if self.account else "firefox",
            "started": started,
            "ready": self.available if started else self.session_available(),
            "signed_out": self.signed_out if started else not self.session_available(),
            "authentication": self.cookie_source or "none",
            "profile": str(self.account.cookie_file.parent) if self.account else None,
            "detail": self.last_error,
        }

    def health(self) -> dict[str, object]:
        status = self._client.account_status if self._client else self.account_status
        return {
            "status": "ok" if self.available else "degraded",
            "gemini_account_status": status.name if status else "UNAVAILABLE",
            "signed_out": self.signed_out,
            "description": status.description if status else self.status_detail,
            "cookie_source": self.cookie_source,
            "last_refreshed_at": self.last_refreshed_at,
            "browser_warmup": self.last_warmup.as_dict() if self.last_warmup else None,
            "error": None if self.available else f"{self.status_detail} {SETUP_GUIDANCE}",
        }

    async def refresh(self, *, wait: float | None = None, force: bool = False) -> bool:
        """Force one re-read of the browser session, opening Firefox if needed.

        Concurrent callers coalesce on `_reload`'s lock, so a burst of failing
        requests triggers a single renewal rather than a stampede. `wait` bounds
        how long to wait for the refreshed cookies (a /health handler passes a
        short one); `force` bypasses the warm-up cooldown.
        """
        renewed = await self._reload_with_warmup(wait=wait, force=force)
        if not renewed:
            # Restart the backoff from this moment instead of the last quiet tick.
            self._wake.set()
        return renewed

    async def renew_now(self) -> bool:
        """Renew on an auth failure, from the single-shot retry in `service.py`."""
        return await self.refresh()

    # -- lifecycle ---------------------------------------------------------

    async def start(self) -> None:
        """Bring up a client. Never raises: a failure leaves the wrapper degraded.

        Idempotent. The account pool calls `start()` on every lease, and each
        call used to begin another refresh loop beside the last one.
        """
        if self._refresh_task is not None and not self._refresh_task.done():
            return
        await self._reload_with_warmup()
        if self.account is not None and not self.settings.secure_1psid:
            keeper.watch(self.account.cookie_file, self._adopt)
        self._refresh_task = asyncio.create_task(
            self._refresh_loop(), name="gemini-session-refresh"
        )

    async def close(self) -> None:
        if self._refresh_task:
            self._refresh_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._refresh_task
            self._refresh_task = None
        await self._close_client()

    def _adopt(self, cookies: list[dict]) -> None:
        """Take the keeper's freshly rotated login into the live client.

        In place, not by rebuilding the client: a rebuild would cut off any
        generation that is streaming at that moment.
        """
        if self._client is None:
            # Degraded, and the profile just changed (a rotation, or a newer
            # session a browser was handed): try it now rather than at the
            # end of a long backoff.
            self._retry_interval = max(10.0, self.settings.gemini_session_retry_interval)
            self._wake.set()
            return
        self._client.cookies = {
            str(c["name"]): str(c["value"])
            for c in cookies
            if str(c.get("domain") or "").lower() == ".google.com"
            and "PSID" in str(c["name"])
        }

    async def _close_client(self) -> None:
        if self._client is not None:
            with suppress(Exception):
                await self._client.close()
            self._client = None

    # -- (re)connection ----------------------------------------------------

    def _resolve_cookies(self) -> tuple[str | None, str | None, str | None]:
        """Return `(1PSID, 1PSIDTS, source)`; `.env` wins over the browser.

        With an account attached, its own profile is read - and only its own.
        Falling back to another profile would silently serve a different Google
        account than the one the caller asked for.
        """
        if self.settings.secure_1psid:
            return self.settings.secure_1psid, self.settings.secure_1psidts, "env"
        if self.account is not None:
            return cookies_from_profile(self.account.cookie_file)
        session: FirefoxSession | None = load_gemini_cookies()
        if session is None:
            return None, None, None
        return session.secure_1psid, session.secure_1psidts, session.source

    async def _reload(self) -> bool:
        """Rebuild and initialise the client. Returns True when it came up healthy."""
        async with self._lock:
            secure_1psid, secure_1psidts, source = self._resolve_cookies()
            if not secure_1psid:
                message = NO_SESSION
                if self._client is not None:
                    # The profile may just be momentarily unreadable; keep serving
                    # with the session we already have and retry next interval.
                    logger.warning(f"{message} Keeping the existing session.")
                    return False
                self.last_error = message
                self.cookie_source = None
                self.account_status = None
                return False

            if self.account is not None and source != "env":
                # gemini_webapi tries its cache *before* the cookies it is given,
                # so a cache left behind Firefox would bring back a superseded
                # value. Make it match the profile first.
                remember(read(self.account.cookie_file))
            client = GeminiClient(secure_1psid, secure_1psidts)
            try:
                await asyncio.wait_for(
                    client.init(
                        timeout=self.settings.gemini_request_timeout,
                        watchdog_timeout=self.settings.gemini_watchdog_timeout,
                        auto_close=False,
                        auto_refresh=False,
                    ),
                    timeout=INIT_TIMEOUT_SECONDS,
                )
            except TimeoutError:
                # Cancelling `init` releases the client's lock; the client is
                # discarded either way.
                closed = getattr(client, "_running", None) is False
                self.last_error = (
                    f"Gemini session initialisation did not finish within "
                    f"{INIT_TIMEOUT_SECONDS:.0f}s"
                    + (
                        " - Google refused one of its first requests and the "
                        "client closed itself (usually a signed-out or expired "
                        "login)."
                        if closed
                        else "."
                    )
                )
                self.account_status = None
                with suppress(Exception):
                    await client.close()
                logger.warning(self.last_error)
                return False
            # Any failure here (network, auth, protocol drift) must leave the
            # wrapper degraded rather than crash the gateway's startup.
            except Exception as exc:  # noqa: BLE001
                self.last_error = str(exc)
                self.account_status = None
                with suppress(Exception):
                    await client.close()
                logger.warning(f"Gemini session initialisation failed: {exc}")
                return False

            self.account_status = client.account_status
            if client.account_status != AccountStatus.AVAILABLE:
                self.last_error = (
                    f"{client.account_status.name} - {client.account_status.description}"
                )
                with suppress(Exception):
                    await client.close()
                logger.warning(f"Gemini account is not available: {self.last_error}")
                return False

            await self._close_client()
            self._client = client
            self._secure_1psid = secure_1psid
            self.cookie_source = source
            self.last_error = None
            self.last_refreshed_at = datetime.now(UTC).isoformat(timespec="seconds")
            # Google accepted the session: as good as a passing check.
            self.ok_at = time.time()
            self._retry_interval = max(10.0, self.settings.gemini_session_retry_interval)
            logger.success(f"Gemini session ready (cookies from {source}).")
            return True

    async def _reload_with_warmup(
        self, *, wait: float | None = None, force: bool = False
    ) -> bool:
        """Re-read the profile, opening Firefox on Gemini first if that fails.

        A closed Firefox leaves a stale `__Secure-1PSIDTS` on disk, and re-reading
        a stale file can never recover - the browser has to visit the page again.
        `warm_up` rate-limits itself, so the degraded backoff below cannot spawn a
        window every minute.
        """
        if await self._reload():
            return True
        if self.settings.secure_1psid:
            # Credentials come from .env; the browser is irrelevant to this session.
            return False
        stale = self._resolve_cookies()[:2]
        self.last_warmup = await warm_up(
            GEMINI_URL,
            profile=self.account.cookie_file.parent if self.account else None,
            ready=lambda: session_refreshed(
                stale, self.account.cookie_file if self.account else None
            ),
            wait=wait,
            force=force,
        )
        if not self.last_warmup.launched:
            return False
        return await self._reload()

    def _needs_reload(self) -> bool:
        if not self.available:
            return True
        secure_1psid, _, _ = self._resolve_cookies()
        return bool(secure_1psid) and secure_1psid != self._secure_1psid

    def _next_interval(self) -> float:
        """Poll slowly while healthy, quickly while degraded.

        A healthy session only needs the periodic cookie check. A degraded one is
        waiting for the user to sign back in in Firefox, so it retries from
        `GEMINI_SESSION_RETRY_INTERVAL` and doubles up to the normal interval -
        recovering within about a minute without hammering Google indefinitely.
        """
        normal = max(60.0, self.settings.gemini_session_refresh_interval)
        if self.available:
            return normal
        # A session Google refused stays refused until the profile changes, and
        # a change wakes this loop at once (`_adopt`), so there is no point in
        # asking — and opening a warm-up Firefox — every few minutes: sixteen
        # refused profiles made ~600 failed attempts a day (nova, 2026-10-18).
        ceiling = max(normal, REFUSED_CEILING) if self.signed_out else normal
        interval = min(self._retry_interval, ceiling)
        self._retry_interval = min(self._retry_interval * 2, ceiling)
        return interval

    async def _refresh_loop(self) -> None:
        while True:
            interval = self._next_interval()
            # Jitter keeps repeated restarts from hammering Google in lockstep.
            with suppress(TimeoutError):
                await asyncio.wait_for(
                    self._wake.wait(), timeout=interval + random.uniform(0, interval * 0.1)
                )
            self._wake.clear()
            try:
                if self._needs_reload():
                    logger.info("Refreshing the Gemini browser session from Firefox.")
                    await self._reload_with_warmup()
            except asyncio.CancelledError:
                raise
            # The refresh loop must survive anything so a later attempt can recover.
            except Exception as exc:  # noqa: BLE001
                logger.warning(f"Gemini session refresh failed: {exc}. Retrying later.")
