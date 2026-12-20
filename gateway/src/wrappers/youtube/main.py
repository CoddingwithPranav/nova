"""YouTube Studio, driven: upload, edit, draft, publish, delete, and read it all back.

Every write is a job (202, then `GET` until it settles) queued per account and
paced like a person (`core.upload_jobs`). Reads are synchronous and come from
Studio's own JSON. Analytics opens the screens Studio shows and keeps every
answer they load - inline as tables, and whole as a file under `/files/`.
"""

from __future__ import annotations

import asyncio
import os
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
    NotBuiltYetError,
    StudioStepError,
    YouTubeStudioClient,
)
from .config import Settings
from .pool import AccountPool, NoAccountAvailableError, build_pool

Visibility = Literal["public", "unlisted", "private", "scheduled"]


class VideoDetails(BaseModel):
    """Every setting Studio's Details and Visibility steps offer. Unset means
    "leave as Studio has it" - on an upload, Studio's own default."""

    title: str | None = Field(default=None, max_length=100)
    description: str | None = Field(default=None, max_length=5000)
    thumbnail: str | None = Field(default=None, description="Custom thumbnail: /files/<name>, URL or base64 (JPEG/PNG, ≤2 MB on YouTube's side).")
    playlists: list[str] | None = Field(default=None, description="Playlist names; one that does not exist is created.")
    made_for_kids: bool | None = Field(default=None, description="Audience. Required by YouTube on a first upload.")
    age_restricted: bool | None = Field(default=None, description="Restrict to viewers over 18.")
    paid_promotion: bool | None = Field(default=None, description="The video includes paid promotion (product placement, sponsorship).")
    altered_content: bool | None = Field(default=None, description="'AI use': AI made or edited realistic content. Yes adds YouTube's label.")
    auto_chapters: bool | None = Field(default=None, description="Allow automatic chapters.")
    auto_places: bool | None = Field(default=None, description="Allow automatic (featured) places.")
    auto_concepts: bool | None = Field(default=None, description="Allow automatic concepts.")
    tags: list[str] | None = Field(default=None, max_length=60)
    language: str | None = Field(default=None, description="Video language as Studio lists it, e.g. 'English', 'Hindi'.")
    caption_certification: str | None = Field(default=None, description="Caption certification label as Studio lists it.")
    recording_date: str | None = Field(default=None, description="ISO date the video was recorded.")
    location: str | None = Field(default=None, description="Video location, as typed into Studio's place search.")
    license: Literal["standard", "creative_commons"] | None = None
    embeddable: bool | None = None
    notify_subscribers: bool | None = Field(default=None, description="Publish to subscriptions feed and notify subscribers.")
    shorts_remixing: Literal["video_and_audio", "audio_only"] | None = None
    category: str | None = Field(default=None, description="Category as Studio lists it, e.g. 'Film & Animation', 'Entertainment'.")
    comments: Literal["on", "paused", "off"] | None = None
    comment_moderation: Literal["none", "basic", "strict", "hold_all"] | None = None
    who_can_comment: str | None = Field(default=None, description="As Studio lists it, e.g. 'Anyone'.")
    comment_sort: Literal["top", "newest"] | None = None
    show_likes: bool | None = Field(default=None, description="Show how many viewers like this video.")
    visibility: Visibility | None = None
    publish_at: str | None = Field(default=None, description="ISO time to publish at; implies visibility 'scheduled'.")
    premiere: bool | None = Field(default=None, description="Set as a Premiere (public or scheduled only).")


class UploadRequest(VideoDetails):
    account: str | None = Field(default=None, description="Gateway account (Firefox profile id); optional when only one is signed in.")
    channel_id: str = Field(pattern=r"^UC[\w-]{22}$", description="The channel to upload to. GET /v1/channels lists them.")
    video: str = Field(min_length=1, description="The file: an http(s) URL (streamed to disk), /files/<name>, or base64 up to 32 MB.")
    title: str = Field(min_length=1, max_length=100)
    made_for_kids: bool = False
    visibility: Visibility = "private"
    draft: bool = Field(default=False, description="Fill every field, then close the dialog: Studio keeps it as a draft.")
    dedupe: bool = Field(
        default=True,
        description="Before uploading, return a video with the same title made on this channel in the last two hours instead of posting it twice.",
    )

    @model_validator(mode="after")
    def _schedule(self) -> UploadRequest:
        if self.visibility == "scheduled" and not self.publish_at:
            raise ValueError("visibility 'scheduled' needs publish_at")
        return self


