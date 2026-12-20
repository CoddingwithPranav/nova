"""Queued, paced writes: one at a time per account, a daily cap per target, a held target."""

import asyncio
from pathlib import Path

import pytest

from core.errors import RateLimitedError
from core.upload_jobs import WriteBudget, WriteJobs


def budget(tmp_path: Path, *, per_day: int = 2) -> WriteBudget:
    return WriteBudget(tmp_path / "state.json", per_day=per_day, gap_seconds=(0, 0))


async def settle(jobs: WriteJobs, job_id: str) -> dict:
    job = await jobs.wait(job_id, 5)
    assert job is not None
    return job.as_dict()


async def test_a_full_target_is_refused_before_anything_runs(tmp_path: Path) -> None:
    jobs = WriteJobs(budget(tmp_path, per_day=1))

    async def run(progress):  # noqa: ANN001
        return {"ok": True}

    first = jobs.submit(kind="upload", account="a", target="UC1", run=run)
    assert (await settle(jobs, first.id))["status"] == "completed"
    with pytest.raises(RateLimitedError):
        jobs.submit(kind="upload", account="a", target="UC1", run=run)
    # Edits and deletes do not spend the day.
    edit = jobs.submit(kind="edit", account="a", target="UC1", run=run, counts=False)
    assert (await settle(jobs, edit.id))["status"] == "completed"


async def test_writes_on_one_account_run_one_at_a_time(tmp_path: Path) -> None:
    jobs = WriteJobs(budget(tmp_path, per_day=10))
    running = 0
    most = 0

    async def run(progress):  # noqa: ANN001
        nonlocal running, most
        running += 1
        most = max(most, running)
        await asyncio.sleep(0.05)
        running -= 1
        return {}

    ids = [jobs.submit(kind="upload", account="a", target=f"UC{i}", run=run).id for i in range(3)]
    for job_id in ids:
        await settle(jobs, job_id)
    assert most == 1


async def test_the_site_s_own_daily_limit_holds_the_target_and_survives_a_restart(tmp_path: Path) -> None:
    jobs = WriteJobs(budget(tmp_path))

    class LimitReached(RuntimeError):
        code = "rate_limited"
        step = "upload"

    async def run(progress):  # noqa: ANN001
        raise LimitReached("Daily upload limit reached")

    job = jobs.submit(kind="upload", account="a", target="UC1", run=run)
    result = await settle(jobs, job.id)
    assert result["status"] == "failed" and result["error"]["code"] == "rate_limited"
    reopened = WriteJobs(budget(tmp_path))
    with pytest.raises(RateLimitedError, match="daily limit"):
        reopened.submit(kind="upload", account="a", target="UC1", run=run)


async def test_a_failure_is_reported_with_its_step_and_evidence(tmp_path: Path) -> None:
    jobs = WriteJobs(budget(tmp_path))

    class StepFailed(RuntimeError):
        code = "upload_rejected"
        step = "audience"
        debug = ["/files/debug/x.png"]

    async def run(progress):  # noqa: ANN001
        await progress("opening the channel")
        raise StepFailed("audience: Timeout")

    job = jobs.submit(kind="upload", account="a", target="UC1", run=run)
    result = await settle(jobs, job.id)
    assert result["error"] == {
        "code": "upload_rejected",
        "message": "audience: Timeout",
        "step": "audience",
        "debug": ["/files/debug/x.png"],
    }
    assert result["stage"] == "opening the channel"
