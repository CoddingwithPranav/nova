"""The Flow video budget and queue: no pacing, one render at a time per account.

There are no batches, rests, pauses or daily caps (operator, 2026-10-31). An
account takes the next video as soon as its last one is done; what retires it
is Flow saying so (out of credits, at its limit, unusual activity).
"""

import asyncio
import json
import threading
import time
from pathlib import Path
from typing import Any

import pytest
from test_flow_wrapper import FakeBrowser, build, poll_until_done

from core.errors import RateLimitedError
from wrappers.flow.budget import VideoBudget

START = 1_000_000.0


class Clock:
    def __init__(self, now: float = START) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


def budget_for(clock: Clock, **kwargs: Any) -> VideoBudget:
    return VideoBudget(clock=clock, **kwargs)


def video(budget: VideoBudget, clock: Clock, account: str = "a", render: float = 180) -> None:
    """One whole video on one account: submitted, rendered, finished."""
    budget.reserve(account).commit()
    clock.now += render
    budget.finished(account)


# -- no pacing ------------------------------------------------------------------


def test_an_account_takes_the_next_video_the_moment_the_last_is_done() -> None:
    clock = Clock()
    budget = budget_for(clock)
    for _ in range(20):  # no batch, no rest, no daily cap
        assert budget.remaining("a") == 1
        video(budget, clock)
    assert budget.remaining("a") == 1


def test_an_account_renders_one_video_at_a_time() -> None:
    budget = budget_for(Clock())
    held = budget.reserve("a")
    held.commit()
    assert budget.remaining("a") == 0
    with pytest.raises(RateLimitedError) as raised:
        budget.reserve("a")
    assert "rendering" in str(raised.value)
    budget.finished("a")
    assert budget.remaining("a") == 1


def test_a_released_slot_is_not_spent() -> None:
    # A request that failed before submitting must not hold the account.
    budget = budget_for(Clock())
    held = budget.reserve("a")
    assert budget.remaining("a") == 0
    held.release()
    assert budget.remaining("a") == 1
    held.commit()  # too late: a released slot stays released
    assert budget.remaining("a") == 1


def test_every_account_busy_is_rate_limited_briefly() -> None:
    budget = budget_for(Clock())
    budget.reserve("a").commit()
    budget.reserve("b").commit()
    with pytest.raises(RateLimitedError) as raised:
        budget.choose(["a", "b"])
    assert raised.value.retry_after == pytest.approx(30)
    assert {row["account"] for row in raised.value.accounts} == {"a", "b"}


# -- which account --------------------------------------------------------------


def test_one_account_is_drained_before_the_next() -> None:
    budget = budget_for(Clock())
    budget.note_credits("a", 900)
    budget.note_credits("b", 300)
    # The lowest known balance goes first, and stays first as it falls.
    pick = budget.choose(["a", "b", "c"])
    assert pick.account_id == "b"
    pick.release()
    budget.note_credits("b", 285)
    assert budget.choose(["a", "b", "c"]).account_id == "b"


def test_an_unread_balance_comes_after_every_known_one() -> None:
    budget = budget_for(Clock())
    budget.note_credits("c", 5000)
    assert budget.choose(["a", "b", "c"]).account_id == "c"


def test_with_no_balances_the_account_in_use_stays_in_use() -> None:
    clock = Clock()
    budget = budget_for(clock)
    clock.now += 10
    video(budget, clock, "b")
    assert budget.choose(["a", "b"]).account_id == "b"
    # Nothing used yet anywhere: a stable pick by id.
    assert budget_for(Clock()).choose(["b", "a"]).account_id == "a"


def test_the_account_that_last_finished_a_video_goes_first() -> None:
    budget = budget_for(Clock())
    budget.note_credits("stale", 50)  # lowest balance, but never worked
    budget.note_credits("works", 630)
    budget.succeeded("works")
    assert budget.choose(["stale", "works"]).account_id == "works"


# -- persistence ----------------------------------------------------------------


def test_credits_and_the_working_account_survive_a_restart(tmp_path: Path) -> None:
    path = tmp_path / "state" / "budget.json"
    clock = Clock()
    budget = budget_for(clock, path=path)
    budget.note_credits("a", 120)
    clock.now += 60
    budget.note_credits("a", 100)
    budget.succeeded("b")

    again = budget_for(clock, path=path)
    report = {row["account"]: row for row in again.snapshot(["a", "b"], ["a", "b"])["accounts"]}
    assert report["a"]["credits"] == 100 and report["a"]["credits_at"] is not None
    assert report["b"]["credits"] is None
    assert again.choose(["a", "b"]).account_id == "b"