class EditRequest(VideoDetails):
    account: str | None = None
    channel_id: str = Field(pattern=r"^UC[\w-]{22}$")


class CreateChannelRequest(BaseModel):
    account: str | None = None
    name: str = Field(min_length=1, max_length=100)


class ChannelUpdate(BaseModel):
    account: str | None = None
    name: str | None = Field(default=None, min_length=1, max_length=100, description="Channel name. YouTube allows two changes in 14 days.")
    handle: str | None = Field(default=None, min_length=3, max_length=30, pattern=r"^[\w.-]+$", description="Handle without the @. Two changes in 14 days.")
    description: str | None = Field(default=None, max_length=1000)
    email: str | None = Field(default=None, max_length=254, description="Business contact email")
    banner: str | None = Field(default=None, description="Banner image: /files/<name>, URL or base64 (2048x1152 or more)")
    picture: str | None = Field(default=None, description="Profile picture: /files/<name>, URL or base64 (98x98 or more)")
    watermark: str | None = Field(default=None, description="Video watermark: /files/<name>, URL or base64 (150x150)")


class TestVariant(BaseModel):
    title: str | None = Field(default=None, max_length=100)
    thumbnail: str | None = Field(default=None, description="A new thumbnail for this variant: /files/<name>, URL or base64")


class TestRequest(BaseModel):
    account: str | None = None
    channel_id: str = Field(pattern=r"^UC[\w-]{22}$")
    variants: list[TestVariant] = Field(min_length=2, max_length=3, description='Studio allows 2 or 3 — "Test & compare" has no single-variant mode.')


class ReplyRequest(BaseModel):
    account: str | None = None
    channel_id: str = Field(pattern=r"^UC[\w-]{22}$")
    text: str = Field(min_length=1, max_length=10_000)


class PacingRequest(BaseModel):
    per_channel_per_day: int = Field(ge=1, le=50)
    gap_min_seconds: float = Field(ge=0, le=7200)
    gap_max_seconds: float = Field(ge=0, le=14_400)
    caps: dict[str, int] | None = Field(default=None, description="Per-channel overrides, channel id → posts per day.")


