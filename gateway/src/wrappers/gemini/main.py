import asyncio
import os
import secrets
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated, Any

from fastapi import Body, Depends, FastAPI, Header, HTTPException, Request, status
from fastapi.responses import FileResponse, JSONResponse, Response
from gemini_webapi.exceptions import (
    APIError,
    AuthError,
    GeminiError,
    ModelInvalidError,
    TemporarilyBlockedError,
    UsageLimitExceededError,
)

from core.firefox import health_wait
from core.google_session import keeper
from core.http_errors import install as install_common_handlers
from core.media import ImageInputError, VideoInputError, resolve_image, resolve_video

from .config import Settings
from .heartbeat import recovery_timeout_detail, respond_past_proxy_timeout
from .pool import AccountPool, NoAccountAvailableError, build_pool
from .research import ResearchJobs
from .schemas import (
    AnalyzeMediaRequest,
    GenerationResponse,
    ImagePromptRequest,
    ModelInfo,
    MusicRequest,
    PromptRequest,
    ResearchJobResponse,
    ResearchRequest,
    VideoJobResponse,
    VideoPromptRequest,
)
from .service import GeminiService, MediaNotReturnedError
from .session import GeminiSessionManager, SessionUnavailableError
from .video_jobs import VideoJobs

VIDEO_EXAMPLES = {
    "text_to_video": {
        "summary": "Text to video",
        "description": "Generate a clip from a prompt alone.",
        "value": {"prompt": "a golden retriever puppy running across a sunny lawn"},
    },
    "image_to_video_from_files": {
        "summary": "Image to video (generated asset)",
        "description": (
            "Animate an image this gateway already produced. Any `/files/<name>` "
            "returned by an image route can be chained straight in."
        ),
        "value": {
            "prompt": "gently pan across the scene",
            "image": "/files/0046b9c32dce4de5bbc32ac7c72ea965.png",
        },
    },
    "image_to_video_from_url": {
        "summary": "Image to video (URL)",
        "description": "Animate an image fetched from an http(s) URL.",
        "value": {
            "prompt": "slow zoom in",
            "image": "https://example.com/photo.jpg",
        },
    },
    "image_to_video_from_base64": {
        "summary": "Image to video (base64)",
        "description": "Animate an inline image; a `data:` prefix is optional.",
        "value": {
            "prompt": "add drifting clouds",
            "image": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg...",
        },
    },
}

VIDEO_RESPONSES = {
    422: {"description": "The request body or the supplied image was not usable."},
    503: {"description": "The provider session is unavailable; see /health."},
}


# `recovery_timeout_detail` lives in `heartbeat.py`, which also holds the fix
# for a generation that outlives a public gateway's proxy read timeout (see
# that module's docstring).


def note_capability(pool: AccountPool, account_id: str, kind: str, exc: BaseException) -> None:
    """Mark the account when Gemini says its tool for `kind` did not run.

    "Did not invoke its image generation tool … requires a signed-in 18+
    account" is about the account, never the prompt, and only a person can
    fix it — so it is kept on the account for the lab to show, not left in
    `last_error` for the next request to overwrite.
    """
    if isinstance(exc, MediaNotReturnedError) and f"did not invoke its {kind} generation tool" in str(exc):
        pool.mark_missing(account_id, kind, str(exc))