def test_an_older_ledger_with_batches_and_days_is_read_not_refused(tmp_path: Path) -> None:
    path = tmp_path / "budget.json"
    path.write_text(json.dumps({
        "accounts": {"a": {"batch": [START - 10], "rest_until": START + 900, "day": [START - 10], "last_ok": START - 5}},
        "pacing": {"per_batch": 2, "rest_seconds": 600},
        "credits": {"a": {"balance": 45, "at": START - 5}},
    }))
    budget = budget_for(Clock(), path=path)
    # No rest is honoured any more: the account is free at once.
    assert budget.remaining("a") == 1
    assert budget.snapshot(["a"], ["a"])["accounts"][0]["credits"] == 45


def test_a_corrupt_ledger_starts_empty_instead_of_crashing(tmp_path: Path) -> None:
    path = tmp_path / "budget.json"
    path.write_text("{not json")
    assert VideoBudget(path=path).remaining("a") == 1


def test_an_older_balance_never_replaces_a_newer_one() -> None:
    budget = budget_for(Clock())
    budget.note_credits("a", 80, at=START + 100)
    budget.note_credits("a", 120, at=START + 50)
    assert budget.snapshot(["a"], ["a"])["accounts"][0]["credits"] == 80


def test_a_commit_tells_its_job_once_and_a_release_never() -> None:
    budget = budget_for(Clock())
    calls: list[str] = []
    committed = budget.reserve("a")
    committed.on_commit = lambda: calls.append("a")
    committed.commit()
    committed.commit()
    released = budget.reserve("b")
    released.on_commit = lambda: calls.append("b")
    released.release()
    released.commit()
    assert calls == ["a"]


# -- the queue, through the routes -------------------------------------------

CLIP = [{"url": "/files/clip.mp4", "revised_prompt": None}]


