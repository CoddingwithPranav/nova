"""Queued writes to a social site, paced like a person makes them.

Uploading, editing and deleting are minutes of browser work, so each is a job:
`POST` answers 202 with an id and the caller polls, exactly as Flow's video
queue does (`wrappers/flow/jobs.py`). What this adds is the pacing a site that
scores accounts for automation expects:

* **One write at a time per account.** The account's browser is one session;
  two flows in it would switch channels under each other.
* **A random gap between writes on one account** (`gap_seconds`), measured from
  the end of the last one, so a burst of approvals is not a burst of posts.
* **A daily cap per target** - a channel or a Page - over a rolling 24 hours,
  checked when the job is *submitted*, so the caller hears 429 at once and can
  skip or park the post instead of waiting a day in a queue.

The counts and the last write per account are persisted, so a gateway restart
does not reset a day's budget. Finished jobs are kept in memory, the newest
`MAX_FINISHED` of them; a lost job is a 404, which the lab answers by checking
the site for the post before it ever submits again.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import random
import time
import uuid
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from core.errors import RateLimitedError
from core.firefox.profiles import logger

JobStatus = Literal["queued", "running", "completed", "failed", "cancelled"]
MAX_FINISHED = 200
# The longest a write may run, by kind: an upload of a long film over a slow
# uplink can take an hour; nothing else should take minutes.
MAX_SECONDS = {"upload": 2 * 3600.0, "*": 15 * 60.0}
DAY = 86_400.0

Progress = Callable[[str], Awaitable[None]]
Runner = Callable[[Progress], Awaitable[dict[str, Any]]]


@dataclass
class WriteJob:
    id: str
    kind: str
    account: str
    target: str | None
    status: JobStatus = "queued"
    stage: str = "queued"
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    waiting_for: str | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    counts: bool = True
    done: asyncio.Event = field(default_factory=asyncio.Event, repr=False)
    task: asyncio.Task[None] | None = field(default=None, repr=False)

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "account": self.account,
            "target": self.target,
            "status": self.status,
            "stage": self.stage,
            "result": self.result,
            "error": self.error,
            "waiting_for": self.waiting_for,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }


class WriteBudget:
    """Per-target daily counts and per-account last write, persisted."""

    def __init__(
        self,
        state_file: Path | None,
        *,
        per_day: int,
        gap_seconds: tuple[float, float],
    ) -> None:
        self.state_file = state_file
        self.per_day = per_day
        self.gap_seconds = gap_seconds
        self.writes: dict[str, list[float]] = {}
        self.last_write: dict[str, float] = {}
        self.caps: dict[str, int] = {}
        # A target the site itself said is full, and until when (epoch s).
        self.blocked: dict[str, float] = {}
        self._load()

    def _load(self) -> None:
        if self.state_file is None or not self.state_file.exists():
            return
        try:
            stored = json.loads(self.state_file.read_text())
        except (OSError, ValueError) as exc:
            logger.warning(f"write budget: could not read {self.state_file}: {exc}")
            return
        self.writes = {k: [float(t) for t in v] for k, v in (stored.get("writes") or {}).items()}
        self.last_write = {k: float(v) for k, v in (stored.get("last_write") or {}).items()}
        self.caps = {k: int(v) for k, v in (stored.get("caps") or {}).items()}
        self.blocked = {k: float(v) for k, v in (stored.get("blocked") or {}).items() if float(v) > time.time()}
        if stored.get("per_day"):
            self.per_day = int(stored["per_day"])
        if stored.get("gap_seconds"):
            low, high = stored["gap_seconds"]
            self.gap_seconds = (float(low), float(high))

    def _save(self) -> None:
        if self.state_file is None:
            return
        try:
            self.state_file.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.state_file.with_suffix(".tmp")
            temporary.write_text(
                json.dumps(
                    {
                        "writes": self.writes,
                        "last_write": self.last_write,
                        "caps": self.caps,
                        "blocked": self.blocked,
                        "per_day": self.per_day,
                        "gap_seconds": list(self.gap_seconds),
                    }
                )
            )
            temporary.replace(self.state_file)
        except OSError as exc:
            logger.warning(f"write budget: could not save {self.state_file}: {exc}")

    def configure(self, *, per_day: int | None = None, gap_seconds: tuple[float, float] | None = None, caps: dict[str, int] | None = None) -> None:
        if per_day is not None:
            self.per_day = per_day
        if gap_seconds is not None:
            self.gap_seconds = gap_seconds
        if caps is not None:
            self.caps = dict(caps)
        self._save()

    def cap_for(self, target: str) -> int:
        return self.caps.get(target, self.per_day)

    def used(self, target: str, now: float | None = None) -> list[float]:
        now = time.time() if now is None else now
        recent = [t for t in self.writes.get(target, []) if now - t < DAY]
        self.writes[target] = recent
        return recent

    def block(self, target: str, seconds: float = DAY) -> None:
        """The site refused for the day: hold every write to `target` until then."""
        self.blocked[target] = time.time() + seconds
        self._save()

    def refuse_if_full(self, target: str, *, queued: int = 0) -> None:
        until = self.blocked.get(target)
        if until and until > time.time():
            raise RateLimitedError(
                f"{target} reached the site's own daily limit; it is held until "
                f"{datetime.fromtimestamp(until, UTC).isoformat()}",
                retry_after=int(until - time.time()),
                next_slot_at=datetime.fromtimestamp(until, UTC).isoformat(),
            )
        recent = self.used(target)
        cap = self.cap_for(target)
        if len(recent) + queued >= cap:
            free_at = (min(recent) + DAY) if recent else time.time() + DAY
            raise RateLimitedError(
                f"{target} has made {len(recent)} of its {cap} posts in the last 24 hours"
                + (f" with {queued} more queued" if queued else ""),
                retry_after=max(60, int(free_at - time.time())),
                next_slot_at=datetime.fromtimestamp(free_at, UTC).isoformat(),
            )

    def next_start(self, account: str, *, now: float | None = None) -> float:
        now = time.time() if now is None else now
        last = self.last_write.get(account)
        if last is None:
            return now
        return max(now, last + random.uniform(*self.gap_seconds))

    def record(self, account: str, target: str | None, *, counted: bool) -> None:
        now = time.time()
        self.last_write[account] = now
        if counted and target:
            self.used(target, now).append(now)
        self._save()

    def snapshot(self) -> dict[str, Any]:
        now = time.time()
        return {
            "per_day": self.per_day,
            "gap_seconds": list(self.gap_seconds),
            "targets": {
                target: {"used": len(self.used(target, now)), "cap": self.cap_for(target)}
                for target in sorted(set(self.writes) | set(self.caps))
            },
            "blocked": {target: until for target, until in self.blocked.items() if until > now},
            "last_write": dict(self.last_write),
        }


class WriteJobs:
    def __init__(self, budget: WriteBudget) -> None:
        self.budget = budget
        self.jobs: OrderedDict[str, WriteJob] = OrderedDict()
        self._locks: dict[str, asyncio.Lock] = {}

    def _lock(self, account: str) -> asyncio.Lock:
        return self._locks.setdefault(account, asyncio.Lock())

    def queued_for(self, target: str | None) -> int:
        return sum(
            1
            for job in self.jobs.values()
            if job.target == target and job.counts and job.status in ("queued", "running")
        )

    def submit(self, *, kind: str, account: str, target: str | None, run: Runner, counts: bool = True) -> WriteJob:
        """Queue one write. `counts` is false for edits and deletes."""
        if counts and target:
            self.budget.refuse_if_full(target, queued=self.queued_for(target))
        job = WriteJob(id=uuid.uuid4().hex, kind=kind, account=account, target=target, counts=counts)
        self.jobs[job.id] = job
        job.task = asyncio.ensure_future(self._run(job, run))
        self._trim()
        return job

    async def _run(self, job: WriteJob, run: Runner) -> None:
        async def progress(stage: str) -> None:
            job.stage = stage[:200]

        try:
            lock = self._lock(job.account)
            job.waiting_for = "another write on this account" if lock.locked() else None
            async with lock:
                start = self.budget.next_start(job.account)
                if start > time.time():
                    job.waiting_for = f"a human-paced gap, starting at {time.strftime('%H:%M:%S', time.localtime(start))}"
                    await asyncio.sleep(start - time.time())
                job.waiting_for = None
                job.status = "running"
                job.started_at = time.time()
                try:
                    # Nothing holds an account's queue forever: a browser step
                    # that never returns ends here as a timeout, not a hang.
                    job.result = await asyncio.wait_for(run(progress), MAX_SECONDS.get(job.kind, MAX_SECONDS["*"]))
                    job.status = "completed"
                    job.stage = "done"
                finally:
                    # A failed write still touched the account: the gap applies.
                    self.budget.record(job.account, job.target, counted=job.counts and job.status == "completed")
        except asyncio.CancelledError:
            job.status = "cancelled"
            job.stage = "cancelled"
            raise
        except Exception as exc:  # noqa: BLE001 - reported on the job
            job.status = "failed"
            job.error = {
                "code": getattr(exc, "code", None) or _code_of(exc),
                "message": str(exc),
                "step": getattr(exc, "step", None),
                "debug": getattr(exc, "debug", None) or [],
            }
            if job.error["code"] == "rate_limited" and job.target and job.counts:
                self.budget.block(job.target)
            # A step error carries its own evidence; anything else is a bug
            # in this code, and its traceback is what fixes it.
            log = logger if getattr(exc, "step", None) else logger.opt(exception=exc)
            log.warning(f"{job.kind} job {job.id} on {job.account} failed: {exc}")
        finally:
            job.finished_at = time.time()
            job.done.set()

    def get(self, job_id: str) -> WriteJob | None:
        return self.jobs.get(job_id)

    def cancel(self, job_id: str) -> bool:
        """Cancel a job that has not started. A running write is never interrupted."""
        job = self.jobs.get(job_id)
        if job is None or job.status != "queued" or job.task is None:
            return False
        job.task.cancel()
        return True

    async def wait(self, job_id: str, timeout: float) -> WriteJob | None:
        job = self.jobs.get(job_id)
        if job is None:
            return None
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(job.done.wait(), timeout)
        return job

    def _trim(self) -> None:
        finished = [key for key, job in self.jobs.items() if job.done.is_set()]
        for key in finished[: max(0, len(finished) - MAX_FINISHED)]:
            del self.jobs[key]

    def summary(self) -> dict[str, Any]:
        live = [job for job in self.jobs.values() if not job.done.is_set()]
        return {
            "queued": sum(1 for job in live if job.status == "queued"),
            "running": sum(1 for job in live if job.status == "running"),
            "jobs": [job.as_dict() for job in live],
        }

    async def close(self) -> None:
        for job in self.jobs.values():
            if job.task is not None and not job.task.done() and job.status == "queued":
                job.task.cancel()


def _code_of(exc: Exception) -> str:
    from core.errors import SignedOutError

    if isinstance(exc, SignedOutError):
        return "signed_out"
    if isinstance(exc, RateLimitedError):
        return "rate_limited"
    if isinstance(exc, TimeoutError):
        return "timeout"
    name = type(exc).__name__.lower()
    if "unavailable" in name or "browser" in name:
        return "browser"
    return "upstream_error"