DEDUPE_WINDOW = 2 * 3600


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
        settings.output_dir / "state" / "youtube-writes.json",
        per_day=settings.youtube_per_channel_per_day,
        gap_seconds=(settings.youtube_gap_min_seconds, max(settings.youtube_gap_min_seconds, settings.youtube_gap_max_seconds)),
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
        title="YouTube Studio Wrapper",
        version="1.0.0",
        lifespan=lifespan,
        description=(
            "Upload, edit, draft, schedule, publish and delete videos on every channel a signed-in "
            "Google account manages, through YouTube Studio itself, and read back status, checks, "
            "analytics and comments from Studio's own data."
        ),
    )

    async def authenticate(x_api_key: str | None = Header(default=None)) -> None:
        if settings.wrapper_api_key and (not x_api_key or not secrets.compare_digest(x_api_key, settings.wrapper_api_key)):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid API key")

    protected = [Depends(authenticate)]

    def client_for(account: str | None) -> YouTubeStudioClient:
        if account is None:
            if len(current().ids) == 1:
                account = current().ids[0]
            else:
                raise HTTPException(
                    status_code=422,
                    detail=f"Name an account: several are signed in ({', '.join(current().ids) or 'none'}). See GET /v1/accounts.",
                )
        state = current().states.get(account)
        if state is None:
            raise HTTPException(
                status_code=404,
                detail=f"No YouTube account {account!r}. Known accounts: {', '.join(current().ids) or 'none'}. See GET /v1/accounts.",
            )
        if state.suspended:
            raise HTTPException(status_code=503, detail=f"Account {account} is suspended while a person signs it in.")
        return state.client

    def job_body(job: WriteJob) -> dict[str, Any]:
        return job.as_dict()

    @app.get("/health")
    async def health() -> JSONResponse:
        accounts = [state.client.state() | {"id": key} for key, state in current().states.items()]
        ready = any(not entry.get("signed_out") for entry in accounts) and bool(accounts)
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
            roster.append(
                {
                    "id": key,
                    "email": getattr(state.account, "email", None),
                    "ready": not entry.get("signed_out") and not state.suspended,
                    "usable": not entry.get("signed_out") and not state.suspended,
                    "state": "signed_out" if entry.get("signed_out") else ("busy" if busy else "ready"),
                    "detail": entry.get("detail"),
                }
            )
        return {"accounts": roster, "budget": budget.snapshot(), "jobs": jobs.summary()}

    @app.put("/v1/pacing", dependencies=protected)
    async def pacing(body: PacingRequest) -> dict[str, Any]:
        low, high = sorted((body.gap_min_seconds, body.gap_max_seconds))
        budget.configure(per_day=body.per_channel_per_day, gap_seconds=(low, high), caps=body.caps)
        return budget.snapshot()

    @app.get("/v1/channels", dependencies=protected)
    async def channels(account: str | None = None) -> dict[str, Any]:
        client = client_for(account)
        return {"account": client.id, "channels": await client.channels()}

    @app.post("/v1/channels/create", dependencies=protected)
    async def create_channel(body: CreateChannelRequest) -> dict[str, Any]:
        client = client_for(body.account)
        created = await client.create_channel(body.name)
        return {"account": client.id, **created}

    # -- uploads -----------------------------------------------------------

    @app.post("/v1/uploads", status_code=202, dependencies=protected)
    async def upload(body: UploadRequest) -> dict[str, Any]:
        client = client_for(body.account)
        request = body.model_dump(exclude={"account", "video", "thumbnail", "dedupe"})

        async def run(progress: Any) -> dict[str, Any]:
            if body.dedupe:
                await progress("checking for an earlier copy")
                recent = await client.recent(body.channel_id, limit=15)
                cutoff = time.time() - DEDUPE_WINDOW
                twin = next(
                    (
                        v
                        for v in recent
                        if (v.get("title") or "").strip() == body.title.strip()
                        and (v.get("created_at") or 0) >= cutoff
                        and not v.get("draft")  # a draft never went out: post it again
                    ),
                    None,
                )
                if twin is not None:
                    return {"video_id": twin["video_id"], "video": twin, "warnings": [], "deduplicated": True, "channel_id": body.channel_id, "account": client.id}
            await progress("fetching the video")
            try:
                video = await asyncio.to_thread(
                    resolve_video, body.video, settings.output_dir / "incoming", files_root=settings.output_dir
                )
            except VideoInputError as exc:
                raise StudioStepError("video", str(exc)) from exc
            thumbnail: Path | None = None
            try:
                if body.thumbnail:
                    try:
                        data, extension = await asyncio.to_thread(resolve_image, body.thumbnail, settings.output_dir)
                    except ImageInputError as exc:
                        raise StudioStepError("thumbnail", str(exc)) from exc
                    thumbnail = video.with_name(video.stem + "-thumb" + extension)
                    thumbnail.write_bytes(data)
                result = await client.upload(request, video, thumbnail, progress)
            finally:
                video.unlink(missing_ok=True)
                if thumbnail is not None:
                    thumbnail.unlink(missing_ok=True)
            return {**result, "deduplicated": False, "channel_id": body.channel_id, "account": client.id}

        # A full channel is a 429 here, before anything is fetched or queued.
        return job_body(jobs.submit(kind="upload", account=client.id, target=body.channel_id, run=run, counts=not body.draft))

    @app.get("/v1/uploads/{job_id}", dependencies=protected)
    async def upload_status(job_id: str, wait: float = Query(default=0, ge=0, le=60)) -> dict[str, Any]:
        job = await jobs.wait(job_id, wait) if wait else jobs.get(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail=f"No job {job_id}; the gateway may have restarted.")
        return job_body(job)

    @app.delete("/v1/uploads/{job_id}", dependencies=protected)
    async def cancel_upload(job_id: str) -> dict[str, Any]:
        if not jobs.cancel(job_id):
            raise HTTPException(status_code=409, detail="Only a job that has not started can be cancelled.")
        return {"cancelled": True}

    # -- videos ------------------------------------------------------------

    @app.get("/v1/videos", dependencies=protected)
    async def list_videos(
        channel_id: str = Query(pattern=r"^UC[\w-]{22}$"),
        account: str | None = None,
        ids: str | None = Query(default=None, description="Comma-separated video ids; omit for the most recent."),
        limit: int = Query(default=30, ge=1, le=100),
    ) -> dict[str, Any]:
        client = client_for(account)
        if ids:
            wanted = [v.strip() for v in ids.split(",") if v.strip()]
            found = await client.videos(channel_id, wanted)
            listed = {video["video_id"] for video in found}
            missing = [v for v in wanted if v not in listed]
            return {"videos": found, "missing": missing}
        return {"videos": await client.recent(channel_id, limit=limit), "missing": []}

    @app.get("/v1/videos/{video_id}", dependencies=protected)
    async def get_video(video_id: str, channel_id: str = Query(pattern=r"^UC[\w-]{22}$"), account: str | None = None) -> dict[str, Any]:
        found = await client_for(account).videos(channel_id, [video_id])
        if not found:
            raise HTTPException(status_code=404, detail=f"Channel {channel_id} has no video {video_id} (deleted or never uploaded).")
        return found[0]

    @app.patch("/v1/videos/{video_id}", status_code=202, dependencies=protected)
    async def edit_video(video_id: str, body: EditRequest) -> dict[str, Any]:
        client = client_for(body.account)
        request = body.model_dump(exclude={"account", "thumbnail"}, exclude_none=True)

        async def run(progress: Any) -> dict[str, Any]:
            thumbnail: Path | None = None
            try:
                if body.thumbnail:
                    data, extension = await asyncio.to_thread(resolve_image, body.thumbnail, settings.output_dir)
                    thumbnail = settings.output_dir / "incoming" / f"thumb-{video_id}{extension}"
                    thumbnail.parent.mkdir(parents=True, exist_ok=True)
                    thumbnail.write_bytes(data)
                await progress("editing")
                return {**await client.edit(body.channel_id, video_id, request, thumbnail), "channel_id": body.channel_id}
            finally:
                if thumbnail is not None:
                    thumbnail.unlink(missing_ok=True)

        return job_body(jobs.submit(kind="edit", account=client.id, target=body.channel_id, run=run, counts=False))

    @app.delete("/v1/videos/{video_id}", status_code=202, dependencies=protected)
    async def delete_video(video_id: str, channel_id: str = Query(pattern=r"^UC[\w-]{22}$"), account: str | None = None) -> dict[str, Any]:
        client = client_for(account)

        async def run(progress: Any) -> dict[str, Any]:
            await progress("deleting")
            return {**await client.delete(channel_id, video_id), "channel_id": channel_id}

        return job_body(jobs.submit(kind="delete", account=client.id, target=channel_id, run=run, counts=False))

    @app.get("/v1/jobs/{job_id}", dependencies=protected)
    async def job_status(job_id: str, wait: float = Query(default=0, ge=0, le=60)) -> dict[str, Any]:
        return await upload_status(job_id, wait)

    # -- analytics ---------------------------------------------------------

    @app.get("/v1/videos/{video_id}/analytics", dependencies=protected)
    async def video_analytics(
        video_id: str,
        channel_id: str = Query(pattern=r"^UC[\w-]{22}$"),
        account: str | None = None,
        days: int = Query(default=28, ge=1, le=3650, description="How many days back, ending today."),
    ) -> dict[str, Any]:
        return await client_for(account).video_analytics(channel_id, video_id, days=days)

    @app.get("/v1/channels/{channel_id}/settings", dependencies=protected)
    async def channel_settings(channel_id: str, account: str | None = None) -> dict[str, Any]:
        """Name, handle, description, contact email, banner, picture, links and playlists."""
        return await client_for(account).channel_settings(channel_id)

    @app.patch("/v1/channels/{channel_id}/settings", status_code=202, dependencies=protected)
    async def update_channel(channel_id: str, body: ChannelUpdate) -> dict[str, Any]:
        client = client_for(body.account)
        request = body.model_dump(exclude={"account", "banner", "picture", "watermark"}, exclude_none=True)

        async def run(progress: Any) -> dict[str, Any]:
            files: dict[str, Path] = {}
            try:
                for key in ("banner", "picture", "watermark"):
                    reference = getattr(body, key)
                    if reference:
                        data, extension = await asyncio.to_thread(resolve_image, reference, settings.output_dir)
                        path = settings.output_dir / "incoming" / f"{key}-{channel_id}{extension}"
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(data)
                        files[key] = path
                await progress("updating the channel")
                return await client.update_channel(channel_id, request, files)
            finally:
                for path in files.values():
                    path.unlink(missing_ok=True)

        return job_body(jobs.submit(kind="channel", account=client.id, target=channel_id, run=run, counts=False))

    # -- test & compare, and comments --------------------------------------
    #
    # Routes, pacing and errors are real; driving the Studio screens is not
    # yet (`NotBuiltYetError`, 501) — see `client.py`.

    @app.post("/v1/videos/{video_id}/tests", status_code=202, dependencies=protected)
    async def create_test(video_id: str, body: TestRequest) -> dict[str, Any]:
        client = client_for(body.account)
        variants = [v.model_dump(exclude_none=True) for v in body.variants]

        async def run(progress: Any) -> dict[str, Any]:
            await progress("starting the test")
            return {**await client.create_test(body.channel_id, video_id, variants), "channel_id": body.channel_id}

        return job_body(jobs.submit(kind="test", account=client.id, target=body.channel_id, run=run, counts=False))

    @app.get("/v1/videos/{video_id}/tests/{test_id}", dependencies=protected)
    async def test_status(video_id: str, test_id: str, channel_id: str = Query(pattern=r"^UC[\w-]{22}$"), account: str | None = None) -> dict[str, Any]:
        return await client_for(account).test_status(channel_id, video_id, test_id)

    @app.post("/v1/videos/{video_id}/comments/{comment_id}/reply", status_code=202, dependencies=protected)
    async def reply_comment(video_id: str, comment_id: str, body: ReplyRequest) -> dict[str, Any]:
        client = client_for(body.account)

        async def run(progress: Any) -> dict[str, Any]:
            await progress("replying")
            return {**await client.reply_comment(body.channel_id, video_id, comment_id, body.text), "channel_id": body.channel_id}

        # Like an edit, not an upload: a reply does not spend the channel's
        # per-day upload cap. The per-account gap between writes still
        # serialises it against everything else on this account.
        return job_body(jobs.submit(kind="reply", account=client.id, target=body.channel_id, run=run, counts=False))

    @app.post("/v1/videos/{video_id}/comments/{comment_id}/pin", status_code=202, dependencies=protected)
    async def pin_comment(video_id: str, comment_id: str, channel_id: str = Query(pattern=r"^UC[\w-]{22}$"), account: str | None = None) -> dict[str, Any]:
        client = client_for(account)

        async def run(progress: Any) -> dict[str, Any]:
            await progress("pinning")
            return {**await client.pin_comment(channel_id, video_id, comment_id), "channel_id": channel_id}

        return job_body(jobs.submit(kind="pin", account=client.id, target=channel_id, run=run, counts=False))

    @app.post("/v1/videos/{video_id}/comments/{comment_id}/heart", status_code=202, dependencies=protected)
    async def heart_comment(video_id: str, comment_id: str, channel_id: str = Query(pattern=r"^UC[\w-]{22}$"), account: str | None = None) -> dict[str, Any]:
        client = client_for(account)

        async def run(progress: Any) -> dict[str, Any]:
            await progress("hearting")
            return {**await client.heart_comment(channel_id, video_id, comment_id), "channel_id": channel_id}

        return job_body(jobs.submit(kind="heart", account=client.id, target=channel_id, run=run, counts=False))

    @app.get("/v1/channels/{channel_id}/analytics", dependencies=protected)
    async def channel_analytics(channel_id: str, account: str | None = None, days: int = Query(default=28, ge=1, le=3650)) -> dict[str, Any]:
        return await client_for(account).channel_analytics(channel_id, days=days)

    if os.environ.get("YOUTUBE_DISCOVERY"):

        @app.get("/v1/_discover/screen", dependencies=protected, include_in_schema=False)
        async def discover_screen(channel_id: str, path: str, account: str | None = None) -> dict[str, Any]:
            return await client_for(account).discover_screen(channel_id, path)

        @app.get("/v1/_discover/names", dependencies=protected, include_in_schema=False)
        async def discover_names(channel_id: str, account: str | None = None) -> dict[str, Any]:
            return await client_for(account).discover_names(channel_id)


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

    @app.exception_handler(NotBuiltYetError)
    async def not_built_yet(_request: Request, exc: NotBuiltYetError) -> JSONResponse:
        return JSONResponse(status_code=501, content={"detail": str(exc), "code": "not_implemented"})

    @app.exception_handler(StudioStepError)
    async def step_failed(_request: Request, exc: StudioStepError) -> JSONResponse:
        code = 409 if exc.code == "wrong_channel" else 429 if exc.code == "rate_limited" else 422
        return JSONResponse(status_code=code, content={"detail": str(exc), "code": exc.code, "step": exc.step, "debug": exc.debug})

    @app.exception_handler(NoAccountAvailableError)
    async def no_account(_request: Request, exc: NoAccountAvailableError) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": str(exc), "code": "no_account"})

    @app.exception_handler(TimeoutError)
    async def upstream_timeout(_request: Request, exc: TimeoutError) -> JSONResponse:
        return JSONResponse(status_code=504, content={"detail": str(exc), "code": "timeout"})

    return app


app = create_app()
