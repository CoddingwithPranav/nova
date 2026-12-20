"""Async job registry for Qwen's long-running video generation.

Wan clips take minutes, which is far longer than an HTTP client will wait, so
`POST /v1/video` hands back a job id immediately and the caller polls. Mirrors
`wrappers.gemini.video_jobs`, the video API this gateway already exposes.
"""

import asyncio
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol

JobStatus = Literal["queued", "running", "completed", "failed", "timed_out"]


class VideoGenerator(Protocol):
    async def generate_video(
        self, prompt: str, image: Path | None = None
    ) -> dict[str, Any]: ...


@dataclass
class VideoJob:
    id: str
    prompt: str
    status: JobStatus = "queued"
    text: str | None = None
    assets: list[dict[str, str | None]] = field(default_factory=list)
    error: str | None = None


class VideoJobs:
    def __init__(self, generator: VideoGenerator) -> None:
        self.generator = generator
        self.jobs: dict[str, VideoJob] = {}
        self.tasks: set[asyncio.Task[None]] = set()

    def submit(self, prompt: str, image: Path | None = None) -> VideoJob:
        job = VideoJob(id=str(uuid.uuid4()), prompt=prompt)
        self.jobs[job.id] = job
        task = asyncio.create_task(self._run(job, image), name=f"qwen-video-{job.id}")
        self.tasks.add(task)
        task.add_done_callback(lambda completed: self._task_done(job, completed))
        return job

    def get(self, job_id: str) -> VideoJob | None:
        return self.jobs.get(job_id)

    async def close(self) -> None:
        for task in self.tasks:
            task.cancel()
        if self.tasks:
            await asyncio.gather(*self.tasks, return_exceptions=True)

    async def _run(self, job: VideoJob, image: Path | None = None) -> None:
        job.status = "running"
        try:
            result = await self.generator.generate_video(job.prompt, image)
        except asyncio.CancelledError:
            raise
        except TimeoutError as exc:
            job.status = "timed_out"
            job.error = str(exc) or "Qwen did not finish the video in time."
            return
        # Any upstream failure is recorded on the job rather than lost: the caller
        # polls for it, so there is nowhere else for it to surface.
        except Exception as exc:  # noqa: BLE001
            job.status = "failed"
            job.error = str(exc)
            return

        job.text = result.get("text")
        job.assets = result.get("videos") or []
        if not job.assets:
            job.status = "failed"
            job.error = (
                "Qwen did not return a video. Video generation needs the account's "
                f"video tool and remaining quota. Qwen replied: {job.text or 'no text'}"
            )
            return
        job.status = "completed"

    def _task_done(self, job: VideoJob, task: asyncio.Task[None]) -> None:
        self.tasks.discard(task)
        if task.cancelled():
            return
        if exc := task.exception():
            job.status = "failed"
            job.error = f"Unexpected video worker error: {exc}"
