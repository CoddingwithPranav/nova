"""`AccountPool.lease` and `run`: how many at once, which account, and one retry.

These are the race conditions the OpenAI-compatible endpoint leans on, so each is
pinned with fakes that block on events rather than with sleeps - a test that
passes because a sleep happened to be long enough proves nothing about ordering.
"""

import asyncio
from typing import Any

import pytest
from fastapi import HTTPException

from core.errors import PoolBusyError, SignedOutError
from core.pool import AccountPool, NoAccountAvailableError
from core.prompts import PromptTooLongError


class FakeClient:
    def __init__(self, name: str, *, start_error: Exception | None = None) -> None:
        self.id = name
        self.account = None
        self.starts = 0
        self.start_error = start_error
        self.running = 0
        self.peak = 0

    async def start(self) -> None:
        self.starts += 1
        if self.start_error is not None:
            raise self.start_error

    def state(self) -> dict[str, Any]:
        return {"account": self.id, "ready": True, "detail": None}

    async def close(self) -> None:
        return None


def pool_of(*clients: FakeClient, **kwargs: Any) -> AccountPool:
    kwargs.setdefault("pacing", (0, 0))
    return AccountPool.of(list(clients), **kwargs)


async def test_requests_overlap_up_to_the_per_account_limit() -> None:
    a = FakeClient("a")
    pool = pool_of(a, max_concurrent=3, queue_wait=5)
    release = asyncio.Event()
    entered = 0

    async def op(client: FakeClient) -> str:
        nonlocal entered
        client.running += 1
        client.peak = max(client.peak, client.running)
        entered += 1
        await release.wait()
        client.running -= 1
        return client.id

    tasks = [asyncio.create_task(pool.run(op)) for _ in range(5)]
    for _ in range(50):
        await asyncio.sleep(0)
    # Three at once, the other two queued - never more than the limit.
    assert entered == 3
    release.set()
    assert await asyncio.gather(*tasks) == ["a"] * 5
    assert a.peak == 3


async def test_a_full_primary_spills_onto_the_next_account() -> None:
    a, b = FakeClient("a"), FakeClient("b")
    pool = pool_of(a, b, max_concurrent=1, queue_wait=5)
    release = asyncio.Event()

    async def op(client: FakeClient) -> str:
        await release.wait()
        return client.id

    first = asyncio.create_task(pool.run(op))
    second = asyncio.create_task(pool.run(op))
    for _ in range(20):
        await asyncio.sleep(0)
    release.set()
    assert sorted(await asyncio.gather(first, second)) == ["a", "b"]


async def test_the_second_browser_is_only_started_under_load() -> None:
    a, b = FakeClient("a"), FakeClient("b")
    pool = pool_of(a, b, max_concurrent=2)

    async def op(client: FakeClient) -> str:
        return client.id

    for _ in range(4):
        await pool.run(op)

    assert b.starts == 0


async def test_a_full_pool_queues_then_reports_busy() -> None:
    pool = pool_of(FakeClient("a"), max_concurrent=1, queue_wait=0.05)
    hold = asyncio.Event()

    async def op(client: FakeClient) -> None:
        await hold.wait()

    holder = asyncio.create_task(pool.run(op))
    await asyncio.sleep(0)
    with pytest.raises(PoolBusyError) as caught:
        await pool.run(op)
    assert caught.value.retry_after > 0
    hold.set()
    await holder


async def test_a_queued_request_runs_as_soon_as_a_slot_frees() -> None:
    pool = pool_of(FakeClient("a"), max_concurrent=1, queue_wait=5)
    hold = asyncio.Event()
    order: list[str] = []

    async def slow(client: FakeClient) -> None:
        await hold.wait()
        order.append("slow")

    async def quick(client: FakeClient) -> None:
        order.append("quick")

    holder = asyncio.create_task(pool.run(slow))
    await asyncio.sleep(0)
    waiter = asyncio.create_task(pool.run(quick))
    await asyncio.sleep(0)
    hold.set()
    await asyncio.gather(holder, waiter)
    assert order == ["slow", "quick"]


async def test_a_cancelled_request_gives_its_slot_back() -> None:
    a = FakeClient("a")
    pool = pool_of(a, max_concurrent=1, queue_wait=5)

    async def forever(client: FakeClient) -> None:
        await asyncio.Event().wait()

    task = asyncio.create_task(pool.run(forever))
    await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    async def op(client: FakeClient) -> str:
        return "ok"

    assert await asyncio.wait_for(pool.run(op), 1) == "ok"
    assert pool.states["a"].active == 0


async def test_a_failure_falls_back_to_the_other_account_once() -> None:
    pool = pool_of(FakeClient("a"), FakeClient("b"), max_concurrent=1)
    calls: list[str] = []

    async def op(client: FakeClient) -> str:
        calls.append(client.id)
        if client.id == "a":
            raise RuntimeError("403 unusual activity")
        return client.id

    assert await pool.run(op) == "b"
    assert calls == ["a", "b"]
    # The rejected account is resting, not retried on the next request.
    assert pool.states["a"].cooling


async def test_two_failures_end_in_one_error_after_exactly_two_attempts() -> None:
    pool = pool_of(FakeClient("a"), FakeClient("b"), FakeClient("c"))
    calls: list[str] = []

    async def op(client: FakeClient) -> str:
        calls.append(client.id)
        raise RuntimeError(f"{client.id} broke")

    with pytest.raises(RuntimeError, match="b broke"):
        await pool.run(op)
    assert calls == ["a", "b"]


