import asyncio
import secrets
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Literal, Protocol
from uuid import uuid4

from fastapi import Body, Depends, FastAPI, Header, HTTPException, Request, status
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from core.http_errors import install as install_common_handlers
from core.media import ImageInputError, resolve_image
from core.pool import NoAccountAvailableError

from .client import AdMode, BrowserUnavailableError
from .config import Settings
from .jobs import VideoJobs
from .pool import AccountPool, build_pool


class VideoAsset(BaseModel):
    url: str
    revised_prompt: str | None = None


class VideoRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=4_000)
    mode: AdMode = "text_to_video"
    image: str | None = Field(
        default=None,
        description=(
            "Source product image for image_to_video / showcase_product: a "
            "/files/<name> reference, an http(s) URL, or base64."
        ),
    )
    # Real option sets are unverified - see client.py's module docstring.
    # Sent through as-is; the composer automation (once written) is what
    # actually validates them against the live UI.
    template: str | None = Field(
        default=None, description="A Templates-tab preset, once the real list is known."
    )
    duration: int | None = Field(
        default=None,
        description="Clip duration in seconds. Public docs say Text to Video is a fixed 5s.",
    )
    account: str | None = Field(
        default=None,
        description=(
            "Which TikTok Ads account to spend from, by id from GET /v1/accounts. "
            "Omit to round-robin over every ready account."
        ),
    )

    model_config = {
        "json_schema_extra": {
            "example": {"prompt": "a 25% off summer sale on running shoes", "mode": "text_to_video"}
        }
    }


class VideoJobResponse(BaseModel):
    id: str
    status: Literal["queued", "running", "completed", "failed", "timed_out"]
    prompt: str
    mode: AdMode
    account: str | None = Field(
        default=None, description="The account whose session this job spent."
    )
    text: str | None = None
    assets: list[VideoAsset] = Field(default_factory=list)
    error: str | None = None


class AccountInfo(BaseModel):
    id: str = Field(description="Stable id; pass it as `account` on a request.")
    label: str | None = Field(default=None, description="The Firefox profile this reads.")
    ready: bool = False
    detail: str | None = None


class AccountsResponse(BaseModel):
    accounts: list[AccountInfo] = Field(default_factory=list)


class InspirationCaptureRequest(BaseModel):
    index: int = Field(
        default=0,
        ge=0,
        description=(
            "Which 'Create your own' card to capture, 0-based, in document "
            "order (left to right, top to bottom) - no name or id is exposed "
            "on a card until it is opened, so position is what the operator "
            "reads off the live noVNC view and passes here."
        ),
    )
    account: str | None = Field(
        default=None, description="Which TikTok Ads account to capture from. Omit to use any ready one."
    )


class InspirationCapture(BaseModel):
    category: str | None = None
    note: str | None = None
    clip: VideoAsset | None = None


class TikTokAdsBrowser(Protocol):
    id: str
    start_error: str | None

    async def start(self) -> None: ...

    async def health(self) -> dict[str, Any]: ...

    async def generate_video(
        self,
        prompt: str,
        *,
        mode: AdMode = "text_to_video",
        image: Path | None = None,
        template: str | None = None,
        duration: int | None = None,
    ) -> dict[str, Any]: ...

    async def capture_inspiration(self, index: int = 0) -> dict[str, Any]: ...

    async def close(self) -> None: ...


VIDEO_RESPONSES = {
    422: {"description": "The request body or the supplied image was not usable."},
    503: {"description": "The provider session is unavailable; see /health."},
}


def _serialize_job(job: Any) -> VideoJobResponse:
    return VideoJobResponse(
        id=job.id,
        status=job.status,
        prompt=job.prompt,
        mode=job.mode,
        account=job.account,
        text=job.text,
        assets=[VideoAsset(**asset) for asset in job.assets],
        error=job.error,
    )


