"""The keep-alive loop: it must never raise, never hang a round, never stack."""

import asyncio
from typing import Any

import httpx
import pytest

from gateway.openai.keepalive import JITTER, KeepAlive


class Runtime:
    def __init__(self, health: Any) -> None:
        self.health = health
        self.calls = 0
        self.started = 0
        runtime = self

        class Client:
            async def get(self, path: str, params: Any = None) -> httpx.Response:
                runtime.calls += 1
                assert path == "/health" and params == {"deep": "1"}
                return await runtime.health()

        self.client = Client()

    async def start(self) -> None:
        self.started += 1


async def ok() -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "ready": True,
            "signed_out": False,
            "accounts": [{"account": "a", "ready": True, "email": "private@example.com"}],
        },
    )


async def test_a_round_checks_every_provider_and_starts_them() -> None:
    runtimes = {"chatgpt": Runtime(ok), "qwen": Runtime(ok)}
    keepalive = KeepAlive(runtimes, ("chatgpt", "qwen", "not-mounted"), interval=60)

    status = await keepalive.tick()

    assert set(status) == {"chatgpt", "qwen"}
    assert all(entry["ready"] for entry in status.values())
    assert runtimes["chatgpt"].started == 1
    # Only the fields status needs - not everything a wrapper reports.
    assert status["chatgpt"]["accounts"] == [{"account": "a", "ready": True}]
    assert keepalive.rounds == 1


async def test_a_hanging_provider_does_not_hold_up_the_round_or_stack_up() -> None:
    release = asyncio.Event()

    async def hang() -> httpx.Response:
        await release.wait()
        return httpx.Response(200, json={"ready": True})

    slow, fast = Runtime(hang), Runtime(ok)
    keepalive = KeepAlive({"slow": slow, "fast": fast}, ("slow", "fast"), interval=60, timeout=0.05)

    first = await asyncio.wait_for(keepalive.tick(), 2)
    assert first["fast"]["ready"] is True
    assert first["slow"]["ready"] is False
    assert "not answered" in first["slow"]["detail"]

    # The next round waits on the same check instead of piling another on it.
    await asyncio.wait_for(keepalive.tick(), 2)
    assert slow.calls == 1

    # And once it answers, its result is picked up.
    release.set()
    await asyncio.sleep(0)
    third = await keepalive.tick()
    assert third["slow"]["ready"] is True
    await keepalive.stop()


async def test_a_provider_that_throws_is_recorded_not_raised() -> None:
    async def broken() -> httpx.Response:
        raise RuntimeError("the wrapper exploded")

    keepalive = KeepAlive({"x": Runtime(broken)}, ("x",), interval=60)

    status = await keepalive.tick()

    assert status["x"]["ready"] is False
    assert "exploded" in status["x"]["detail"]


async def test_an_unhealthy_answer_carries_its_reason() -> None:
    async def signed_out() -> httpx.Response:
        return httpx.Response(503, json={"ready": False, "signed_out": True, "detail": "sign in"})

    status = await KeepAlive({"x": Runtime(signed_out)}, ("x",), interval=60).tick()

    assert status["x"] | {"checked_at": 0, "latency_ms": 0} == {
        "ready": False,
        "signed_out": True,
        "detail": "sign in",
        "accounts": [],
        "checked_at": 0,
        "latency_ms": 0,
    }


def test_rounds_are_jittered_within_bounds() -> None:
    keepalive = KeepAlive({}, (), interval=100)
    delays = [keepalive.next_delay() for _ in range(500)]

    assert min(delays) >= 100 * (1 - JITTER)
    assert max(delays) <= 100 * (1 + JITTER)
    # Not a fixed cadence: a fixed cadence is itself a signal.
    assert len({round(d, 3) for d in delays}) > 400


async def test_the_loop_survives_a_failing_round_and_stops_cleanly() -> None:
    keepalive = KeepAlive({}, (), interval=0.01)
    rounds = 0

    async def flaky() -> dict[str, Any]:
        nonlocal rounds
        rounds += 1
        if rounds == 1:
            raise RuntimeError("one bad round")
        return {}

    keepalive.tick = flaky  # type: ignore[method-assign]
    task = asyncio.create_task(keepalive.run(first_delay=0))
    for _ in range(200):
        if rounds >= 3:
            break
        await asyncio.sleep(0.005)
    task.cancel()

    assert rounds >= 3


def test_an_interval_of_zero_turns_it_off() -> None:
    keepalive = KeepAlive({}, (), interval=0)
    keepalive.start()
    assert keepalive._task is None


def test_the_warmed_providers_come_from_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    # The server warms Gemini alone: ChatGPT and Qwen are warmed by loading
    # their web apps in a browser every round, which kept two cores busy.
    from gateway.openai.keepalive import WARM_SERVICES
    from gateway.openai.settings import GatewaySettings

    monkeypatch.delenv("KEEPALIVE_SERVICES", raising=False)
    assert GatewaySettings(_env_file=None).warm_services == WARM_SERVICES
    monkeypatch.setenv("KEEPALIVE_SERVICES", " gemini , ")
    assert GatewaySettings(_env_file=None).warm_services == ("gemini",)
