from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from gemini_webapi.constants import AccountStatus

from wrappers.gemini import session as session_module
from wrappers.gemini.config import Settings
from wrappers.gemini.session import (
    GeminiSessionManager,
    GeminiSignedOutError,
    SessionUnavailableError,
)


def settings(**overrides) -> Settings:
    return Settings(_env_file=None, **overrides)


def fake_client(status: AccountStatus = AccountStatus.AVAILABLE) -> SimpleNamespace:
    return SimpleNamespace(
        account_status=status,
        init=AsyncMock(),
        close=AsyncMock(),
    )


def patch_client(monkeypatch: pytest.MonkeyPatch, *clients) -> list:
    made = list(clients)
    created: list = []

    def factory(secure_1psid, secure_1psidts):
        client = made.pop(0)
        client.secure_1psid = secure_1psid
        created.append(client)
        return client

    monkeypatch.setattr(session_module, "GeminiClient", factory)
    return created


def patch_cookies(monkeypatch: pytest.MonkeyPatch, *psids: str | None) -> None:
    values = list(psids)

    def load():
        psid = values.pop(0) if len(values) > 1 else values[0]
        if psid is None:
            return None
        return session_module.FirefoxSession(
            secure_1psid=psid, secure_1psidts="ts", profile_path=Path("/p/cookies.sqlite")
        )

    monkeypatch.setattr(session_module, "load_gemini_cookies", load)


@pytest.mark.asyncio
async def test_reload_reports_degraded_instead_of_raising(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    client = fake_client()
    client.init = AsyncMock(side_effect=RuntimeError("network down"))
    patch_client(monkeypatch, client)
    manager = GeminiSessionManager(settings())

    assert await manager._reload() is False
    assert manager.available is False
    assert "network down" in manager.health()["error"]
    assert manager.health()["status"] == "degraded"


@pytest.mark.asyncio
async def test_unavailable_account_is_not_served(monkeypatch: pytest.MonkeyPatch) -> None:
    patch_cookies(monkeypatch, "psid")
    patch_client(monkeypatch, fake_client(AccountStatus.UNAUTHENTICATED))
    manager = GeminiSessionManager(settings())

    await manager._reload()

    assert manager.available is False
    with pytest.raises(SessionUnavailableError, match="UNAUTHENTICATED"):
        manager.require_client()


@pytest.mark.asyncio
async def test_tos_pending_account_needs_a_person_not_a_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """TOS_PENDING must raise the same signed-out error as UNAUTHENTICATED.

    `AccountPool` only skips its retry budget and applies the short rest
    cooldown for `SignedOutError` failures (see `core/pool.py`); a plain
    `SessionUnavailableError` would burn a caller's attempts on every account
    stuck this way instead of being skipped for free.
    """
    patch_cookies(monkeypatch, "psid")
    patch_client(monkeypatch, fake_client(AccountStatus.TOS_PENDING))
    manager = GeminiSessionManager(settings())

    await manager._reload()

    assert manager.available is False
    assert manager.signed_out is True
    with pytest.raises(GeminiSignedOutError, match="TOS_PENDING"):
        manager.require_client()


@pytest.mark.asyncio
async def test_missing_browser_session_gives_setup_guidance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, None)
    manager = GeminiSessionManager(settings())

    assert await manager._reload() is False
    with pytest.raises(SessionUnavailableError, match="gemini.google.com in Firefox"):
        manager.require_client()
    assert manager.health()["cookie_source"] is None


@pytest.mark.asyncio
async def test_env_cookies_win_over_the_browser(monkeypatch: pytest.MonkeyPatch) -> None:
    patch_cookies(monkeypatch, "from-firefox")
    created = patch_client(monkeypatch, fake_client())
    manager = GeminiSessionManager(settings(SECURE_1PSID="from-env"))

    assert await manager._reload() is True
    assert created[0].secure_1psid == "from-env"
    assert manager.health()["cookie_source"] == "env"
    assert manager.health()["status"] == "ok"


