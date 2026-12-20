"""The shared account pool: whose turn it is, and who never takes one."""

from typing import Any

import pytest

from core.pool import AccountPool, NoAccountAvailableError


class FakeClient:
    def __init__(self, name: str) -> None:
        self.id = name
        self.account = None

    def state(self) -> dict[str, Any]:
        return {"account": self.id, "ready": True, "detail": None}

    async def close(self) -> None:
        return None


def pool_of(*names: str) -> AccountPool:
    return AccountPool.of([FakeClient(name) for name in names], pacing=(0, 0))


@pytest.mark.asyncio
async def test_generation_rotates_but_text_pins_to_one_account() -> None:
    # The whole point of the split: image, video, music and research are the
    # quota-bound routes and rotate; chat is not, and pinning it keeps a single
    # browser warm instead of one per account.
    pool = pool_of("a", "b", "c")

    rotated = [(await pool.acquire()).id for _ in range(6)]
    pinned = [pool.primary().id for _ in range(6)]

    assert rotated == ["a", "b", "c", "a", "b", "c"]
    assert pinned == ["a"] * 6


def test_the_primary_is_stable_across_calls() -> None:
    pool = pool_of("a", "b")

    assert pool.primary().id == pool.primary().id == "a"


def test_the_primary_steps_over_a_cooling_account() -> None:
    # Pinning must not pin to an account the provider has just rejected.
    pool = pool_of("a", "b")
    pool.note_failure("a", RuntimeError("PUBLIC_ERROR_UNUSUAL_ACTIVITY"))

    assert pool.primary().id == "b"


def test_a_primary_with_nothing_available_says_what_to_do() -> None:
    pool = pool_of("a")
    pool.note_failure("a", RuntimeError("403 unusual activity"))

    with pytest.raises(NoAccountAvailableError):
        pool.primary()


def test_an_empty_pool_explains_itself_rather_than_indexing_nothing() -> None:
    with pytest.raises(NoAccountAvailableError) as raised:
        AccountPool([]).primary()

    assert "Sign in" in str(raised.value)


@pytest.mark.asyncio
async def test_a_pool_of_one_behaves_as_the_old_singleton_did() -> None:
    # Every wrapper falls back to this when no profile is signed in, so it has to
    # be indistinguishable from having no pool at all.
    pool = pool_of("only")

    assert pool.primary().id == "only"
    assert [(await pool.acquire()).id for _ in range(3)] == ["only"] * 3


@pytest.mark.asyncio
async def test_a_client_with_no_credits_hook_reports_none_rather_than_failing() -> None:
    # Flow publishes a credit balance; nobody else does, and asking must not be
    # an error for the wrappers that cannot answer.
    pool = pool_of("a")

    report = await pool.report()

    assert report["accounts"][0]["credits"] is None
    assert report["credits_complete"] is False


# -- an account that will not start ------------------------------------------


class Startable(FakeClient):
    def __init__(self, name: str, *, fails: bool = False) -> None:
        super().__init__(name)
        self.fails = fails
        self.starts = 0

    async def start(self) -> None:
        self.starts += 1
        if self.fails:
            raise RuntimeError("UNAUTHENTICATED - cookies have expired")


@pytest.mark.asyncio
async def test_one_stale_account_does_not_fail_the_request() -> None:
    # Cookies go stale on their own, and a profile that has not loaded the site
    # lately can be signed out with nothing on disk saying so. With a pool that
    # must cost the caller nothing: the account is set aside and the next tried.
    clients = [Startable("stale", fails=True), Startable("good")]
    pool = AccountPool.of(clients, pacing=(0, 0))

    chosen = await pool.acquire_started()

    assert chosen.id == "good"
    assert pool.states["stale"].cooling


@pytest.mark.asyncio
async def test_a_named_account_is_never_substituted() -> None:
    # Asking for one account's quota specifically and silently getting another's
    # would be worse than an error.
    pool = AccountPool.of([Startable("stale", fails=True), Startable("good")], pacing=(0, 0))

    with pytest.raises(RuntimeError):
        await pool.acquire_started("stale")


@pytest.mark.asyncio
async def test_every_account_failing_says_so_once_rather_than_looping() -> None:
    clients = [Startable("a", fails=True), Startable("b", fails=True)]
    pool = AccountPool.of(clients, pacing=(0, 0))

    with pytest.raises(NoAccountAvailableError) as raised:
        await pool.acquire_started()

    assert "No account could start" in str(raised.value)
    # Each was tried exactly once; a pool that retried forever would hang.
    assert [client.starts for client in clients] == [1, 1]


def test_a_dead_session_rests_briefly_not_for_the_full_cooldown() -> None:
    # A stale session is the account's own state, not a score against the
    # profile, so it should come back quickly once the browser refreshes it.
    pool = AccountPool.of([FakeClient("a")], pacing=(0, 0), cooldown_seconds=2_700)

    pool.note_failure("a", RuntimeError("UNAUTHENTICATED - cookies have expired"))

    assert pool.states["a"].cooling
    remaining = pool.states["a"].cooldown_until - __import__("time").monotonic()
    assert remaining <= 300


def test_flow_session_expired_after_start_also_rests_briefly() -> None:
    # `SessionExpiredError` (Flow rendering signed-out on start, after its own
    # in-process renew already failed) must be recognised too - otherwise a
    # dead account was retried in full, browser launch and all, on every
    # single request instead of resting like any other dead session.
    pool = AccountPool.of([FakeClient("a")], pacing=(0, 0), cooldown_seconds=2_700)

    pool.note_failure(
        "a",
        RuntimeError(
            "Flow served its marketing page instead of the project for account "
            "'a', so that Google session is missing or expired. Sign in at "
            "https://flow.google.com in the Firefox profile ..., then retry."
        ),
    )

    assert pool.states["a"].cooling
    remaining = pool.states["a"].cooldown_until - __import__("time").monotonic()
    assert remaining <= 300