def create_app(
    settings: Settings | None = None,
    pool: AccountPool | None = None,
) -> FastAPI:
    settings = settings or Settings()
    settings.output_dir.mkdir(parents=True, exist_ok=True)
    pool = pool if pool is not None else build_pool(settings)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.pool = pool
        app.state.video_jobs = VideoJobs()
        # Accounts are started lazily, the same reasoning as every other
        # multi-account pool here: N accounts must not mean N browsers at
        # boot, and a signed-out one must not take the gateway down.
        try:
            yield
        finally:
            await app.state.video_jobs.close()
            await pool.close()

    app = FastAPI(
        title="Personal TikTok Ads Creative Studio Wrapper",
        version="1.0.0",
        lifespan=lifespan,
        description=(
            "Ad video generation (Text to Video, Image to Video, Showcase "
            "Products) and inspiration/template capture, driven through TikTok "
            "Ads Manager's own Creative Studio in a persistent browser profile. "
            "No official TikTok Ads API is used."
        ),
    )

    async def authenticate(x_api_key: str | None = Header(default=None)) -> None:
        if settings.wrapper_api_key and (
            not x_api_key
            or not secrets.compare_digest(x_api_key, settings.wrapper_api_key)
        ):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid API key"
            )

    def get_pool(request: Request) -> AccountPool:
        return request.app.state.pool

    PoolDep = Annotated[AccountPool, Depends(get_pool)]
    protected = [Depends(authenticate)]

    async def pick(pool: AccountPool, account: str | None) -> TikTokAdsBrowser:
        """The account that will serve this request, or a 404/503 explaining why."""
        try:
            client = await pool.acquire_started(account)
        except KeyError as exc:
            raise HTTPException(
                status_code=404,
                detail=(
                    f"No TikTok Ads account {account!r}. Known accounts: "
                    f"{', '.join(pool.ids) or 'none'}. See GET /v1/accounts."
                ),
            ) from exc
        except NoAccountAvailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return client

    @app.get("/health")
    async def health(pool: PoolDep, deep: bool = False) -> JSONResponse:
        """Readiness. `?deep=1` also recovers every other started account that
        has gone unavailable, not just the primary."""
        states = list(pool.states.values())
        if not states:
            return JSONResponse(
                status_code=503,
                content={"status": "unavailable", "ready": False, "accounts": []},
            )
        try:
            primary = pool.primary()
        except NoAccountAvailableError:
            primary = states[0].client
        report = await (primary.health(deep=True) if deep else primary.health())
        if deep:
            others = [
                state.client
                for state in states
                if state.client is not primary and state.client.state().get("started")
            ]
            await asyncio.gather(
                *(client.health(deep=True) for client in others),
                return_exceptions=True,
            )
        accounts = [state.client.state() for state in states]
        for entry, state in zip(accounts, states, strict=True):
            entry["cooling"] = state.cooling
        report["accounts"] = accounts
        report["ready"] = bool(report.get("ready")) or any(
            entry.get("started") and entry.get("ready") and not entry["cooling"]
            for entry in accounts
        )
        report["status"] = "ok" if report["ready"] else "unavailable"
        return JSONResponse(status_code=200 if report["ready"] else 503, content=report)

    @app.get(
        "/v1/accounts",
        response_model=AccountsResponse,
        dependencies=protected,
        summary="Every signed-in TikTok Ads account",
    )
    async def list_accounts(pool: PoolDep) -> AccountsResponse:
        """Accounts are discovered automatically: every Firefox profile holding
        a signed-in TikTok Ads Manager session is one."""
        accounts = []
        for state in pool.states.values():
            health = await asyncio.to_thread(state.client.state)
            accounts.append(
                AccountInfo(
                    id=state.id,
                    label=getattr(state.client.account, "label", None) or state.id,
                    ready=bool(health.get("ready")) and not state.cooling,
                    detail=state.last_error or health.get("detail"),
                )
            )
        return AccountsResponse(accounts=accounts)

    def save_request_image(image: str | None) -> Path | None:
        if not image:
            return None
        try:
            data, extension = resolve_image(image, settings.output_dir)
        except ImageInputError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        target = settings.output_dir / f"source_{uuid4().hex}{extension}"
        target.write_bytes(data)
        return target

    def get_jobs(request: Request) -> VideoJobs:
        return request.app.state.video_jobs

    VideoJobsDep = Annotated[VideoJobs, Depends(get_jobs)]

    @app.post(
        "/v1/video",
        response_model=VideoJobResponse,
        status_code=202,
        dependencies=protected,
        summary="Generate an ad video (Text to Video / Image to Video / Showcase Products)",
        responses=VIDEO_RESPONSES,
    )
    async def create_video(
        pool: PoolDep,
        jobs: VideoJobsDep,
        body: VideoRequest,
    ) -> VideoJobResponse:
        """Start a Symphony Creative Studio generation and return a job to poll.

        `mode` picks the composer: `text_to_video` (prompt alone), `image_to_video`
        (prompt + `image`), or `showcase_product` (`image` required). Poll
        `GET /v1/video/{job_id}` until `status` is `completed`.
        """
        client = await pick(pool, body.account)
        image = save_request_image(body.image)
        if body.mode == "showcase_product" and image is None:
            raise HTTPException(
                status_code=422, detail="showcase_product requires a source image"
            )
        return _serialize_job(
            jobs.submit(
                client,
                body.prompt,
                mode=body.mode,
                image=image,
                template=body.template,
                duration=body.duration,
                account=client.id,
            )
        )

    @app.get(
        "/v1/video/{job_id}",
        response_model=VideoJobResponse,
        dependencies=protected,
        summary="Poll an ad video generation job",
    )
    async def get_video(job_id: str, jobs: VideoJobsDep) -> VideoJobResponse:
        job = jobs.get(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Video job not found")
        return _serialize_job(job)

    @app.post(
        "/v1/inspiration/capture",
        response_model=InspirationCapture,
        dependencies=protected,
        summary="Capture one template from the inspiration/templates tab, by position",
    )
    async def capture_inspiration(
        pool: PoolDep, body: InspirationCaptureRequest = InspirationCaptureRequest()
    ) -> InspirationCapture:
        """Open the inspiration/templates tab and capture the template card
        at `body.index` - its Industry, Use cases, Description, ready-made
        Prompt, and example clip. Position, not a live-shared page: see
        `TikTokAdsClient.capture_inspiration`'s docstring for why."""
        client = await pick(pool, body.account)
        result = await client.capture_inspiration(body.index)
        return InspirationCapture(**result)

    @app.get("/files/{name}", dependencies=protected)
    async def download(name: str) -> FileResponse:
        output_dir = settings.output_dir.resolve()
        target = (output_dir / name).resolve()
        if not target.is_relative_to(output_dir) or not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        return FileResponse(target)

    install_common_handlers(app)

    @app.exception_handler(BrowserUnavailableError)
    async def browser_unavailable(
        _request: Request, exc: BrowserUnavailableError
    ) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": str(exc)})

    @app.exception_handler(TimeoutError)
    async def upstream_timeout(_request: Request, exc: TimeoutError) -> JSONResponse:
        return JSONResponse(status_code=504, content={"detail": str(exc)})

    @app.exception_handler(NotImplementedError)
    async def not_implemented(
        _request: Request, exc: NotImplementedError
    ) -> JSONResponse:
        return JSONResponse(status_code=501, content={"detail": str(exc)})

    return app


app = create_app()
