"""The pass that actually tries every account.

What it replaces: a roster read that called nineteen Gemini accounts ready
while fifteen of them carried "cookies have expired" in the very same row, and
called fourteen Flow accounts signed-out when they were missing a project.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

from gateway.admin.verify import VerifyPass, targets_of


def state(verdict: str | None = None, *, busy: bool = False, suspended: bool = False, probe: str = "yes") -> Any:
    calls: list[str] = []

    async def probing() -> dict[str, Any]:
        calls.append("probed")
        return {"verdict": verdict, "detail": None if verdict == "ok" else f"{verdict} happened"}

    client = SimpleNamespace(account=SimpleNamespace(id="a", email="a@example.com"))
    if probe == "yes":
        client.probe = probing
    row = SimpleNamespace(
        client=client,
        busy=busy,
        suspended=suspended,
        signed_out=False,
        last_error=None,
        verdict=None,
        verdict_at=0.0,
        calls=calls,
    )
    return row


async def run(targets: list[tuple[str, str, Any]]) -> VerifyPass:
    pass_ = VerifyPass(targets)
    pass_.start()
    while pass_.finished_at is None:
        await asyncio.sleep(0)
    return pass_


async def test_a_pass_writes_what_it_found_onto_each_account() -> None:
    good, bad = state("ok"), state("signed_out")
    done = await run([("gemini", "good", good), ("gemini", "bad", bad)])

    assert done.describe()["done"] == 2
    assert [row["verdict"] for row in done.results] == ["ok", "signed_out"]
    # The point of the pass: the ordinary roster read tells the truth after it.
    assert good.verdict == "ok" and good.signed_out is False
    assert bad.verdict == "signed_out" and bad.signed_out is True
    assert bad.last_error == "signed_out happened"


async def test_a_busy_account_is_reported_not_waited_for_and_never_overwritten() -> None:
    """A live render owns the profile lock. Probing it would be a lock error,
    and recording `busy` as its state would make a working account look broken:
    it describes the moment, not the session."""
    working = state("ok", busy=True)
    working.verdict = "ok"

    done = await run([("flow", "rendering", working)])

    assert done.results[0]["verdict"] == "busy"
    assert working.calls == []  # never probed
    assert working.verdict == "ok"  # and its good state survived


async def test_a_suspended_account_is_left_alone() -> None:
    """An operator has that browser open for a sign-in; two Firefoxes on one
    profile is a locked profile and a lost login."""
    signing_in = state("ok", suspended=True)
    done = await run([("flow", "signing-in", signing_in)])
    assert done.results[0]["verdict"] == "busy"
    assert signing_in.calls == []


async def test_a_provider_with_no_probe_says_so_rather_than_claiming_health() -> None:
    done = await run([("qwen", "default", state(probe="no"))])
    assert done.results[0]["verdict"] == "unverified"


async def test_one_raising_account_does_not_end_the_pass() -> None:
    exploding = state("ok")

    async def boom() -> dict[str, Any]:
        raise RuntimeError("no display")

    exploding.client.probe = boom
    after = state("ok")

    done = await run([("flow", "boom", exploding), ("flow", "after", after)])

    assert [row["verdict"] for row in done.results] == ["error", "ok"]
    assert after.verdict == "ok"


def test_gemini_is_probed_before_the_browser_providers() -> None:
    """It is plain HTTP on the cookie jar, and Flow reads the same jar — so it
    answers "is this profile signed in to Google" for both, in seconds, before
    a single browser opens."""
    pools = {
        "flow": SimpleNamespace(states={"one": state("ok")}),
        "chatgpt": SimpleNamespace(states={"one": state("ok")}),
        "gemini": SimpleNamespace(states={"one": state("ok")}),
    }
    assert [provider for provider, _, _ in targets_of(pools)][0] == "gemini"


async def test_a_cancelled_pass_keeps_what_it_already_learned() -> None:
    first = state("ok")
    gate = asyncio.Event()

    async def slow() -> dict[str, Any]:
        await gate.wait()
        return {"verdict": "ok", "detail": None}

    second = state("ok")
    second.client.probe = slow

    pass_ = VerifyPass([("gemini", "first", first), ("flow", "second", second)])
    pass_.start()
    while len(pass_.results) < 1:
        await asyncio.sleep(0)
    pass_.cancel()
    while pass_.finished_at is None:
        await asyncio.sleep(0)

    assert [row["verdict"] for row in pass_.results] == ["ok"]
    assert first.verdict == "ok"
