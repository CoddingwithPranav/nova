import secrets
import time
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
from core.pool import AccountPool

from .client import BrowserUnavailableError, QwenClient
from .config import Settings
from .jobs import VideoJobs


class Link(BaseModel):
    text: str
    href: str


class ImageAsset(BaseModel):
    url: str
    revised_prompt: str | None = None


class ImageRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=32_000)
    model: str | None = None
    n: int = Field(default=1, ge=1, le=4)
    size: str | None = None
    quality: str = "auto"

    model_config = {
        "json_schema_extra": {"example": {"prompt": "a red cube on a white table"}}
    }


class ImageResponse(BaseModel):
    model: str
    created: int | None = None
    data: list[ImageAsset]
    usage: dict[str, Any] | None = None


class VideoRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=32_000)
    image: str | None = Field(
        default=None,
        description=(
            "Optional source image to animate: a /files/<name> reference from an "
            "earlier generation, an http(s) URL, or base64 (data: URI accepted)."
        ),
    )

    model_config = {
        "json_schema_extra": {
            "example": {"prompt": "a golden retriever puppy running across a sunny lawn"}
        }
    }


class VideoJobResponse(BaseModel):
    id: str
    status: Literal["queued", "running", "completed", "failed", "timed_out"]
    prompt: str
    text: str | None = None
    assets: list[ImageAsset] = Field(default_factory=list)
    error: str | None = None


class SearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=32_000)

    model_config = {
        "json_schema_extra": {"example": {"query": "latest stable Linux kernel version"}}
    }


class SearchResponse(BaseModel):
    query: str
    answer: str
    links: list[Link] = Field(default_factory=list)


class ConversationItem(BaseModel):
    index: int
    text: str


class QwenBrowser(Protocol):
    id: str
    start_error: str | None

    async def start(self) -> None: ...

    async def health(self) -> dict[str, Any]: ...

    async def ask(
        self,
        message: str,
        *,
        mode: str = "chat",
        image: Path | None = None,
    ) -> dict[str, Any]: ...

    async def generate_video(
        self, prompt: str, image: Path | None = None
    ) -> dict[str, Any]: ...

    async def close(self) -> None: ...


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


def _serialize_job(job: Any) -> "VideoJobResponse":
    return VideoJobResponse(
        id=job.id,
        status=job.status,
        prompt=job.prompt,
        text=job.text,
        assets=[ImageAsset(**asset) for asset in job.assets],
        error=job.error,
    )


def create_app(
    settings: Settings | None = None,
    browser: QwenBrowser | None = None,
) -> FastAPI:
    settings = settings or Settings()
    settings.output_dir.mkdir(parents=True, exist_ok=True)
    browser = browser or QwenClient(
        profile_dir=settings.qwen_profile_dir,
        output_dir=settings.output_dir,
        headless=settings.qwen_headless,
        locale=settings.qwen_locale,
        timeout=settings.qwen_request_timeout,
        video_timeout=settings.qwen_video_timeout,
        max_concurrent=settings.qwen_max_concurrent,
        deep_probe_interval=settings.qwen_deep_probe_interval,
    )
    # One Firefox session, so a pool of one - which still buys the shared
    # concurrency slots, the queue deadline and the retry after a browser crash.
    pool = AccountPool.of(
        [browser],
        pacing=(0, 0),
        max_concurrent=settings.qwen_max_concurrent,
        queue_wait=settings.qwen_max_queue_wait,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.browser = browser
        # For the gateway's admin routes, which speak to every provider through
        # its pool (suspending an account while a person signs into it).
        app.state.pool = pool
        app.state.video_jobs = VideoJobs(browser)
        # A missing session must not take the gateway down; /health reports why.
        try:
            await browser.start()
        except BrowserUnavailableError:
            pass
        try:
            yield
        finally:
            await app.state.video_jobs.close()
            await browser.close()

    app = FastAPI(
        title="Personal Qwen Web Wrapper",
        version="1.0.0",
        lifespan=lifespan,
        description=(
            "Image generation, video and web search driven through the Qwen consumer "
            "web app in a persistent browser profile. No official OpenAI API or key is used."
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

    def get_browser(request: Request) -> QwenBrowser:
        return request.app.state.browser

    BrowserDep = Annotated[QwenBrowser, Depends(get_browser)]
    protected = [Depends(authenticate)]

    @app.get("/health")
    async def health(client: BrowserDep, deep: bool = False) -> JSONResponse:
        """Readiness. `?deep=1` (the keep-alive) also loads chat.qwen.ai in a
        throwaway tab, at most every QWEN_DEEP_PROBE_INTERVAL seconds."""
        report = await (client.health(deep=True) if deep else client.health())
        return JSONResponse(
            status_code=200 if report.get("ready") else 503, content=report
        )

    def save_request_image(image: str | None) -> Path | None:
        """Materialise an image reference as a file for the browser to upload."""
        if not image:
            return None
        try:
            data, extension = resolve_image(image, settings.output_dir)
        except ImageInputError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        # Kept beside the other assets so the upload has a stable path on disk.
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
        summary="Generate a video (text-to-video or image-to-video)",
        responses=VIDEO_RESPONSES,
    )
    async def create_video(
        client: BrowserDep,
        jobs: VideoJobsDep,
        body: Annotated[VideoRequest, Body(openapi_examples=VIDEO_EXAMPLES)],
    ) -> VideoJobResponse:
        """Start a Qwen (Wan) video generation and return a job to poll.

        Generation takes minutes, so this returns **202** immediately with a job
        id; poll `GET /v1/video/{job_id}` until `status` is `completed` and read
        the saved clip from `assets`.

        Supply `image` to animate an existing picture instead of generating one
        from the prompt alone. It accepts a `/files/<name>` reference from an
        earlier image generation, an http(s) URL, or base64 (a `data:` prefix is
        optional); the prompt then describes the motion to apply.
        """
        # Fail now rather than handing back a job id that can never run.
        await client.start()
        image = save_request_image(body.image)
        return _serialize_job(jobs.submit(body.prompt, image))

    @app.get(
        "/v1/video/{job_id}",
        response_model=VideoJobResponse,
        dependencies=protected,
        summary="Poll a video generation job",
    )
    async def get_video(job_id: str, jobs: VideoJobsDep) -> VideoJobResponse:
        """Poll a video job.

        `status` moves `queued` -> `running` -> `completed`, or `failed` /
        `timed_out` with the reason in `error`. On success `assets` holds the
        saved `/files/...` clip.
        """
        job = jobs.get(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Video job not found")
        return _serialize_job(job)

    @app.post(
        "/v1/images/generations",
        response_model=ImageResponse,
        dependencies=protected,
    )
    async def generate_image(body: ImageRequest, client: BrowserDep) -> ImageResponse:
        result = await client.ask(body.prompt, mode="image")
        if not result.get("images"):
            raise HTTPException(
                status_code=422,
                detail=(
                    "Qwen did not return a generated image. Image generation needs "
                    "the account's image tool and remaining quota. Qwen replied: "
                    f"{result.get('text') or 'no text'}"
                ),
            )
        return ImageResponse(
            model=body.model or "qwen-web-image",
            created=int(time.time()),
            data=[ImageAsset(**image) for image in result["images"]],
        )

    @app.post("/v1/search", response_model=SearchResponse, dependencies=protected)
    async def search(body: SearchRequest) -> SearchResponse:
        result = await pool.run(lambda browser: browser.ask(body.query, mode="search"))
        return SearchResponse(
            query=body.query,
            answer=result["text"],
            links=[Link(**link) for link in result.get("links", [])],
        )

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

    return app


app = create_app()
