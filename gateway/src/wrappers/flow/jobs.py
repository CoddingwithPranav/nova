"""Async jobs and the queue for Flow's long-running video generation.

Veo clips take minutes, which is far longer than an HTTP client will wait, so
`POST /v1/video` hands back a job id immediately and the caller polls. Mirrors
`wrappers.qwen.jobs`, the same async video contract this gateway already exposes.

With a `VideoBudget` the registry is also a **queue**, which is what makes Flow
predictable for a caller sending batches:

* every request is accepted - nothing is refused because accounts are busy;
* each account renders **one video at a time**;
* each account works in batches like a person would - a couple of videos with
  a short random pause between them, then a rest of about ten minutes (the ban
  protection, see `budget.py`);
* jobs start first-come, first-served on the usable account with the most
  batch left. A job pinned to an `account` waits for that account and never
  blocks unpinned jobs behind it;
* while it waits, a job reports its place in line, an estimated start time and
  what it is waiting for.

Without a budget (tests, or a caller that supplies its own generator) jobs start
at once, as they always did.
"""

import asyncio
import contextlib
import time
import uuid
from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, Protocol

from core.firefox.profiles import logger

from .budget import CURRENT_RESERVATION, Reservation, VideoBudget
from .client import AgentDeclinedError, OutOfCreditsError, WrongMediaKindError

JobStatus = Literal["queued", "running", "completed", "failed", "timed_out"]
DONE: frozenset[str] = frozenset({"completed", "failed", "timed_out"})
# How many finished jobs to remember. The registry used to grow for the life of the
# process, keeping every prompt and asset list of every video ever made.
MAX_FINISHED_JOBS = 200
# A render's length before any has been measured: Veo clips took 1-3 minutes
# live. Only feeds the start-time estimate.
DEFAULT_RENDER_SECONDS = 180.0
# How often a queue with nothing startable looks again anyway - cooldowns end
# and people sign in without anything waking it. A rest or pause that ends
# sooner wakes it sooner.
RECHECK_SECONDS = 30.0
# Waiting reasons a queued job reports.
WAIT_TURN = "its turn"
WAIT_RENDER = "an account to finish rendering"


def _iso(timestamp: float | None) -> str | None:
    if timestamp is None:
        return None
    return datetime.fromtimestamp(timestamp, UTC).isoformat(timespec="seconds")


class VideoGenerator(Protocol):
    async def generate_video(
        self,
        prompt: str,
        image: Path | None = None,
        mode: str = "direct",
        duration: int | None = None,
        resolution: str | None = None,
        aspect_ratio: str | None = None,
        output_count: int | None = None,
        model: str | None = None,
        *,
        last_frame: Path | None = None,
        images: Sequence[Path] | None = None,
    ) -> dict[str, Any]: ...


@dataclass
class VideoJob:
    id: str
    prompt: str
    # Which account is spending the credits. Reported back, because with a pool
    # the caller cannot otherwise know. A queued job may not have one yet.
    account: str | None = None
    status: JobStatus = "queued"
    text: str | None = None
    assets: list[dict[str, str | None]] = field(default_factory=list)
    error: str | None = None
    # While queued: 1-based place in line, when it should start, and why not yet.
    queue_position: int | None = None
    estimated_start_at: str | None = None
    waiting_for: str | None = None
    # When the prompt was submitted to Flow (ISO-8601, UTC). `running` starts
    # earlier - at the account's browser start, which on nova can take five
    # minutes cold - so a caller timing the render starts its clock here.
    submitted_at: str | None = None
    # Set once the worker has finished, so a blocking caller can await the result
    # instead of polling its own registry.
    done: asyncio.Event = field(default_factory=asyncio.Event)


@dataclass
class _Pending:
    job: VideoJob
    settings: dict[str, Any]
    pin: str | None
    tried: set[str] = field(default_factory=set)


