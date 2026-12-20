"""Meta Business Suite, driven: post Reels to any managed Page, and read them back.

Every write is a job (202, then `GET` until it settles), queued per account
and paced like a person (`core.upload_jobs`) - Meta restricted the lab's app
once for burst posting, so a Page posts at most a couple of times a day,
minutes apart. Reads come from the GraphQL answers Business Suite's own
screens load.
"""

from __future__ import annotations

import asyncio
import os
import re
import secrets
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, status
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field, model_validator

from core.http_errors import install as install_common_handlers
from core.media import ImageInputError, VideoInputError, resolve_image, resolve_video
from core.upload_jobs import WriteBudget, WriteJob, WriteJobs

from .client import (
    BrowserUnavailableError,
    FacebookSuiteClient,
    NotBuiltYetError,
    SuiteStepError,
)
from .config import Settings
from .pool import AccountPool, NoAccountAvailableError, build_pool

PAGE = r"^\d{6,25}$"
DEDUPE_WINDOW = 2 * 3600


class ReelDetails(BaseModel):
    description: str | None = Field(default=None, max_length=63_206, description="The Reel's caption, hashtags included.")
    title: str | None = Field(default=None, max_length=255, description="Title, where the composer offers one.")
    thumbnail: str | None = Field(default=None, description="Cover image: /files/<name>, URL or base64.")
    ai_label: bool | None = Field(
        default=None,
        description="Asked for an AI label. Business Suite's Reels composer has no such control; Meta labels from its own detection, and the job says so in its warnings.",
    )
    remix: Literal["allow", "audio_only", "off"] | None = Field(default=None, description="Remixing and use of the original audio.")
    audience: Literal["public", "restricted"] | None = Field(default=None, description="Who can see this.")
    share_to_story: bool | None = Field(default=None, description="Also share to the Page's Facebook Story.")
    captions: bool | None = Field(default=None, description="Auto-generated closed captions.")
    embeddable: bool | None = Field(default=None, description="Allow embedding.")
    allow_other_pages: bool | None = Field(default=None, description="Allow other Pages to post (advanced).")
    tracking: bool | None = Field(default=None, description="Tracking (advanced).")
    add_poll: bool | None = None
    schedule_at: str | None = Field(default=None, description="ISO time to publish at instead of now (the profile's time zone applies to the picker).")
    draft: bool = Field(default=False, description="Save as a draft instead of publishing.")


class ReelRequest(ReelDetails):
    account: str | None = Field(default=None, description="Gateway account (Firefox profile id); optional when only one is signed in.")
    page_id: str = Field(pattern=PAGE, description="The Page to post as. GET /v1/pages lists them.")
    video: str = Field(min_length=1, description="An http(s) URL (streamed to disk), /files/<name>, or base64 up to 32 MB.")
    dedupe: bool = Field(default=True, description="Return a Reel with the same caption posted to this Page in the last two hours instead of posting twice.")

    @model_validator(mode="after")
    def _one_of(self) -> ReelRequest:
        if self.draft and self.schedule_at:
            raise ValueError("a Reel is either a draft or scheduled, not both")
        return self


class PacingRequest(BaseModel):
    per_page_per_day: int = Field(ge=1, le=50)
    gap_min_seconds: float = Field(ge=0, le=7200)
    gap_max_seconds: float = Field(ge=0, le=14_400)
    caps: dict[str, int] | None = None


class CreatePageRequest(BaseModel):
    account: str | None = None
    name: str = Field(min_length=1, max_length=75)
    category: str | None = None


class PageProfileUpdate(BaseModel):
    account: str | None = None
    bio: str | None = Field(default=None, max_length=255, description="The Page's bio (Intro). Facebook allows 255 characters.")
    picture: str | None = Field(default=None, description="Profile picture: /files/<name>, URL or base64 (180x180 or more).")
    cover: str | None = Field(default=None, description="Cover photo: /files/<name>, URL or base64 (851x315 or more).")

    @model_validator(mode="after")
    def _something(self) -> PageProfileUpdate:
        if self.bio is None and not self.picture and not self.cover:
            raise ValueError("send a bio, a picture or a cover")
        return self