def create_app(settings: Settings | None = None, pool: AccountPool | None = None) -> FastAPI:
    settings = settings or Settings()
    pool = pool if pool is not None else build_pool(settings)
    settings.output_dir.mkdir(parents=True, exist_ok=True)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        settings.gemini_cookie_path.mkdir(parents=True, exist_ok=True)
        os.environ["GEMINI_COOKIE_PATH"] = str(settings.gemini_cookie_path.resolve())
        # A missing browser session must not take the wrapper (or the gateway that
        # mounts it) down: the app starts degraded and /health reports why.
        app.state.pool = pool
        # The account text routes use. Started eagerly because /health and the
        # first chat both want it; the rest start lazily on first use, so N
        # accounts is not N sessions at boot.
        primary = pool.primary()
        await primary.start()
        app.state.session = primary.session
        app.state.service = primary
        app.state.video_jobs = VideoJobs(primary)
        app.state.research = ResearchJobs(primary.session)
        try:
            yield
        finally:
            await app.state.video_jobs.close()
            await app.state.research.close()
            await pool.close()
            await keeper.stop()

    app = FastAPI(
        title="Personal Gemini Account Wrapper",
        version="0.1.0",
        lifespan=lifespan,
    )

    async def require_api_key(x_api_key: str | None = Header(default=None)) -> None:
        expected = settings.wrapper_api_key
        if expected and (not x_api_key or not secrets.compare_digest(x_api_key, expected)):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid API key")

    def service(request: Request) -> GeminiService:
        """The primary account: text generation does not rotate."""
        return request.app.state.pool.primary()

    def get_pool(request: Request) -> AccountPool:
        return request.app.state.pool

    async def pick(pool: AccountPool, account: str | None) -> GeminiService:
        """The account a *generation* route should spend.

        Rotation is what multi-account is for here: image, video, music and deep
        research are the quota-bound routes. A named account is used as given.
        """
        try:
            chosen = await pool.acquire_started(account)
        except KeyError as exc:
            raise HTTPException(
                status_code=404,
                detail=(
                    f"No Gemini account {account!r}. Known accounts: "
                    f"{', '.join(pool.ids) or 'none'}. See GET /v1/accounts."
                ),
            ) from exc
        except NoAccountAvailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return chosen

    def research_jobs(request: Request) -> ResearchJobs:
        return request.app.state.research

    def video_jobs(request: Request) -> VideoJobs:
        return request.app.state.video_jobs

    def resolve_request_image(image: str | None) -> bytes | None:
        """Turn an optional image reference into bytes for image-to-video."""
        if not image:
            return None
        try:
            data, _ = resolve_image(image, settings.output_dir)
        except ImageInputError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return data

    protected = [Depends(require_api_key)]

    @app.exception_handler(SessionUnavailableError)
    async def session_error(_request: Request, exc: SessionUnavailableError) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": str(exc)})

    @app.exception_handler(MediaNotReturnedError)
    async def media_error(_request: Request, exc: MediaNotReturnedError) -> JSONResponse:
        return JSONResponse(status_code=422, content={"detail": str(exc)})

    @app.exception_handler(AuthError)
    async def auth_error(_request: Request, exc: AuthError) -> JSONResponse:
        return JSONResponse(status_code=401, content={"detail": str(exc)})

    @app.exception_handler(ModelInvalidError)
    async def model_error(_request: Request, exc: ModelInvalidError) -> JSONResponse:
        return JSONResponse(status_code=400, content={"detail": str(exc)})

    @app.exception_handler(UsageLimitExceededError)
    async def quota_error(_request: Request, exc: UsageLimitExceededError) -> JSONResponse:
        return JSONResponse(status_code=429, content={"detail": str(exc)})

    @app.exception_handler(TemporarilyBlockedError)
    async def blocked_error(_request: Request, exc: TemporarilyBlockedError) -> JSONResponse:
        return JSONResponse(status_code=429, content={"detail": str(exc)})

    install_common_handlers(app)

    @app.exception_handler(TimeoutError)
    async def timed_out(_request: Request, exc: TimeoutError) -> JSONResponse:
        # A media download or video generation outran its own deadline.
        return JSONResponse(
            status_code=504,
            content={"detail": str(exc) or "Gemini did not finish in time."},
        )

    async def upstream_error(_request: Request, exc: Exception) -> JSONResponse:
        if detail := recovery_timeout_detail(exc):
            return JSONResponse(status_code=504, content={"detail": detail})
        return JSONResponse(status_code=502, content={"detail": str(exc)})

    app.add_exception_handler(GeminiError, upstream_error)
    app.add_exception_handler(APIError, upstream_error)

    GeminiServiceDep = Annotated[GeminiService, Depends(service)]
    PoolDep = Annotated[AccountPool, Depends(get_pool)]
    ResearchJobsDep = Annotated[ResearchJobs, Depends(research_jobs)]
    VideoJobsDep = Annotated[VideoJobs, Depends(video_jobs)]

    @app.get("/health")
    async def health(request: Request, deep: bool = False) -> JSONResponse:
        """Readiness, recovering in-band.

        `?deep=1` is the keep-alive's call: it also recovers every *other*
        started account that has gone unavailable, not just the primary. Cookie
        rotation itself stays with `core.google_session.keeper`, the one party
        allowed to rotate a Google login.
        """
        pool: AccountPool = request.app.state.pool
        states = list(pool.states.values())
        try:
            primary = pool.primary()
        except NoAccountAvailableError:
            primary = states[0].client
        session: GeminiSessionManager = primary.session
        if not session.available:
            # Recover in-band: a closed Firefox is the usual cause, so open it and
            # wait a *bounded* moment. The full warm-up timeout would hang the
            # endpoint, so a second call picks up anything slower than this.
            await session.refresh(wait=health_wait())
        if deep:
            stale = [
                state.client.session
                for state in states
                if state.client is not primary
                and state.client.session.client is not None
                and not state.client.session.available
            ]
            await asyncio.gather(
                *(other.refresh(wait=health_wait()) for other in stale),
                return_exceptions=True,
            )
        report = session.health()
        accounts = []
        for state in states:
            entry = state.client.state()
            entry["cooling"] = state.cooling
            entry["active"] = state.active
            accounts.append(entry)
        report["accounts"] = accounts
        ready = session.available or any(
            entry.get("started") and entry.get("ready") and not entry["cooling"]
            for entry in accounts
        )
        report["ready"] = ready
        report["signed_out"] = all(entry.get("signed_out") for entry in accounts)
        return JSONResponse(status_code=200 if ready else 503, content=report)

    @app.get("/v1/accounts", dependencies=protected)
    async def accounts(pool: PoolDep) -> dict[str, Any]:
        """Every Google account this wrapper found, and which routes rotate.

        Accounts are discovered automatically: any Firefox profile holding a
        signed-in Google session is one, so adding another is a sign-in rather
        than a config change. Image, video, music and deep research rotate over
        them; plain text generation pins to the first.
        """
        report = await pool.report()
        report.pop("total_credits", None)
        report.pop("credits_complete", None)
        for entry in report["accounts"]:
            entry.pop("credits", None)
            entry.pop("project_url", None)
        report["rotates"] = ["/v1/image", "/v1/video", "/v1/music", "/v1/research"]
        report["primary"] = pool.primary().id
        return report

    @app.get("/v1/models", response_model=list[ModelInfo], dependencies=protected)
    async def models(gemini: GeminiServiceDep) -> list[ModelInfo]:
        return gemini.list_models()

    @app.post("/v1/generate", response_model=GenerationResponse, dependencies=protected)
    async def generate(body: PromptRequest, pool: PoolDep) -> Response:
        """Plain text generation.

        Text is not quota-bound the way image, video and music are, so it does
        not rotate: the primary account serves it, and another is used only when
        the primary's slots are all busy (`MAX_CONCURRENT_REQUESTS`) or it fails
        - once, and never for a caller error. Signed-out accounts are skipped.

        A generation still running after `GEMINI_STREAM_GRACE_SECONDS` switches
        to a heartbeat-streamed response so a gateway in front of this wrapper
        cannot time the connection out before Gemini answers.
        """

        async def ask(gemini: GeminiService) -> GenerationResponse:
            try:
                result = await gemini.generate(body.prompt, body.model)
            except ModelInvalidError as exc:
                # The caller's choice of model, not the account's fault: no retry.
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            return result.model_copy(update={"account": gemini.id})

        async def op() -> GenerationResponse:
            try:
                return await pool.run(ask, account_id=body.account)
            except KeyError as exc:
                raise HTTPException(
                    status_code=404,
                    detail=(
                        f"No Gemini account {body.account!r}. Known accounts: "
                        f"{', '.join(pool.ids) or 'none'}. See GET /v1/accounts."
                    ),
                ) from exc

        return await respond_past_proxy_timeout(
            op,
            lambda result: result.model_dump(mode="json"),
            grace=settings.gemini_stream_grace_seconds,
            interval=settings.gemini_heartbeat_interval_seconds,
        )

    @app.post(
        "/v1/video",
        response_model=VideoJobResponse,
        status_code=202,
        dependencies=protected,
        summary="Generate a video (text-to-video or image-to-video)",
        responses=VIDEO_RESPONSES,
    )
    async def video(
        jobs: VideoJobsDep,
        pool: PoolDep,
        body: Annotated[VideoPromptRequest, Body(openapi_examples=VIDEO_EXAMPLES)],
    ) -> VideoJobResponse:
        """Start a Veo video generation and return a job to poll.

        Generation takes minutes, so this returns **202** immediately with a job
        id; poll `GET /v1/video/{job_id}` until `status` is `completed` and read
        the saved clip from `result.assets`.

        Supply `image` to animate an existing picture instead of generating one
        from the prompt alone. It accepts a `/files/<name>` reference from an
        earlier image generation, an http(s) URL, or base64 (a `data:` prefix is
        optional); the prompt then describes the motion to apply.
        """
        gemini = await pick(pool, body.account)
        # Fail the request outright rather than handing back a 202 for a job that
        # cannot run; the other routes surface this through their first client use.
        gemini.session.require_client()
        image = resolve_request_image(body.image)
        return jobs.serialize(
            jobs.submit(body.prompt, body.model, image, service=gemini)
        )

    @app.get(
        "/v1/video/{job_id}",
        response_model=VideoJobResponse,
        dependencies=protected,
        summary="Poll a video generation job",
    )
    async def get_video(job_id: str, jobs: VideoJobsDep) -> VideoJobResponse:
        """Poll a video job.

        `status` moves `queued` -> `running` -> `completed`, or `failed` /
        `timed_out` with the reason in `error`. On success `result.assets` holds
        the saved `/files/...` clip (and its thumbnail).
        """
        job = jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Video job not found")
        return jobs.serialize(job)

    @app.post("/v1/image", response_model=GenerationResponse, dependencies=protected)
    async def image(body: ImagePromptRequest, pool: PoolDep) -> GenerationResponse:
        """Draw the prompt - or, with `image`, edit that picture as the prompt says."""
        source = resolve_request_image(body.image)
        references = [ref for ref in (resolve_request_image(r) for r in body.references or []) if ref]
        gemini = await pick(pool, body.account)
        try:
            result = await gemini.generate_image(
                body.prompt, body.model, image=source,
                **({"references": references} if references else {}),
            )
        except Exception as exc:
            pool.note_failure(gemini.id, exc)
            note_capability(pool, gemini.id, "image", exc)
            raise
        pool.mark_capable(gemini.id, "image")
        return result.model_copy(update={"account": gemini.id})

    @app.post(
        "/v1/analyze",
        response_model=GenerationResponse,
        dependencies=protected,
        summary="Ask Gemini to describe or answer questions about an attached video or image",
    )
    async def analyze(body: AnalyzeMediaRequest, pool: PoolDep) -> Response:
        """Read a video or image and answer `prompt` about it in `response.text`.

        Not a generation route — nothing here returns media. `video` wins if
        both `video` and `image` are given. A large or URL-sourced video is
        streamed straight to disk (`resolve_video`) rather than held in
        memory; it is deleted once Gemini has read it, whatever happens.
        Past `GEMINI_STREAM_GRACE_SECONDS` this switches to a
        heartbeat-streamed response, the same as every other route that can
        run long.
        """
        if not body.video and not body.image:
            raise HTTPException(status_code=422, detail='Supply "video" or "image" to analyze.')
        gemini = await pick(pool, body.account)

        video_path = None
        if body.video:
            try:
                video_path = await asyncio.to_thread(
                    resolve_video, body.video, settings.output_dir / "incoming", files_root=settings.output_dir
                )
            except VideoInputError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        image = None if video_path else resolve_request_image(body.image)

        async def op() -> GenerationResponse:
            try:
                result = await gemini.analyze_media(body.prompt, body.model, video_path=video_path, image=image)
            except Exception as exc:
                pool.note_failure(gemini.id, exc)
                note_capability(pool, gemini.id, "analyze", exc)
                raise
            pool.mark_capable(gemini.id, "analyze")
            return result.model_copy(update={"account": gemini.id})

        try:
            return await respond_past_proxy_timeout(
                op,
                lambda result: result.model_dump(mode="json"),
                grace=settings.gemini_stream_grace_seconds,
                interval=settings.gemini_heartbeat_interval_seconds,
            )
        finally:
            if video_path is not None:
                video_path.unlink(missing_ok=True)

    @app.post(
        "/v1/music",
        response_model=GenerationResponse,
        dependencies=protected,
        summary="Generate a music track",
    )
    async def music(body: MusicRequest, pool: PoolDep) -> Response:
        """Generate a track with Gemini's music tool.

        `pro` (the default) asks Gemini Pro for a full-length ~2 minute track;
        turning it off returns the short ~30 second clip. A long track can take
        several minutes - raise `GEMINI_WATCHDOG_TIMEOUT` if generation outlives
        it. Past `GEMINI_STREAM_GRACE_SECONDS` this switches to a
        heartbeat-streamed response so a gateway in front of this wrapper
        cannot time the connection out before Gemini answers.
        """
        gemini = await pick(pool, body.account)

        async def op() -> GenerationResponse:
            try:
                result = await gemini.generate_music(
                    body.prompt, body.model, body.download_type, body.pro
                )
            except Exception as exc:
                pool.note_failure(gemini.id, exc)
                note_capability(pool, gemini.id, "music", exc)
                raise
            pool.mark_capable(gemini.id, "music")
            return result.model_copy(update={"account": gemini.id})

        return await respond_past_proxy_timeout(
            op,
            lambda result: result.model_dump(mode="json"),
            grace=settings.gemini_stream_grace_seconds,
            interval=settings.gemini_heartbeat_interval_seconds,
        )

    @app.post(
        "/v1/research",
        response_model=ResearchJobResponse,
        status_code=202,
        dependencies=protected,
    )
    async def start_research(
        body: ResearchRequest, jobs: ResearchJobsDep, pool: PoolDep
    ) -> ResearchJobResponse:
        gemini = await pick(pool, body.account)
        model = gemini.select_model(body.model, preferred="pro")
        job = jobs.submit(
            body.prompt, model, body.poll_interval, body.timeout, session=gemini.session
        )
        return jobs.serialize(job)

    @app.get(
        "/v1/research/{job_id}",
        response_model=ResearchJobResponse,
        dependencies=protected,
    )
    async def get_research(job_id: str, jobs: ResearchJobsDep) -> ResearchJobResponse:
        job = jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Research job not found")
        return jobs.serialize(job)

    @app.get("/files/{file_path:path}", dependencies=protected)
    async def download(file_path: str) -> FileResponse:
        output_dir = settings.output_dir.resolve()
        target = (output_dir / file_path).resolve()
        if not target.is_relative_to(output_dir) or not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        return FileResponse(target)

    return app


app = create_app()