class VideoJobs:
    def __init__(
        self,
        pool: "Any",
        *,
        budget: VideoBudget | None = None,
        usable: Callable[[], list[str]] | None = None,
    ) -> None:
        # The pool, not one client: which account serves a job is decided when it
        # starts, and the job records it so the caller can see whose credits
        # were spent.
        self.pool = pool
        self.budget = budget
        self.usable = usable or (lambda: list(getattr(pool, "states", {})))
        self.jobs: dict[str, VideoJob] = {}
        self.tasks: set[asyncio.Task[None]] = set()
        self.waiting: list[_Pending] = []
        # account id -> wall-clock start of the video it is rendering now.
        self.rendering: dict[str, float] = {}
        self._render_times: deque[float] = deque(maxlen=10)
        self._wake: asyncio.Event | None = None
        self._dispatcher: asyncio.Task[None] | None = None

    # -- submitting ----------------------------------------------------------

    def submit(
        self,
        prompt: str,
        image: Path | None = None,
        mode: str = "direct",
        duration: int | None = None,
        resolution: str | None = None,
        aspect_ratio: str | None = None,
        output_count: int | None = None,
        model: str | None = None,
        generator: VideoGenerator | None = None,
        account: str | None = None,
        reservation: Reservation | None = None,
        last_frame: Path | None = None,
        images: Sequence[Path] | None = None,
    ) -> VideoJob:
        job = VideoJob(id=str(uuid.uuid4()), prompt=prompt, account=account)
        self.jobs[job.id] = job
        self._evict()
        settings = {
            "image": image, "mode": mode, "duration": duration,
            "resolution": resolution, "aspect_ratio": aspect_ratio,
            "output_count": output_count, "model": model,
            "last_frame": last_frame, "images": list(images) if images else None,
        }
        if self.budget is None or generator is not None:
            self._start(job, self._run(job, generator=generator,
                                       reservation=reservation, **settings))
            return job
        self.waiting.append(_Pending(job, settings, account))
        self._ensure_dispatcher()
        # Placed now when it can start now, so the 202 already names the account
        # and a queued answer already carries its place in line.
        try:
            self._dispatch()
        except Exception as exc:  # noqa: BLE001 - the dispatcher loop retries
            logger.warning(f"Flow video queue: dispatch failed ({exc}).")
        self._refresh_queue()
        self._wake_up()
        return job

    def get(self, job_id: str) -> VideoJob | None:
        return self.jobs.get(job_id)

    def cancel(self, job_id: str) -> VideoJob | None:
        """Withdraw a job still waiting in line; `None` when there is no such job.

        Only a queued job: nothing has reached Flow, so nothing is spent. A job
        already rendering is left alone and returned as it is - its credits are
        committed, and the caller can still collect the clip. What this is for:
        a caller whose job was pinned to an account that has since reached its
        daily cap moves it elsewhere, and without a withdrawal the abandoned
        entry would render hours later on the capped account for nobody.
        """
        job = self.jobs.get(job_id)
        if job is None:
            return None
        entry = next((e for e in self.waiting if e.job is job), None)
        if entry is not None and job.status == "queued":
            self.waiting.remove(entry)
            job.status = "failed"
            job.error = "Cancelled by the caller while still queued - nothing was rendered."
            job.queue_position = None
            job.estimated_start_at = None
            job.waiting_for = None
            job.done.set()
            self._refresh_queue()
            self._wake_up()
        return job

    async def wait(self, job_id: str, timeout: float) -> VideoJob | None:
        """Block until the job finishes. `None` when there is no such job.

        Returns the job unfinished on timeout rather than raising, so the caller can
        still hand back its id - the render is running and its result is not lost.
        """
        job = self.jobs.get(job_id)
        if job is None:
            return None
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(job.done.wait(), timeout)
        return job

    def summary(self) -> dict[str, Any]:
        """The queue at a glance, for `/v1/limits` and `/health`."""
        return {
            "queued": len(self.waiting),
            "rendering": sorted(self.rendering),
            "render_seconds_estimate": int(self._render_estimate()),
        }

    # -- the queue -----------------------------------------------------------

    def _ensure_dispatcher(self) -> None:
        if self._dispatcher is None or self._dispatcher.done():
            self._wake = asyncio.Event()
            self._dispatcher = asyncio.create_task(
                self._dispatch_loop(), name="flow-video-queue"
            )

    def _wake_up(self) -> None:
        if self._wake is not None:
            self._wake.set()

    async def _dispatch_loop(self) -> None:
        assert self._wake is not None
        while True:
            self._wake.clear()
            try:
                self._dispatch()
                self._refresh_queue()
            except Exception as exc:  # noqa: BLE001 - the queue must survive anything
                logger.warning(f"Flow video queue: dispatch failed ({exc}).")
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), self._next_check())

    def _next_check(self) -> float:
        """Seconds until the queue looks again. A finished render wakes it at
        once; this is only the fallback, since no account ever waits on a timer."""
        return RECHECK_SECONDS

    def _free_accounts(self, entry: _Pending, usable: list[str]) -> list[str]:
        assert self.budget is not None
        candidates = [entry.pin] if entry.pin else usable
        return [
            a for a in candidates
            if a in usable
            and a not in self.rendering
            and a not in entry.tried
            and self.budget.remaining(a) > 0
        ]

    def _dispatch(self) -> None:
        """Start every waiting job that can start now, in arrival order."""
        assert self.budget is not None
        usable = self.usable()
        for entry in list(self.waiting):
            free = self._free_accounts(entry, usable)
            if not free:
                continue
            reservation = (
                self.budget.reserve(entry.pin) if entry.pin else self.budget.choose(free)
            )
            account = reservation.account_id
            self.waiting.remove(entry)
            self.rendering[account] = time.time()
            entry.job.account = account
            # "queued" means waiting in line; from here it is this account's.
            entry.job.status = "running"
            entry.job.queue_position = None
            entry.job.estimated_start_at = None
            entry.job.waiting_for = None
            self._start(entry.job, self._run_queued(entry, account, reservation))

    async def _run_queued(
        self, entry: _Pending, account: str, reservation: Reservation
    ) -> None:
        job = entry.job
        client = self.pool.states[account].client
        try:
            try:
                await client.start()
            except Exception as exc:  # noqa: BLE001 - rotate past it
                reservation.release()
                if hasattr(self.pool, "note_failure"):
                    self.pool.note_failure(account, exc)
                self._elsewhere(entry, account, exc, "would not start")
                return
            started = time.monotonic()
            try:
                await self._run(job, generator=client, reservation=reservation,
                                **entry.settings)
            except OutOfCreditsError as exc:
                # Refused before the composer, so nothing was spent here: the
                # same job, the next account.
                self._elsewhere(entry, account, exc, "cannot pay for a video")
                return
            if job.status == "completed":
                self._render_times.append(time.monotonic() - started)
                if self.budget is not None:
                    self.budget.succeeded(account)
                # A finished render is the best proof the login works.
                note = getattr(self.pool, "note_success", None)
                if note is not None:
                    note(account)
        finally:
            # A submitted video holds its account until it is over.
            if reservation.committed and self.budget is not None:
                self.budget.finished(account)
            self.rendering.pop(account, None)
            self._refresh_queue()
            self._wake_up()

    def _elsewhere(
        self, entry: _Pending, account: str, exc: BaseException, why: str
    ) -> None:
        """Send a job whose account fell through back to the front of the queue.

        Unless it was pinned to that account, or no other is left - then it
        fails with the reason, rather than waiting for an account that will
        not change.
        """
        job = entry.job
        entry.tried.add(account)
        others = set(getattr(self.pool, "states", {})) - entry.tried
        if entry.pin or not others:
            job.status = "failed"
            job.error = f"Flow account {account!r} {why}: {exc}"
            return
        logger.warning(
            f"Flow account {account} {why} ({exc}); "
            "the job goes back to the front of the queue."
        )
        job.account = entry.pin
        job.status = "queued"
        job.error = None
        job.submitted_at = None
        self.waiting.insert(0, entry)

    def _render_estimate(self) -> float:
        times = list(self._render_times)
        return sum(times) / len(times) if times else DEFAULT_RENDER_SECONDS

    def _refresh_queue(self) -> None:
        """Give every waiting job its place, an estimated start and what it waits for.

        Simulates the queue forward: each account is free when its current
        render should end and takes the next job at once - there are no pauses
        or rests. An estimate, but it moves as the queue does.
        """
        if self.budget is None:
            return
        now = time.time()
        usable = self.usable()
        render = self._render_estimate()
        # A rendering account is busy however short renders have been lately.
        free_at = {a: (max(now + 1, self.rendering[a] + render) if a in self.rendering else now) for a in usable}
        for position, entry in enumerate(self.waiting, start=1):
            job = entry.job
            job.queue_position = position
            candidates = [a for a in ([entry.pin] if entry.pin else usable) if a in usable]
            if not candidates:
                job.estimated_start_at = None
                job.waiting_for = (
                    f"account {entry.pin!r} is signed out or cooling after Google "
                    "pushed back" if entry.pin
                    else "no usable Flow account (signed out, or cooling after Google pushed back)"
                )
                continue
            account = min(candidates, key=lambda a: free_at[a])
            start = free_at[account]
            free_at[account] = start + render
            job.estimated_start_at = _iso(start)
            job.waiting_for = WAIT_TURN if start <= now else WAIT_RENDER

    # -- running -------------------------------------------------------------

    def _start(self, job: VideoJob, work: Any) -> None:
        task = asyncio.create_task(work, name=f"flow-video-{job.id}")
        self.tasks.add(task)
        task.add_done_callback(lambda completed: self._task_done(job, completed))

    def _evict(self) -> None:
        """Forget the oldest finished jobs once there are too many.

        Only finished ones: a running job's caller is still waiting for it, and
        dropping it would lose a video that is being paid for.
        """
        finished = [job_id for job_id, job in self.jobs.items() if job.status in DONE]
        for job_id in finished[: max(0, len(finished) - MAX_FINISHED_JOBS)]:
            del self.jobs[job_id]

    async def close(self) -> None:
        if self._dispatcher is not None:
            self._dispatcher.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._dispatcher
        for entry in self.waiting:
            entry.job.status = "failed"
            entry.job.error = "The gateway shut down before this job started."
            entry.job.done.set()
        self.waiting.clear()
        for task in self.tasks:
            task.cancel()
        if self.tasks:
            await asyncio.gather(*self.tasks, return_exceptions=True)

    async def _run(
        self,
        job: VideoJob,
        image: Path | None = None,
        mode: str = "direct",
        duration: int | None = None,
        resolution: str | None = None,
        aspect_ratio: str | None = None,
        output_count: int | None = None,
        model: str | None = None,
        generator: VideoGenerator | None = None,
        reservation: Reservation | None = None,
        last_frame: Path | None = None,
        images: Sequence[Path] | None = None,
    ) -> None:
        # The client commits this slot the moment the prompt is submitted. Every
        # way out that never got that far - a browser that would not start, an
        # upload that failed - hands it back, so a failure never costs a slot.
        if reservation is not None:
            reservation.on_commit = lambda: setattr(
                job, "submitted_at", datetime.now(UTC).isoformat(timespec="seconds")
            )
        CURRENT_RESERVATION.set(reservation)
        try:
            await self._generate(
                job, image, mode, duration, resolution,
                aspect_ratio, output_count, model, generator,
                last_frame=last_frame, images=images,
            )
        finally:
            if reservation is not None:
                reservation.release()

    async def _generate(
        self,
        job: VideoJob,
        image: Path | None,
        mode: str,
        duration: int | None,
        resolution: str | None,
        aspect_ratio: str | None,
        output_count: int | None,
        model: str | None,
        generator: VideoGenerator | None,
        *,
        last_frame: Path | None = None,
        images: Sequence[Path] | None = None,
    ) -> None:
        job.status = "running"
        worker = generator if generator is not None else self.pool
        try:
            result = await worker.generate_video(
                job.prompt,
                image,
                mode,
                duration=duration,
                resolution=resolution,
                aspect_ratio=aspect_ratio,
                output_count=output_count,
                model=model,
                # By keyword, and only when given: a generator written before
                # these existed keeps working for every request that has none.
                **({"last_frame": last_frame} if last_frame is not None else {}),
                **({"images": images} if images else {}),
            )
        except asyncio.CancelledError:
            raise
        except WrongMediaKindError as exc:
            job.status = "failed"
            job.error = str(exc)
            return
        except AgentDeclinedError as exc:
            # The agent answered instead of generating; its own words are the
            # most useful thing we can return.
            job.status = "failed"
            job.text = str(exc)
            job.error = (
                "Flow's agent replied instead of generating. It said: "
                f"{str(exc)[:400]}"
            )
            return
        except TimeoutError as exc:
            job.status = "timed_out"
            job.error = str(exc) or "Flow did not finish the video in time."
            return
        except OutOfCreditsError as exc:
            # Recorded here, then raised so the queue can move the job on. Off
            # the queue (a pinned generator) it simply fails with the reason.
            if job.account and hasattr(self.pool, "note_failure"):
                self.pool.note_failure(job.account, exc)
            job.status = "failed"
            job.error = str(exc)
            raise
        # Any upstream failure is recorded on the job rather than lost: the caller
        # polls for it, so there is nowhere else for it to surface. A failure that
        # is Flow rejecting the profile also cools that account off.
        except Exception as exc:  # noqa: BLE001
            if job.account and hasattr(self.pool, "note_failure"):
                self.pool.note_failure(job.account, exc)
            job.status = "failed"
            job.error = str(exc)
            return

        job.text = result.get("text")
        job.assets = result.get("videos") or []
        if not job.assets:
            job.status = "failed"
            job.error = (
                "Flow did not return a video. Generation needs Flow access and "
                f"remaining Veo credits. Flow reported: {job.text or 'no detail'}"
            )
            return
        job.status = "completed"

    def _task_done(self, job: VideoJob, task: asyncio.Task[None]) -> None:
        self.tasks.discard(task)
        if task.cancelled():
            # Shutdown. Release anyone blocked on it rather than leaving them to
            # wait out their whole timeout on a job that will never finish.
            job.done.set()
            return
        if (exc := task.exception()) and job.status not in DONE:
            job.status = "failed"
            job.error = f"Unexpected video worker error: {exc}"
        # Only a finished job releases its waiters: one sent back to the queue
        # (its account would not start) is still coming.
        if job.status in DONE:
            job.done.set()