def create_app(settings: Settings | None = None, pool: AccountPool | None = None) -> FastAPI:
    settings = settings or Settings()
    settings.output_dir.mkdir(parents=True, exist_ok=True)
    # Built on first use, never at import: the gateway imports every wrapper
    # at boot, and discovery reads every Firefox profile on the machine.
    holder: dict[str, AccountPool] = {"pool": pool} if pool is not None else {}

    def current() -> AccountPool:
        if "pool" not in holder:
            holder["pool"] = build_pool(settings)
        return holder["pool"]
    budget = WriteBudget(
        settings.output_dir / "state" / "facebook-writes.json",
        per_day=settings.facebook_per_page_per_day,
        gap_seconds=(settings.facebook_gap_min_seconds, max(settings.facebook_gap_min_seconds, settings.facebook_gap_max_seconds)),
    )
    jobs = WriteJobs(budget)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.pool = current()
        app.state.jobs = jobs
        try:
            yield
        finally:
            await jobs.close()
            await current().close()

    app = FastAPI(
        title="Meta Business Suite Wrapper",
        version="1.0.0",
        lifespan=lifespan,
        description=(
            "Post Reels to every Facebook Page a signed-in person manages - now, scheduled or as a "
            "draft - through Meta Business Suite itself, and read back posts and insights from its own data."
        ),
    )
    app.state.jobs = jobs

    async def authenticate(x_api_key: str | None = Header(default=None)) -> None:
        if settings.wrapper_api_key and (not x_api_key or not secrets.compare_digest(x_api_key, settings.wrapper_api_key)):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid API key")

    protected = [Depends(authenticate)]

    def client_for(account: str | None) -> FacebookSuiteClient:
        if account is None:
            if len(current().ids) == 1:
                account = current().ids[0]
            else:
                raise HTTPException(status_code=422, detail=f"Name an account: several are signed in ({', '.join(current().ids) or 'none'}).")
        state = current().states.get(account)
        if state is None:
            raise HTTPException(status_code=404, detail=f"No Facebook account {account!r}. Known accounts: {', '.join(current().ids) or 'none'}.")
        if state.suspended:
            raise HTTPException(status_code=503, detail=f"Account {account} is suspended while a person signs it in.")
        return state.client

    @app.get("/health")
    async def health() -> JSONResponse:
        accounts = [state.client.state() | {"id": key} for key, state in current().states.items()]
        ready = bool(accounts) and any(not entry.get("signed_out") for entry in accounts)
        return JSONResponse(
            status_code=200 if ready else 503,
            content={"status": "ok" if ready else "unavailable", "ready": ready, "accounts": accounts, "jobs": jobs.summary()},
        )

    @app.get("/v1/accounts", dependencies=protected)
    async def accounts() -> dict[str, Any]:
        report = await current().report()
        for key in ("total_credits", "credits_complete"):
            report.pop(key, None)
        for entry in report["accounts"]:
            entry.pop("credits", None)
            entry.pop("project_url", None)
        return report

    @app.get("/v1/limits", dependencies=protected)
    async def limits() -> dict[str, Any]:
        roster = []
        for key, state in current().states.items():
            entry = state.client.state()
            busy = any(job.account == key and job.status == "running" for job in jobs.jobs.values())
            usable = not entry.get("signed_out") and not state.suspended
            roster.append(
                {
                    "id": key,
                    "ready": usable,
                    "usable": usable,
                    "state": "signed_out" if entry.get("signed_out") else ("busy" if busy else "ready"),
                    "detail": entry.get("detail"),
                }
            )
        return {"accounts": roster, "budget": budget.snapshot(), "jobs": jobs.summary()}

    @app.put("/v1/pacing", dependencies=protected)
    async def pacing(body: PacingRequest) -> dict[str, Any]:
        low, high = sorted((body.gap_min_seconds, body.gap_max_seconds))
        budget.configure(per_day=body.per_page_per_day, gap_seconds=(low, high), caps=body.caps)
        return budget.snapshot()

    @app.get("/v1/pages", dependencies=protected)
    async def pages(account: str | None = None) -> dict[str, Any]:
        client = client_for(account)
        return {"account": client.id, **await client.pages()}

    @app.post("/v1/pages/create", dependencies=protected)
    async def create_page(body: CreatePageRequest) -> dict[str, Any]:
        client = client_for(body.account)
        created = await client.create_page(body.name, body.category)
        return {"account": client.id, **created}

    @app.patch("/v1/pages/{page_id}/profile", status_code=202, dependencies=protected)
    async def update_page_profile(page_id: str, body: PageProfileUpdate) -> dict[str, Any]:
        """Bio, profile picture and cover photo, set on the Page's own profile (a job: 202, then GET /v1/jobs/{id})."""
        if not re.fullmatch(PAGE, page_id):
            raise HTTPException(status_code=422, detail=f"Not a Page id: {page_id!r}")
        client = client_for(body.account)

        async def run(progress: Any) -> dict[str, Any]:
            files: dict[str, Path] = {}
            try:
                for key in ("picture", "cover"):
                    reference = getattr(body, key)
                    if reference:
                        data, extension = await asyncio.to_thread(resolve_image, reference, settings.output_dir)
                        path = settings.output_dir / "incoming" / f"page-{key}-{page_id}{extension}"
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(data)
                        files[key] = path
                await progress("updating the Page profile")
                return await client.update_page_profile(page_id, body.bio, files)
            finally:
                for path in files.values():
                    path.unlink(missing_ok=True)

        return jobs.submit(kind="profile", account=client.id, target=page_id, run=run, counts=False).as_dict()

    # -- writes ------------------------------------------------------------

    @app.post("/v1/reels", status_code=202, dependencies=protected)
    async def post_reel(body: ReelRequest) -> dict[str, Any]:
        client = client_for(body.account)
        request = body.model_dump(exclude={"account", "video", "thumbnail", "dedupe"})

        async def run(progress: Any) -> dict[str, Any]:
            if body.dedupe and body.description:
                await progress("checking for an earlier copy")
                recent = await client.posts(body.page_id, limit=15)
                cutoff = time.time() - DEDUPE_WINDOW
                twin = next(
                    (
                        post
                        for post in recent
                        if (post.get("description") or "").strip() == body.description.strip()
                        and (post.get("created_at") or 0) >= cutoff
                    ),
                    None,
                )
                if twin is not None:
                    return {"post": twin, "post_id": twin.get("post_id"), "warnings": [], "deduplicated": True, "page_id": body.page_id}
            await progress("fetching the video")
            try:
                video = await asyncio.to_thread(resolve_video, body.video, settings.output_dir / "incoming", files_root=settings.output_dir)
            except VideoInputError as exc:
                raise SuiteStepError("video", str(exc)) from exc
            thumbnail: Path | None = None
            try:
                if body.thumbnail:
                    try:
                        data, extension = await asyncio.to_thread(resolve_image, body.thumbnail, settings.output_dir)
                    except ImageInputError as exc:
                        raise SuiteStepError("thumbnail", str(exc)) from exc
                    thumbnail = video.with_name(video.stem + "-cover" + extension)
                    thumbnail.write_bytes(data)
                result = await client.post_reel(request, video, thumbnail, progress)
            finally:
                video.unlink(missing_ok=True)
                if thumbnail is not None:
                    thumbnail.unlink(missing_ok=True)
            return {**result, "deduplicated": False, "page_id": body.page_id, "account": client.id}

        return jobs.submit(kind="upload", account=client.id, target=body.page_id, run=run, counts=not body.draft).as_dict()

    @app.delete("/v1/posts/{post_id}", status_code=202, dependencies=protected)
    async def delete_post(post_id: str, page_id: str = Query(pattern=PAGE), account: str | None = None) -> dict[str, Any]:
        client = client_for(account)

        async def run(progress: Any) -> dict[str, Any]:
            await progress("deleting")
            return {**await client.delete_post(page_id, post_id), "page_id": page_id}

        return jobs.submit(kind="delete", account=client.id, target=page_id, run=run, counts=False).as_dict()

    @app.get("/v1/jobs/{job_id}", dependencies=protected)
    async def job_status(job_id: str, wait: float = Query(default=0, ge=0, le=60)) -> dict[str, Any]:
        job: WriteJob | None = await jobs.wait(job_id, wait) if wait else jobs.get(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail=f"No job {job_id}; the gateway may have restarted.")
        return job.as_dict()

    @app.get("/v1/reels/{job_id}", dependencies=protected)
    async def reel_status(job_id: str, wait: float = Query(default=0, ge=0, le=60)) -> dict[str, Any]:
        return await job_status(job_id, wait)

    @app.delete("/v1/reels/{job_id}", dependencies=protected)
    async def cancel_reel(job_id: str) -> dict[str, Any]:
        if not jobs.cancel(job_id):
            raise HTTPException(status_code=409, detail="Only a job that has not started can be cancelled.")
        return {"cancelled": True}

    # -- reads -------------------------------------------------------------

    @app.get("/v1/posts", dependencies=protected)
    async def list_posts(
        page_id: str = Query(pattern=PAGE),
        account: str | None = None,
        state: Literal["published", "scheduled", "drafts"] = "published",
        limit: int = Query(default=25, ge=1, le=100),
    ) -> dict[str, Any]:
        return {"posts": await client_for(account).posts(page_id, state=state, limit=limit)}

    @app.get("/v1/pages/{page_id}/insights", dependencies=protected)
    async def page_insights(page_id: str, account: str | None = None, days: int = Query(default=28, ge=1, le=365)) -> dict[str, Any]:
        return await client_for(account).insights(page_id, days=days)

    if os.environ.get("FACEBOOK_DISCOVERY"):

        @app.post("/v1/_rehearse", dependencies=protected, include_in_schema=False)
        async def rehearse(body: ReelRequest) -> dict[str, Any]:
            """Walk the composer to its Share step with this video, record it, post nothing."""
            client = client_for(body.account)
            video = await asyncio.to_thread(resolve_video, body.video, settings.output_dir / "incoming", files_root=settings.output_dir)
            try:

                async def progress(_stage: str) -> None:
                    return None

                return await client.post_reel(body.model_dump(exclude={"account", "video"}), video, None, progress, rehearse=True)
            finally:
                video.unlink(missing_ok=True)

        @app.get("/v1/_discover", dependencies=protected, include_in_schema=False)
        async def discover(page_id: str, screen: str, account: str | None = None) -> dict[str, Any]:
            return await client_for(account).discover(page_id, screen)

    @app.get("/files/{name:path}", dependencies=protected)
    async def download(name: str) -> FileResponse:
        output_dir = settings.output_dir.resolve()
        target = (output_dir / name).resolve()
        if not target.is_relative_to(output_dir) or not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        return FileResponse(target)

    install_common_handlers(app)

    @app.exception_handler(BrowserUnavailableError)
    async def browser_unavailable(_request: Request, exc: BrowserUnavailableError) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": str(exc), "code": "browser"})

    @app.exception_handler(SuiteStepError)
    async def step_failed(_request: Request, exc: SuiteStepError) -> JSONResponse:
        code = 409 if exc.code == "wrong_channel" else 429 if exc.code == "rate_limited" else 422
        return JSONResponse(status_code=code, content={"detail": str(exc), "code": exc.code, "step": exc.step, "debug": exc.debug})

    @app.exception_handler(NoAccountAvailableError)
    async def no_account(_request: Request, exc: NoAccountAvailableError) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": str(exc), "code": "no_account"})

    @app.exception_handler(NotBuiltYetError)
    async def not_built_yet(_request: Request, exc: NotBuiltYetError) -> JSONResponse:
        return JSONResponse(status_code=501, content={"detail": str(exc), "code": "not_implemented"})

    return app


app = create_app()