@pytest.mark.parametrize(
    "error",
    [
        HTTPException(status_code=422, detail="bad"),
        PromptTooLongError("too long"),
        KeyError("nobody"),
    ],
)
async def test_a_caller_error_is_never_retried(error: Exception) -> None:
    pool = pool_of(FakeClient("a"), FakeClient("b"))
    calls: list[str] = []

    async def op(client: FakeClient) -> str:
        calls.append(client.id)
        raise error

    with pytest.raises(type(error)):
        await pool.run(op)
    assert calls == ["a"]


async def test_a_named_account_is_never_swapped_for_another() -> None:
    pool = pool_of(FakeClient("a"), FakeClient("b"))
    calls: list[str] = []

    async def op(client: FakeClient) -> str:
        calls.append(client.id)
        raise RuntimeError("upstream 502")

    with pytest.raises(RuntimeError):
        await pool.run(op, account_id="b")
    assert calls == ["b"]


async def test_a_lone_account_is_retried_after_a_crash() -> None:
    # The browser died under the request; the client relaunches on next use.
    pool = pool_of(FakeClient("a"))
    calls = 0

    async def op(client: FakeClient) -> str:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("Target page, context or browser has been closed")
        return "recovered"

    assert await pool.run(op) == "recovered"


async def test_a_lone_account_is_not_retried_for_an_ordinary_failure() -> None:
    pool = pool_of(FakeClient("a"))
    calls = 0

    async def op(client: FakeClient) -> str:
        nonlocal calls
        calls += 1
        raise RuntimeError("the reply never finished")

    with pytest.raises(RuntimeError):
        await pool.run(op)
    assert calls == 1


async def test_signed_out_accounts_are_skipped_without_using_an_attempt() -> None:
    pool = pool_of(FakeClient("a"), FakeClient("b"), FakeClient("c"))
    calls: list[str] = []

    async def op(client: FakeClient) -> str:
        calls.append(client.id)
        if client.id in ("a", "b"):
            raise SignedOutError(f"{client.id} loaded signed out")
        return client.id

    assert await pool.run(op) == "c"
    assert calls == ["a", "b", "c"]


async def test_every_account_signed_out_is_reported_as_signed_out() -> None:
    pool = pool_of(FakeClient("a"), FakeClient("b"))

    async def op(client: FakeClient) -> str:
        raise SignedOutError(f"{client.id}: ChatGPT loaded signed out")

    with pytest.raises(SignedOutError) as caught:
        await pool.run(op)
    # Each account's own reason, so the caller knows which profile to fix.
    assert "a:" in str(caught.value) and "b:" in str(caught.value)

    # And the next request says so straight away instead of "busy".
    with pytest.raises(SignedOutError):
        await pool.run(op)


async def test_an_account_that_will_not_start_is_skipped() -> None:
    a = FakeClient("a", start_error=RuntimeError("ChatGPT loaded signed out"))
    pool = pool_of(a, FakeClient("b"))

    async def op(client: FakeClient) -> str:
        return client.id

    assert await pool.run(op) == "b"


async def test_success_clears_an_accounts_trouble() -> None:
    pool = pool_of(FakeClient("a"))
    pool.note_failure("a", SignedOutError("signed out"))

    async def op(client: FakeClient) -> str:
        return "ok"

    # Named, so it is used despite resting - as after signing back in.
    assert await pool.run(op, account_id="a") == "ok"
    state = pool.states["a"]
    assert not state.signed_out and not state.cooling and state.last_error is None


async def test_an_empty_pool_says_nothing_is_configured() -> None:
    pool = AccountPool([], pacing=(0, 0))

    async def op(client: FakeClient) -> str:
        return "never"

    with pytest.raises(NoAccountAvailableError):
        await pool.run(op)


async def test_an_account_that_just_failed_is_not_tried_first_again() -> None:
    # Found live: account A's composer stalled for its whole timeout, B answered
    # - and the next request went to A first again and waited just as long.
    pool = pool_of(FakeClient("a"), FakeClient("b"))
    calls: list[str] = []

    async def op(client: FakeClient) -> str:
        calls.append(client.id)
        if client.id == "a" and len(calls) == 1:
            raise RuntimeError("The composer did not accept the prompt")
        return client.id

    assert await pool.run(op) == "b"
    assert await pool.run(op) == "b"
    assert calls == ["a", "b", "b"]
    # Demoted, not benched: it is still there when it is the only choice.
    assert await pool.run(op, account_id="a") == "a"
    # And a success puts it back at the front.
    assert await pool.run(op) == "a"


async def test_a_demoted_lone_account_still_serves() -> None:
    pool = pool_of(FakeClient("a"))
    pool.states["a"].demoted_until = float("inf")

    async def op(client: FakeClient) -> str:
        return client.id

    assert await pool.run(op) == "a"


async def test_a_transient_failure_is_retried_once_even_on_a_lone_account() -> None:
    # A reply the provider left hanging: the next attempt usually does not repeat it.
    class Stalled(RuntimeError):
        transient = True

    pool = pool_of(FakeClient("a"))
    calls = 0

    async def op(client: FakeClient) -> str:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise Stalled("ChatGPT stalled")
        return "answered"

    assert await pool.run(op) == "answered"
    assert calls == 2