@pytest.mark.asyncio
async def test_refresh_is_a_noop_while_the_cookie_is_unchanged(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    patch_client(monkeypatch, fake_client())
    manager = GeminiSessionManager(settings())
    await manager._reload()

    assert manager._needs_reload() is False


@pytest.mark.asyncio
async def test_refresh_reconnects_when_firefox_cookie_changes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "old", "new", "new")
    first, second = fake_client(), fake_client()
    created = patch_client(monkeypatch, first, second)
    manager = GeminiSessionManager(settings())
    await manager._reload()

    assert manager._needs_reload() is True
    assert await manager._reload() is True

    first.close.assert_awaited()
    assert manager.client is second
    assert [client.secure_1psid for client in created] == ["old", "new"]


@pytest.mark.asyncio
async def test_transient_cookie_read_failure_keeps_the_live_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    client = fake_client()
    patch_client(monkeypatch, client)
    manager = GeminiSessionManager(settings())
    await manager._reload()

    # Firefox's profile momentarily unreadable (locked db, browser mid-write).
    monkeypatch.setattr(session_module, "load_gemini_cookies", lambda: None)

    assert await manager._reload() is False
    assert manager.client is client
    assert manager.available is True
    assert manager.health()["status"] == "ok"
    client.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_failed_reinit_keeps_serving_the_previous_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "old", "new", "new")
    first = fake_client()
    second = fake_client()
    second.init = AsyncMock(side_effect=RuntimeError("google is down"))
    patch_client(monkeypatch, first, second)
    manager = GeminiSessionManager(settings())
    await manager._reload()

    assert await manager._reload() is False
    assert manager.client is first
    assert manager.health()["status"] == "ok"


