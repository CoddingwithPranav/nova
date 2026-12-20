"""Async job registry for TikTok Ads video generation.

Public docs put Symphony's generation in the minutes range, well past what an
HTTP client will wait on, so `POST /v1/video` hands back a job id immediately
and the caller polls. Mirrors `wrappers.qwen.jobs`.
"""

import asyncio
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol

from .client import AdMode

JobStatus = Literal["queued", "running", "completed", "failed", "timed_out"]


class VideoGenerator(Protocol):
    async def generate_video(
        self,
        prompt: str,
        *,
        mode: AdMode = "text_to_video",
        image: Path | None = None,
        template: str | None = None,
        duration: int | None = None,
    ) -> dict[str, Any]: ...


@dataclass
class VideoJob:
    id: str
    prompt: str
    mode: AdMode = "text_to_video"
    # Which account is spending this generation. Reported back, because with
    # a pool the caller cannot otherwise know which one it landed on.
    account: str | None = None
    status: JobStatus = "queued"
    text: str | None = None
    assets: list[dict[str, str | None]] = field(default_factory=list)
    error: str | None = None


class VideoJobs:
    def __init__(self) -> None:
        self.jobs: dict[str, VideoJob] = {}
        self.tasks: set[asyncio.Task[None]] = set()

    def submit(
        self,
        generator: VideoGenerator,
        prompt: str,
        *,
        mode: AdMode = "text_to_video",
        image: Path | None = None,
        template: str | None = None,
        duration: int | None = None,
        account: str | None = None,
    ) -> VideoJob:
        job = VideoJob(id=str(uuid.uuid4()), prompt=prompt, mode=mode, account=account)
        self.jobs[job.id] = job
        task = asyncio.create_task(
            self._run(generator, job, image=image, template=template, duration=duration),
            name=f"tiktok-ads-video-{job.id}",
        )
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

    async def _run(
        self,
        generator: VideoGenerator,
        job: VideoJob,
        *,
        image: Path | None,
        template: str | None,
        duration: int | None,
    ) -> None:
        job.status = "running"
        try:
            result = await generator.generate_video(
                job.prompt,
                mode=job.mode,
                image=image,
                template=template,
                duration=duration,
            )
        except asyncio.CancelledError:
            raise
        except TimeoutError as exc:
            job.status = "timed_out"
            job.error = str(exc) or "TikTok Ads did not finish the video in time."
            return
        except Exception as exc:  # noqa: BLE001
            job.status = "failed"
            job.error = str(exc)
            return

        job.text = result.get("text")
        job.assets = result.get("videos") or []
        if not job.assets:
            job.status = "failed"
            job.error = (
                "TikTok Ads did not return a video. Generation needs the "
                f"account's quota. TikTok Ads replied: {job.text or 'no text'}"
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
