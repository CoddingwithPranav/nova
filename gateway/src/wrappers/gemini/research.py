import asyncio
import uuid
from dataclasses import dataclass, field
from typing import Literal

from gemini_webapi import GeminiClient
from gemini_webapi.exceptions import APIError, GeminiError

from .schemas import ResearchJobResponse
from .session import GeminiSessionManager, SessionUnavailableError

ResearchStatus = Literal["queued", "running", "completed", "failed", "timed_out"]


@dataclass
class ResearchJob:
    id: str
    status: ResearchStatus = "queued"
    model: str | None = None
    title: str | None = None
    eta: str | None = None
    report: str | None = None
    sources: list[dict[str, str | int | None]] = field(default_factory=list)
    error: str | None = None
    # Which account is spending the quota; deep research is one of the routes
    # that rotates, so the caller has to be told.
    account: str | None = None


class ResearchJobs:
    def __init__(self, session: GeminiSessionManager):
        self.session = session
        self.jobs: dict[str, ResearchJob] = {}
        self.tasks: set[asyncio.Task[None]] = set()

    @property
    def client(self) -> GeminiClient:
        """The live client. Re-read every time so a session refresh is picked up."""
        return self.session.require_client()

    def submit(
        self,
        prompt: str,
        model: str | None,
        poll_interval: float,
        timeout: float,
        session: "GeminiSessionManager | None" = None,
    ) -> ResearchJob:
        worker = session if session is not None else self.session
        job = ResearchJob(
            id=str(uuid.uuid4()),
            model=model,
            account=worker.account.id if worker.account else None,
        )
        self.jobs[job.id] = job
        task = asyncio.create_task(
            self._run(job, prompt, model, poll_interval, timeout, worker),
            name=f"deep-research-{job.id}",
        )
        self.tasks.add(task)
        task.add_done_callback(lambda completed: self._task_done(job, completed))
        return job

    def get(self, job_id: str) -> ResearchJob | None:
        return self.jobs.get(job_id)

    async def close(self) -> None:
        for task in self.tasks:
            task.cancel()
        if self.tasks:
            await asyncio.gather(*self.tasks, return_exceptions=True)

    async def _run(
        self,
        job: ResearchJob,
        prompt: str,
        model: str | None,
        poll_interval: float,
        timeout: float,
        session: "GeminiSessionManager | None" = None,
    ) -> None:
        job.status = "running"
        client = (session or self.session).require_client()
        try:
            chat = client.start_chat(model=model)
            plan = await client.create_deep_research_plan(prompt, chat=chat)
            job.title = plan.title
            job.eta = plan.eta_text
            await client.start_deep_research(plan, chat=chat)
            result = await client.wait_for_deep_research(
                plan, poll_interval=poll_interval, timeout=timeout
            )
            if not result.done:
                job.status = "timed_out"
                job.error = (
                    "Polling timed out. Gemini may still be running the report server-side."
                )
                return

            job.status = "completed"
            job.report = result.document.markdown if result.document else result.text
            if result.document:
                job.sources = [
                    {
                        "id": source.id,
                        "title": source.title,
                        "url": source.url,
                    }
                    for source in result.document.sources
                ]
        except asyncio.CancelledError:
            raise
        except (GeminiError, APIError, SessionUnavailableError) as exc:
            job.status = "failed"
            job.error = str(exc)

    def _task_done(self, job: ResearchJob, task: asyncio.Task[None]) -> None:
        self.tasks.discard(task)
        if task.cancelled():
            return
        if exc := task.exception():
            job.status = "failed"
            job.error = f"Unexpected research worker error: {exc}"

    @staticmethod
    def serialize(job: ResearchJob) -> ResearchJobResponse:
        return ResearchJobResponse(
            id=job.id,
            status=job.status,
            model=job.model,
            title=job.title,
            eta=job.eta,
            report=job.report,
            sources=job.sources,
            error=job.error,
            account=job.account,
        )
