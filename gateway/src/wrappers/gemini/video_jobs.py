import asyncio
import uuid
from dataclasses import dataclass
from typing import Literal

from gemini_webapi.exceptions import APIError, GeminiError

from .schemas import GenerationResponse, VideoJobResponse
from .service import GeminiService, MediaNotReturnedError
from .session import SessionUnavailableError

VideoStatus = Literal["queued", "running", "completed", "failed", "timed_out"]


@dataclass
class VideoJob:
    id: str
    model: str | None
    status: VideoStatus = "queued"
    result: GenerationResponse | None = None
    error: str | None = None
    # Which account is spending the quota. With a pool the caller cannot
    # otherwise know, and video is one of the routes that rotates.
    account: str | None = None


class VideoJobs:
    def __init__(self, service: GeminiService):
        self.service = service
        self.jobs: dict[str, VideoJob] = {}
        self.tasks: set[asyncio.Task[None]] = set()

    def submit(
        self,
        prompt: str,
        model: str | None,
        image: bytes | None = None,
        service: "GeminiService | None" = None,
    ) -> VideoJob:
        worker = service if service is not None else self.service
        job = VideoJob(
            id=str(uuid.uuid4()),
            model=model,
            account=getattr(worker, "id", None),
        )
        self.jobs[job.id] = job
        task = asyncio.create_task(
            self._run(job, prompt, image, worker),
            name=f"video-generation-{job.id}",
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
        job: VideoJob,
        prompt: str,
        image: bytes | None = None,
        service: "GeminiService | None" = None,
    ) -> None:
        job.status = "running"
        worker = service if service is not None else self.service
        try:
            job.result = await worker.generate_video(prompt, job.model, image)
            job.status = "completed"
        except TimeoutError:
            job.status = "timed_out"
            job.error = (
                "Veo did not finish within VIDEO_GENERATION_TIMEOUT. This usually means "
                "the daily video quota is exhausted or Gemini is using the wrong Google profile."
            )
        except (GeminiError, APIError, MediaNotReturnedError, SessionUnavailableError) as exc:
            job.status = "failed"
            job.error = str(exc)

    def _task_done(self, job: VideoJob, task: asyncio.Task[None]) -> None:
        self.tasks.discard(task)
        if task.cancelled():
            return
        if exc := task.exception():
            job.status = "failed"
            job.error = f"Unexpected video worker error: {exc}"

    @staticmethod
    def serialize(job: VideoJob) -> VideoJobResponse:
        return VideoJobResponse(
            id=job.id,
            status=job.status,
            model=job.model,
            result=job.result,
            error=job.error,
            account=job.account,
        )