class GatedBrowser(FakeBrowser):
    """Holds each render until the test opens the gate."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(videos=CLIP, **kwargs)
        self.gate = threading.Event()
        self.rendering = 0

    async def generate_video(self, prompt: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
        self.rendering += 1
        try:
            await asyncio.to_thread(self.gate.wait, 10)
            return await super().generate_video(prompt, *args, **kwargs)
        finally:
            self.rendering -= 1


def job(client, job_id: str) -> dict:
    return client.get(f"/v1/video/{job_id}").json()


def wait_for(predicate, tries: int = 200) -> None:
    for _ in range(tries):
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError("condition never became true")


def test_back_to_back_videos_on_one_account_never_wait_for_a_rest(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(id="solo", videos=CLIP)) as client:
        done = [poll_until_done(client, client.post("/v1/video", json={"prompt": p}).json()["id"]) for p in "abcd"]
    assert [d["status"] for d in done] == ["completed"] * 4
    assert {d["account"] for d in done} == {"solo"}


def test_each_account_renders_one_video_at_a_time(tmp_path: Path) -> None:
    browser = GatedBrowser(id="solo")
    with build(tmp_path, browser) as client:
        first = client.post("/v1/video", json={"prompt": "a"}).json()
        wait_for(lambda: browser.rendering == 1)
        second = client.post("/v1/video", json={"prompt": "b"}).json()
        queued = job(client, second["id"])
        assert browser.rendering == 1  # not two at once on one account
        assert queued["status"] == "queued"
        assert queued["waiting_for"] == "an account to finish rendering"

        browser.gate.set()
        done = [poll_until_done(client, j["id"], tries=200) for j in (first, second)]

    assert [d["status"] for d in done] == ["completed", "completed"]


def test_a_free_account_takes_the_next_job_while_another_renders(tmp_path: Path) -> None:
    busy, idle = GatedBrowser(id="busy"), GatedBrowser(id="idle")
    with build(tmp_path, busy, idle) as client:
        first = client.post("/v1/video", json={"prompt": "a"}).json()
        second = client.post("/v1/video", json={"prompt": "b"}).json()
        wait_for(lambda: busy.rendering + idle.rendering == 2)
        busy.gate.set()
        idle.gate.set()
        accounts = {poll_until_done(client, j["id"], tries=200)["account"] for j in (first, second)}

    assert accounts == {"busy", "idle"}


def test_a_pinned_job_waits_for_its_account_without_blocking_others(tmp_path: Path) -> None:
    two = GatedBrowser(id="two")
    with build(tmp_path, FakeBrowser(id="one", videos=CLIP), two) as client:
        client.post("/v1/video", json={"prompt": "a", "account": "two"})
        wait_for(lambda: two.rendering == 1)
        pinned = client.post("/v1/video", json={"prompt": "b", "account": "two"}).json()
        free = client.post("/v1/video", json={"prompt": "c"}).json()
        free_done = poll_until_done(client, free["id"])
        still = job(client, pinned["id"])
        two.gate.set()

    # Never swapped onto someone else's credits...
    assert still["status"] == "queued" and still["waiting_for"] == "an account to finish rendering"
    # ...and it does not hold up work another account can do now.
    assert free_done["account"] == "one"


def test_images_never_touch_the_budget(tmp_path: Path) -> None:
    image = [{"url": "/files/pic.jpeg", "revised_prompt": None}]
    with build(tmp_path, FakeBrowser(videos=image)) as client:
        for _ in range(3):
            response = client.post("/v1/images/generations", json={"prompt": "a fig"})
            assert response.status_code == 200
        assert client.get("/v1/limits").json()["remaining_now"] == 1


def test_a_job_that_failed_before_submitting_gives_its_slot_back(tmp_path: Path) -> None:
    browser = FakeBrowser()
    browser.submit_fails = True
    with build(tmp_path, browser) as client:
        created = client.post("/v1/video", json={"prompt": "a"})
        assert poll_until_done(client, created.json()["id"])["status"] == "failed"
        limits = client.get("/v1/limits").json()

    assert limits["remaining_now"] == 1


def test_an_account_that_will_not_start_is_rotated_past(tmp_path: Path) -> None:
    down = FakeBrowser(id="down")

    async def refuse() -> None:
        raise RuntimeError("Firefox would not start")

    down.start = refuse  # type: ignore[method-assign]
    with build(tmp_path, down, FakeBrowser(id="up", videos=CLIP)) as client:
        created = client.post("/v1/video", json={"prompt": "a"})
        done = poll_until_done(client, created.json()["id"])
        limits = client.get("/v1/limits").json()

    assert done["status"] == "completed" and done["account"] == "up"
    by_id = {row["account"]: row for row in limits["accounts"]}
    assert by_id["down"]["state"] == "ready" and by_id["down"]["remaining"] == 1


def test_limits_report_the_accounts_and_the_queue(tmp_path: Path) -> None:
    browser = GatedBrowser(id="one")
    with build(tmp_path, browser, FakeBrowser(id="two", ready=False)) as client:
        client.post("/v1/video", json={"prompt": "a"})
        wait_for(lambda: browser.rendering == 1)
        client.post("/v1/video", json={"prompt": "b"})
        limits = client.get("/v1/limits").json()
        health = client.get("/health").json()
        browser.gate.set()

    assert limits["usable_accounts"] == 1
    assert limits["remaining_now"] == 0
    assert limits["queued"] == 1
    assert limits["rendering"] == ["one"]
    assert "per_account" not in limits and "rest_seconds" not in limits
    assert health["video_budget"]["queued"] == 1


def test_every_account_signed_out_is_503_not_a_job_that_never_runs(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(id="one", ready=False)) as client:
        response = client.post("/v1/video", json={"prompt": "a"})

    assert response.status_code == 503


def test_cooling_accounts_still_accept_and_queue(tmp_path: Path) -> None:
    # A cooldown ends on its own, so the job waits for it rather than failing.
    with build(tmp_path, FakeBrowser(id="one", videos=CLIP)) as client:
        client.app.state.pool.states["one"].cooldown_until = time.monotonic() + 1200
        created = client.post("/v1/video", json={"prompt": "a"})
        waiting = job(client, created.json()["id"])

    assert created.status_code == 202
    assert waiting["status"] == "queued"
    assert "no usable Flow account" in waiting["waiting_for"]


def test_the_budget_file_defaults_under_the_output_dir(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(videos=CLIP)) as client:
        created = client.post("/v1/video", json={"prompt": "a"})
        poll_until_done(client, created.json()["id"])

    assert (tmp_path / "state" / "flow-video-budget.json").is_file()