@pytest.mark.asyncio
async def test_degraded_sessions_retry_quickly_and_back_off(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    client = fake_client(AccountStatus.UNAUTHENTICATED)
    patch_client(monkeypatch, client)
    manager = GeminiSessionManager(
        settings(GEMINI_SESSION_REFRESH_INTERVAL=900, GEMINI_SESSION_RETRY_INTERVAL=60)
    )
    await manager._reload()

    # Refused by Google: start at the retry interval and double, to two hours
    # — the profile changing wakes it at once (`_adopt`), so nothing is lost.
    assert [manager._next_interval() for _ in range(9)] == [60, 120, 240, 480, 960, 1920, 3840, 7200, 7200]


@pytest.mark.asyncio
async def test_a_refused_session_is_tried_at_once_when_the_profile_changes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    patch_client(monkeypatch, fake_client(AccountStatus.UNAUTHENTICATED))
    manager = GeminiSessionManager(
        settings(GEMINI_SESSION_REFRESH_INTERVAL=900, GEMINI_SESSION_RETRY_INTERVAL=60)
    )
    await manager._reload()
    for _ in range(6):
        manager._next_interval()
    manager._adopt([])
    assert manager._wake.is_set()
    assert manager._next_interval() == 60


@pytest.mark.asyncio
async def test_healthy_sessions_poll_at_the_normal_interval(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    patch_client(monkeypatch, fake_client())
    manager = GeminiSessionManager(
        settings(GEMINI_SESSION_REFRESH_INTERVAL=900, GEMINI_SESSION_RETRY_INTERVAL=60)
    )
    await manager._reload()

    assert manager._next_interval() == 900


@pytest.mark.asyncio
async def test_backoff_resets_once_the_session_recovers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    broken, healthy = fake_client(AccountStatus.UNAUTHENTICATED), fake_client()
    patch_client(monkeypatch, broken, healthy)
    manager = GeminiSessionManager(
        settings(GEMINI_SESSION_REFRESH_INTERVAL=900, GEMINI_SESSION_RETRY_INTERVAL=60)
    )
    await manager._reload()
    manager._next_interval()
    manager._next_interval()

    await manager._reload()
    manager._client.account_status = AccountStatus.UNAUTHENTICATED

    # A recovery must put the fast retry back, not leave the doubled interval.
    assert manager._next_interval() == 60


@pytest.mark.asyncio
async def test_renew_now_reports_whether_the_session_came_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    broken, healthy = fake_client(AccountStatus.UNAUTHENTICATED), fake_client()
    patch_client(monkeypatch, broken, healthy)
    manager = GeminiSessionManager(settings())

    assert await manager.renew_now() is False
    assert await manager.renew_now() is True
    assert manager.available is True


def patch_warm_up(monkeypatch: pytest.MonkeyPatch, *, launched: bool = True) -> list[str]:
    """Record warm-up attempts instead of touching a browser."""
    opened: list[str] = []

    async def fake(url: str, **_kwargs) -> session_module.WarmupResult:
        opened.append(url)
        return session_module.WarmupResult(launched, False, "test")

    monkeypatch.setattr(session_module, "warm_up", fake)
    return opened


@pytest.mark.asyncio
async def test_a_stale_profile_is_recovered_by_opening_the_browser(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A closed Firefox leaves an expired session on disk, and re-reading that file
    # can never recover - the browser has to load Gemini again. This is the whole
    # reason /health used to sit at 503 until the user opened Firefox by hand.
    patch_cookies(monkeypatch, "psid")
    broken, healthy = fake_client(AccountStatus.UNAUTHENTICATED), fake_client()
    patch_client(monkeypatch, broken, healthy)
    opened = patch_warm_up(monkeypatch)
    manager = GeminiSessionManager(settings())

    assert await manager.refresh() is True
    assert opened == [session_module.GEMINI_URL]
    assert manager.health()["browser_warmup"]["detail"] == "test"


@pytest.mark.asyncio
async def test_the_browser_is_opened_once_per_attempt_not_per_reload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    patch_client(
        monkeypatch,
        fake_client(AccountStatus.UNAUTHENTICATED),
        fake_client(AccountStatus.UNAUTHENTICATED),
    )
    opened = patch_warm_up(monkeypatch)
    manager = GeminiSessionManager(settings())

    assert await manager.refresh() is False
    assert len(opened) == 1


@pytest.mark.asyncio
async def test_configured_cookies_never_open_a_browser(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # With SECURE_1PSID in .env the browser is irrelevant to this session, so
    # opening one would be a pointless window on someone's desktop.
    patch_client(monkeypatch, fake_client(AccountStatus.UNAUTHENTICATED))
    opened = patch_warm_up(monkeypatch)
    manager = GeminiSessionManager(settings(SECURE_1PSID="psid", SECURE_1PSIDTS="ts"))

    assert await manager.refresh() is False
    assert opened == []


@pytest.mark.asyncio
async def test_a_warm_up_that_could_not_run_is_not_retried_blindly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Nothing was opened (headless host, cooldown, no binary), so a second reload
    # would only repeat the failure against the same unchanged profile.
    patch_cookies(monkeypatch, "psid")
    patch_client(monkeypatch, fake_client(AccountStatus.UNAUTHENTICATED))
    opened = patch_warm_up(monkeypatch, launched=False)
    manager = GeminiSessionManager(settings())

    assert await manager.refresh() is False
    assert len(opened) == 1


@pytest.mark.asyncio
async def test_a_healthy_session_does_not_open_a_browser(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_cookies(monkeypatch, "psid")
    patch_client(monkeypatch, fake_client())
    opened = patch_warm_up(monkeypatch)
    manager = GeminiSessionManager(settings())

    assert await manager.refresh() is True
    assert opened == []


@pytest.mark.asyncio
async def test_an_init_that_never_returns_leaves_the_session_degraded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """gemini_webapi can deadlock inside `init()` and never return.

    `init()` holds the client's own lock while it sends its first RPCs; when one
    fails the client closes itself, and the `@running` retry calls `init()` again,
    which waits on the lock its caller still holds. On nova (2026-12-07) that
    froze the wrapper's startup for two days, and every Gemini route - music
    included - queued behind it until the lab gave up at 950 s.
    """
    import asyncio

    patch_cookies(monkeypatch, "psid")
    client = fake_client()
    client._running = False

    async def hang(**_) -> None:
        await asyncio.Event().wait()

    client.init = AsyncMock(side_effect=hang)
    patch_client(monkeypatch, client)
    monkeypatch.setattr(session_module, "INIT_TIMEOUT_SECONDS", 0.05)
    manager = GeminiSessionManager(settings())

    assert await asyncio.wait_for(manager._reload(), timeout=2) is False
    assert manager.available is False
    assert "did not finish" in manager.health()["error"]
    client.close.assert_awaited()
    assert not manager._lock.locked()
