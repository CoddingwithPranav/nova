import secrets
import time
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Literal, Protocol
from uuid import uuid4

from fastapi import Body, Depends, FastAPI, Header, HTTPException, Request, status
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field, model_validator

from core.google_session import keeper
from core.http_errors import install as install_common_handlers
from core.identity import read_identity
from core.media import ImageInputError, resolve_image

from .budget import VideoBudget
from .client import BrowserUnavailableError, WrongMediaKindError
from .config import Settings
from .jobs import VideoJobs
from .pool import AccountPool, NoAccountAvailableError, build_pool

VIDEO_EXAMPLES = {
    "text_to_video": {
        "summary": "Text to video — Flow's own defaults",
        "description": (
            "The minimum. Every setting is left as the project has it, which is "
            "why the next variants exist: the composer panel is sticky, so "
            "whatever the last request chose is what this one gets. "
            "`GET /v1/options` reports what it is currently set to."
        ),
        "value": {"prompt": "a golden retriever puppy running across a sunny lawn"},
    },
    "text_to_video_fully_specified": {
        "summary": "Text to video — every setting stated",
        "description": (
            "Nothing left to the project's memory. `duration` is the clip length "
            "in seconds (4, 6, 8 or 10), `resolution` is what Flow renders at, "
            "`aspect_ratio` is the frame shape, and `output_count` is how many "
            "variations this one submission makes — leave that on the project's "
            "`x2` and a single request quietly costs two generations. "
            "Verified: this exact body returns a 6.0s clip at 1280×720."
        ),
        "value": {
            "prompt": "steam rising from a mug on a windowsill",
            "duration": 6,
            "resolution": "720p",
            "aspect_ratio": "16:9",
            "output_count": 1,
        },
    },
    "text_to_video_portrait_short": {
        "summary": "Text to video — portrait, short, cheap",
        "description": (
            "A vertical clip for phone-shaped feeds. The shortest length at the "
            "lower resolution, one output only: the least this can cost while "
            "still producing a real clip. Verified: returns 360×640, 6.0s."
        ),
        "value": {
            "prompt": "steam rising from a mug on a windowsill",
            "duration": 6,
            "resolution": "360p",
            "aspect_ratio": "9:16",
            "output_count": 1,
        },
    },
    "text_to_video_variations": {
        "summary": "Text to video — four variations of one prompt",
        "description": (
            "`output_count` up to 4 asks Flow for that many takes of the same "
            "prompt in one submission. The job returns the newest; the rest stay "
            "in the project. Costs four generations, so it is opt-in."
        ),
        "value": {
            "prompt": "a paper boat drifting down a rain gutter",
            "duration": 4,
            "output_count": 4,
        },
    },
    "image_to_video_from_files": {
        "summary": "Image to video — an asset this gateway made",
        "description": (
            "Animate an image this gateway already produced: any `/files/<name>` "
            "returned by an image route chains straight in. The picture becomes "
            "the clip's **first frame** (Flow's `Frames` mode), so the prompt "
            "should describe the motion to apply rather than the scene. Note "
            "Flow decides the length itself once a frame is attached."
        ),
        "value": {
            "prompt": "slowly push in as the light shifts",
            "image": "/files/0046b9c32dce4de5bbc32ac7c72ea965.png",
            "aspect_ratio": "16:9",
            "output_count": 1,
        },
    },
    "image_to_video_from_url": {
        "summary": "Image to video — from an http(s) URL",
        "description": "The wrapper fetches the image, then animates it as above.",
        "value": {"prompt": "slow zoom in", "image": "https://example.com/photo.jpg"},
    },
    "image_to_video_from_base64": {
        "summary": "Image to video — inline base64",
        "description": (
            "For a caller that has the bytes rather than somewhere to host them. "
            "A `data:` prefix is accepted and optional. Verified end to end with "
            "a 1.1 MB JPEG posted this way."
        ),
        "value": {
            "prompt": "add drifting clouds",
            "image": "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAA...",
            "output_count": 1,
        },
    },
    "pinned_account": {
        "summary": "Spend a named account's credits",
        "description": (
            "Omitting `account` round-robins over every ready account, which is "
            "what keeps one browser profile from being driven hard enough for "
            "Flow to start rejecting it. Name one only when it has to be that "
            "one — `GET /v1/accounts` lists the ids and their balances."
        ),
        "value": {
            "prompt": "a fox trotting through tall grass",
            "account": "default-release",
            "output_count": 1,
        },
    },
}

IMAGE_EXAMPLES = {
    "text_to_image": {
        "summary": "Text to image — Flow's own defaults",
        "description": (
            "Shape and count are left as the project has them, and the panel is "
            "sticky. `GET /v1/options` reports the current values."
        ),
        "value": {"prompt": "a portrait of a knight in silver armor"},
    },
    "square_single": {
        "summary": "Square, one image",
        "description": (
            "Images offer three ratios video does not: `4:3`, `1:1` and `3:4`. "
            "Verified: this body returns a 1024×1024 JPEG."
        ),
        "value": {
            "prompt": "a single ripe fig on a slate plate, overhead",
            "aspect_ratio": "1:1",
            "output_count": 1,
        },
    },
    "portrait_set": {
        "summary": "Portrait, four variations",
        "description": (
            "`output_count` up to 4 gives four takes of one prompt. Images bill "
            "against a daily per-model quota rather than Veo credits, so a set is "
            "cheaper here than it is for video."
        ),
        "value": {
            "prompt": "a lone lighthouse under storm clouds",
            "aspect_ratio": "3:4",
            "output_count": 4,
        },
    },
}

VIDEO_RESPONSES = {
    422: {"description": "The request body or the supplied image was not usable."},
    503: {
        "description": (
            "No account could ever run it: none configured, or every one signed "
            "out. Busy, pausing or resting accounts are not errors - the "
            "job is accepted and queued (see `queue_position`, `waiting_for`)."
        )
    },
}


class VideoAsset(BaseModel):
    url: str
    revised_prompt: str | None = None


class ImageRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=32_000)
    aspect_ratio: Literal["16:9", "9:16", "4:3", "3:4", "1:1"] | None = Field(
        default=None, description="Frame shape, as the composer labels it."
    )
    output_count: int | None = Field(
        default=None, ge=1, le=4, description="How many images to produce (x1-x4)."
    )
    account: str | None = Field(
        default=None,
        description=(
            "Which Flow account to spend credits from, by `id` from "
            "`GET /v1/accounts`. Omit to round-robin over every ready account - "
            "which is also what keeps any one browser profile from being driven "
            "hard enough for Flow to start rejecting it."
        ),
    )


class SettingOptions(BaseModel):
    options: list[str] = Field(
        default_factory=list, description="Every value this control offers."
    )
    selected: str | None = Field(
        default=None, description="What the composer is currently set to."
    )


class OptionsResponse(BaseModel):
    account: str
    video: dict[str, SettingOptions] = Field(
        default_factory=dict,
        description="Controls the composer offers in Video mode.",
    )
    image: dict[str, SettingOptions] = Field(
        default_factory=dict,
        description="Controls the composer offers in Image mode.",
    )


class AccountInfo(BaseModel):
    id: str = Field(description="Stable id; pass it as `account` on a request.")
    label: str | None = Field(default=None, description="The Firefox profile this reads.")
    email: str | None = Field(default=None, description="The signed-in Google account.")
    ready: bool = False
    credits: int | None = Field(
        default=None, description="Remaining Flow credits, or null if Flow did not show them."
    )
    project_url: str | None = None
    profile: str | None = None
    cooling: bool = Field(
        default=False,
        description="True while this account is resting after Flow rejected it.",
    )
    detail: str | None = None


class AccountBudget(BaseModel):
    account: str
    email: str | None = Field(
        default=None,
        description=(
            "The Google address this account is signed in as, when it is known. "
            "A profile is exactly one account, so this is its real name; "
            "`account` stays the profile directory every log calls it by."
        ),
    )
    remaining: int = Field(description="1 when this account can start a video now, 0 while it renders one.")
    state: Literal["ready", "busy", "flagged"] = Field(
        description=(
            "`ready`: can start a video now; `busy`: rendering one (one at a time); "
            "`flagged`: Flow answered \"unusual activity\" and the account is benched until `flagged_until`."
        )
    )
    flagged_until: str | None = Field(
        default=None, description="While `flagged`: when the bench ends (ISO-8601, UTC)."
    )
    flag_reason: str | None = Field(default=None, description="What Flow said when it flagged the account.")
    usable: bool = Field(description="Signed in and not cooling after Google pushed back.")
    credits: int | None = Field(
        default=None,
        description=(
            "The last Flow credit balance seen for this account - read before each "
            "video is submitted, after each one completes, and by `GET /v1/accounts`. "
            "Null until one has been read. Kept across restarts."
        ),
    )
    credits_at: str | None = Field(default=None, description="When `credits` was read (ISO-8601, UTC).")
    last_ok: str | None = Field(default=None, description="When a video on this account last finished (ISO-8601, UTC).")



class LimitsResponse(BaseModel):
    usable_accounts: int
    remaining_now: int = Field(description="Accounts that can start a video right now (one renders at a time).")
    accounts: list[AccountBudget] = Field(default_factory=list)
    queued: int = Field(default=0, description="Video jobs waiting to start.")
    rendering: list[str] = Field(
        default_factory=list, description="Accounts rendering a video right now (one each)."
    )
    render_seconds_estimate: int = Field(
        default=180, description="Average recent render time; feeds each job's estimated_start_at."
    )


class AccountsResponse(BaseModel):
    accounts: list[AccountInfo] = Field(default_factory=list)
    total_credits: int | None = Field(
        default=None, description="Combined balance of every account that reported one."
    )
    credits_complete: bool = Field(
        default=False,
        description=(
            "False when any account's balance could not be read, so `total_credits` "
            "is a partial sum rather than the real one."
        ),
    )


class ImageResponse(BaseModel):
    model: str
    created: int | None = None
    data: list[VideoAsset] = Field(default_factory=list)
    note: str | None = Field(
        default=None,
        description="Anything asked for that this account could not do, e.g. a ratio it does not offer.",
    )


class VideoRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=32_000)
    mode: Literal["agent", "direct"] = Field(
        default="direct",
        description=(
            "How to drive Flow's composer. 'direct' (the default) turns Flow's "
            "creation agent off first: the agent decides for itself what to "
            "build, demands an approval click before spending credits, and its "
            "chat panel covers the composer's settings. 'agent' leaves it on."
        ),
    )
    image: str | None = Field(
        default=None,
        description=(
            "Optional source image to animate: a /files/<name> reference from an "
            "earlier generation, an http(s) URL, or base64 (data: URI accepted)."
        ),
    )
    last_frame: str | None = Field(
        default=None,
        description=(
            "Optional image for the clip's last frame (Flow's Frames mode, End "
            "slot), in the same shapes as `image`. With `image` Flow animates "
            "from one to the other; alone, the clip ends on it."
        ),
    )
    images: list[str] | None = Field(
        default=None,
        min_length=1,
        max_length=3,
        description=(
            "Up to three reference images (Flow's Ingredients mode) - a "
            "character sheet, an object, a location - that keep the subject and "
            "style the same while the prompt says what happens. Each in the same "
            "shapes as `image`. Cannot be combined with `image` or `last_frame` "
            "(Frames mode): Flow uses one mode per generation."
        ),
    )
    duration: int | None = Field(
        default=None,
        ge=3,
        le=15,
        description=(
            "Clip length in seconds, 3-15 (Omni 1.2's length slider; the lab "
            "always sends 15). Set in Flow's composer settings, which outrank "
            "the prompt's wording; a length the composer cannot be set to fails "
            "the render rather than fall back to the project's own."
        ),
    )
    model: str | None = Field(
        default=None,
        description=(
            "Model family by display name, e.g. \"Omni 1.1 Flash\" (4-10 second "
            "clips) or \"Veo 3.1 - Quality\". A prefix is enough. "
            "`GET /v1/models` lists what this account can pick."
        ),
    )
    resolution: Literal["360p", "720p"] | None = Field(
        default=None, description="Output resolution, as the composer labels it."
    )
    aspect_ratio: Literal["16:9", "9:16", "4:3", "3:4", "1:1"] | None = Field(
        default=None,
        description=(
            "Frame shape, exactly as the composer labels it. Video offers 16:9 "
            "and 9:16; images offer all five. `GET /v1/options` reports what this "
            "account actually has."
        ),
    )
    output_count: int | None = Field(
        default=None,
        ge=1,
        le=4,
        description=(
            "How many variations one submission produces (Flow's `x1`-`x4`). "
            "Left unset the project keeps whatever it was last on - which is why "
            "one request could quietly cost two generations."
        ),
    )
    account: str | None = Field(
        default=None,
        description=(
            "Which Flow account to spend credits from, by `id` from "
            "`GET /v1/accounts`. Omit to round-robin over every ready account - "
            "which is also what keeps any one browser profile from being driven "
            "hard enough for Flow to start rejecting it."
        ),
    )

    @model_validator(mode="after")
    def _one_image_mode(self) -> "VideoRequest":
        # Frames and Ingredients are two settings of one toggle in Flow's
        # composer: a request asking for both could only ever get one.
        if self.images and (self.image or self.last_frame):
            raise ValueError(
                "`images` (Ingredients) cannot be combined with `image` or "
                "`last_frame` (Frames): Flow uses one mode per generation."
            )
        return self


class ModelVariantInfo(BaseModel):
    key: str
    duration_seconds: int | None = None
    resolutions: list[str] = Field(default_factory=list)
    aspect_ratios: list[str] = Field(default_factory=list)
    outputs_audio: bool = False
    credits: int | None = Field(
        default=None, description="Credit cost on this account's service tier."
    )


class ModelInfo(BaseModel):
    id: str
    display_name: str
    kind: Literal["video", "image"]
    default: bool = Field(
        default=False, description="Flow's own default for this account's tier."
    )
    durations: list[int] = Field(
        default_factory=list, description="Clip lengths this model can produce."
    )
    variants: list[ModelVariantInfo] = Field(default_factory=list)


class ModelListResponse(BaseModel):
    object: Literal["list"] = "list"
    data: list[ModelInfo] = Field(default_factory=list)


class VideoJobResponse(BaseModel):
    id: str
    status: Literal["queued", "running", "completed", "failed", "timed_out"]
    prompt: str
    account: str | None = Field(
        default=None, description="The account whose credits this job spends."
    )
    text: str | None = None
    assets: list[VideoAsset] = Field(default_factory=list)
    error: str | None = None
    queue_position: int | None = Field(
        default=None, description="While `queued`: 1-based place in line."
    )
    estimated_start_at: str | None = Field(
        default=None,
        description="While `queued`: when it should start (ISO-8601, UTC). An estimate that moves with the queue.",
    )
    waiting_for: str | None = Field(
        default=None,
        description=(
            "While `queued`: what it waits for - `its turn`, `an account to finish "
            "rendering`, `a short pause between videos`, `the account's rest "
            "between batches`, or `the account's daily limit`."
        ),
    )
    submitted_at: str | None = Field(
        default=None,
        description=(
            "When the prompt was submitted to Flow (ISO-8601, UTC). `running` "
            "begins earlier, while the account's browser starts; time a render from this."
        ),
    )


class FlowBrowser(Protocol):
    """What a route needs of one account's browser."""

    id: str
    start_error: str | None

    async def start(self) -> None: ...

    async def health(self) -> dict[str, Any]: ...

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

    async def generate_image(
        self,
        prompt: str,
        *,
        aspect_ratio: str | None = None,
        output_count: int | None = None,
    ) -> dict[str, Any]: ...

    async def list_options(self) -> dict[str, Any]: ...

    async def credits(self) -> int | None: ...

    async def close(self) -> None: ...


def _serialize_job(job: Any) -> VideoJobResponse:
    return VideoJobResponse(
        id=job.id,
        status=job.status,
        prompt=job.prompt,
        account=job.account,
        text=job.text,
        assets=[VideoAsset(**asset) for asset in job.assets],
        error=job.error,
        queue_position=getattr(job, "queue_position", None),
        estimated_start_at=getattr(job, "estimated_start_at", None),
        waiting_for=getattr(job, "waiting_for", None),
        submitted_at=getattr(job, "submitted_at", None),
    )


def create_app(
    settings: Settings | None = None,
    pool: AccountPool | None = None,
) -> FastAPI:
    settings = settings or Settings()
    settings.output_dir.mkdir(parents=True, exist_ok=True)
    pool = pool if pool is not None else build_pool(settings)
    budget = VideoBudget(
        path=settings.flow_budget_file
        or settings.output_dir / "state" / "flow-video-budget.json",
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.pool = pool
        app.state.video_jobs = VideoJobs(
            pool, budget=budget, usable=lambda: usable_ids(pool)
        )
        # Accounts are started lazily: N accounts must not mean N browsers at
        # boot, and a signed-out one must not take the gateway down. /health and
        # /v1/accounts report what each of them is doing.
        # Their Google logins, though, are kept alive from the start, by the one
        # process-wide rotator that also keeps the user's Firefox signed in.
        def wire(state) -> None:
            if state.account is not None:
                keeper.watch(state.account.cookie_file)
            # Every balance a client reads lands in the budget, so `/v1/limits`
            # carries each account's last known credits without opening a page.
            if hasattr(state.client, "on_credits"):
                state.client.on_credits = budget.note_credits

        for state in pool.states.values():
            wire(state)
        # An account signed in later is wired the same way (`adopt_new`).
        pool.on_add.append(wire)
        try:
            yield
        finally:
            await keeper.stop()
            await app.state.video_jobs.close()
            await pool.close()

    app = FastAPI(
        title="Personal Google Flow Wrapper",
        version="1.0.0",
        lifespan=lifespan,
        description=(
            "Video generation through the Google Flow web app (labs.google), driven "
            "in a persistent browser profile. No official Google API or key is used."
        ),
    )

    install_common_handlers(app)
    app.state.budget = budget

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

    def get_jobs(request: Request) -> VideoJobs:
        return request.app.state.video_jobs

    PoolDep = Annotated[AccountPool, Depends(get_pool)]
    VideoJobsDep = Annotated[VideoJobs, Depends(get_jobs)]
    protected = [Depends(authenticate)]

    async def pick(pool: AccountPool, account: str | None) -> FlowBrowser:
        """The account that will serve this request, or a 404/503 explaining why.

        A named account that does not exist is the caller's mistake and is
        reported as one; no account being available is a 503 that names every
        account and its reason, so "try again later" is never the whole story.
        """
        try:
            return await pool.acquire(account)
        except KeyError as exc:
            raise HTTPException(
                status_code=404,
                detail=(
                    f"No Flow account {account!r}. Known accounts: "
                    f"{', '.join(pool.ids) or 'none'}. See GET /v1/accounts."
                ),
            ) from exc
        except NoAccountAvailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    def account_emails(pool: AccountPool) -> dict[str, str]:
        """Each account's Google address, from the cache beside its cookies.

        Read only, never a lookup: the admin roster is what fills the cache
        (one call per profile), so a limits read - which the Overview polls -
        never waits on the network.
        """
        found: dict[str, str] = {}
        for key, state in pool.states.items():
            account = getattr(state.client, "account", None)
            if account is None:
                continue
            email = account.email or read_identity(Path(account.cookie_file).parent).get("googleEmail")
            if email:
                found[key] = str(email)
        return found

    def usable_ids(pool: AccountPool) -> list[str]:
        """Accounts that could take a video now: signed in and not set aside.

        The video budget's total is `per_account x len(this)`, which is how it
        grows and shrinks with the accounts on its own.
        """
        usable: list[str] = []
        for key, state in pool.states.items():
            if state.cooling or state.signed_out:
                continue
            try:
                ready = bool(state.client.state().get("ready", True))
            except Exception:  # noqa: BLE001 - an unreadable state is not a veto
                ready = True
            if ready:
                usable.append(key)
        return usable

    def accept_video(pool: AccountPool, account: str | None) -> None:
        """Refuse only what the queue could never run; everything else waits.

        A named account must exist (404). With no account usable and none
        cooling - every one signed out - a queued job would wait for a person,
        so that is said now (503) instead of accepted silently. Busy accounts and
        a spent hourly budget are not refusals: the job queues.
        """
        if account is not None and account not in pool.states:
            raise HTTPException(
                status_code=404,
                detail=(
                    f"No Flow account {account!r}. Known accounts: "
                    f"{', '.join(pool.ids) or 'none'}. See GET /v1/accounts."
                ),
            )
        if not pool.states:
            raise HTTPException(status_code=503, detail="No Flow account is configured.")
        if not usable_ids(pool) and not any(s.cooling for s in pool.states.values()):
            raise HTTPException(
                status_code=503,
                detail="No Flow account can take videos: " + pool.explain(),
            )

    def save_request_image(image: str | None) -> Path | None:
        """Materialise an image reference as a file for the browser to upload."""
        if not image:
            return None
        try:
            data, extension = resolve_image(image, settings.output_dir)
        except ImageInputError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        target = settings.output_dir / f"source_{uuid4().hex}{extension}"
        target.write_bytes(data)
        return target

    def submit_video(jobs: Any, body: VideoRequest) -> Any:
        """Materialise every image the request names, then queue the render.

        One file per image, each under its own name: the composer's pickers find
        an upload by its file name, so two references must never share one.
        """
        image = save_request_image(body.image)
        last_frame = save_request_image(body.last_frame)
        references = [path for path in (save_request_image(ref) for ref in body.images or []) if path]
        return jobs.submit(
            body.prompt,
            image,
            body.mode,
            body.duration,
            body.resolution,
            body.aspect_ratio,
            body.output_count,
            body.model,
            account=body.account,
            last_frame=last_frame,
            images=references or None,
        )

    @app.get("/health")
    async def health(pool: PoolDep, jobs: VideoJobsDep) -> JSONResponse:
        """Healthy when at least one account can take work."""
        report = await pool.health()
        snapshot = budget.snapshot(usable_ids(pool), pool.ids)
        report["video_budget"] = {
            **{k: v for k, v in snapshot.items() if k != "accounts"},
            **jobs.summary(),
        }
        return JSONResponse(
            status_code=200 if report.get("ready") else 503, content=report
        )

    @app.get(
        "/v1/accounts",
        response_model=AccountsResponse,
        dependencies=protected,
        summary="Every signed-in Flow account and the credits they hold",
    )
    async def list_accounts(pool: PoolDep) -> AccountsResponse:
        """All accounts, their balances, and the combined total.

        Accounts are discovered automatically: every Firefox profile holding a
        signed-in Google session is one, so adding another Pro account means
        signing into it in a new Firefox profile - there is nothing to configure.

        `credits` is best-effort. When Flow does not show a balance for an
        account it is `null` and `credits_complete` is `false`, so a partial
        `total_credits` is never mistaken for the real one.
        """
        return AccountsResponse(**await pool.report())

    @app.get(
        "/v1/limits",
        response_model=LimitsResponse,
        dependencies=protected,
        summary="Which Flow accounts can take a video now",
    )
    async def limits(pool: PoolDep, jobs: VideoJobsDep) -> LimitsResponse:
        """Which accounts can start a video now. There is no pacing: an account
        takes the next video as soon as its last one is done, and is retired only
        by Flow itself - out of credits, at its limit, or "unusual activity".
        Images are not counted.
        """
        snapshot = budget.snapshot(usable_ids(pool), pool.ids, emails=account_emails(pool))
        flags = pool.flags()
        for account in snapshot["accounts"]:
            flag = flags.get(account["account"])
            if flag:
                account["state"] = "flagged"
                account["usable"] = False
                account["flagged_until"] = datetime.fromtimestamp(flag["until"], tz=UTC).isoformat()
                account["flag_reason"] = flag["reason"]
        return LimitsResponse(**snapshot, **jobs.summary())

    @app.get(
        "/v1/options",
        response_model=OptionsResponse,
        dependencies=protected,
        summary="What this account's composer offers, as the UI offers it",
        responses={503: {"description": "No account could open its settings panel."}},
    )
    async def list_options(pool: PoolDep, account: str | None = None) -> OptionsResponse:
        """Every setting the composer exposes, read from the live panel.

        Not a hardcoded list: Image mode publishes five aspect ratios and neither
        a duration nor a resolution, Video publishes two ratios plus clip
        lengths, and a different service tier may differ again. `selected` is
        what that account's composer is currently set to.

        Feed the values straight back as `duration`, `resolution`,
        `aspect_ratio` or `output_count` on a generation request.
        """
        client = await pick(pool, account)
        try:
            found = await client.list_options()
        except BrowserUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return OptionsResponse(
            account=client.id,
            video={k: SettingOptions(**v) for k, v in (found.get("video") or {}).items()},
            image={k: SettingOptions(**v) for k, v in (found.get("image") or {}).items()},
        )

    @app.post(
        "/v1/video",
        response_model=VideoJobResponse,
        status_code=202,
        dependencies=protected,
        summary="Generate a video (text-to-video or image-to-video)",
        responses=VIDEO_RESPONSES,
    )
    async def create_video(
        pool: PoolDep,
        jobs: VideoJobsDep,
        body: Annotated[VideoRequest, Body(openapi_examples=VIDEO_EXAMPLES)],
    ) -> VideoJobResponse:
        """Start a Flow (Veo) video generation and return a job to poll.

        Generation takes minutes, so this returns **202** immediately with a job
        id; poll `GET /v1/video/{job_id}` until `status` is `completed` and read
        the saved clip from `assets`.

        Supply `image` to animate an existing picture instead of generating one
        from the prompt alone. It accepts a `/files/<name>` reference from an
        earlier image generation, an http(s) URL, or base64 (a `data:` prefix is
        optional); the prompt then describes the motion to apply.
        """
        # Accepted unless it could never run. Which account renders it, and when,
        # is the queue's decision: one video at a time per account, paced in
        # batches with pauses and rests.
        accept_video(pool, body.account)
        return _serialize_job(submit_video(jobs, body))

    @app.post(
        "/v1/video/generate",
        response_model=VideoJobResponse,
        dependencies=protected,
        summary="Generate a video and wait for it (one call)",
        responses=VIDEO_RESPONSES,
    )
    async def generate_video_now(
        pool: PoolDep,
        jobs: VideoJobsDep,
        body: Annotated[VideoRequest, Body(openapi_examples=VIDEO_EXAMPLES)],
    ) -> VideoJobResponse:
        """Generate a clip and return it in one call, instead of polling.

        The same body as `POST /v1/video`, but this waits for the render. A Veo clip
        takes minutes, so give the HTTP client a generous timeout.

        If the wait runs out this answers **504** with the job id: the render is
        still going, and `GET /v1/video/{job_id}` will have it. A slow generation is
        never lost by asking for it this way.
        """
        accept_video(pool, body.account)
        job = submit_video(jobs, body)
        # A shade beyond the browser's own deadline, so the worker gets to record
        # its own timeout - which explains far more than this one could.
        finished = await jobs.wait(job.id, settings.flow_video_timeout + 30)
        if finished is None or finished.status in {"queued", "running"}:
            # The id as a field, not only in the prose: a caller that hits this
            # needs to go and collect the render, and should not have to parse a
            # sentence to find out where.
            raise HTTPException(
                status_code=504,
                detail={
                    "message": (
                        f"Flow is still rendering (or the job is still queued) after "
                        f"{settings.flow_video_timeout + 30:.0f}s. Nothing is lost - "
                        f"poll GET /v1/video/{job.id} for the result."
                    ),
                    "job_id": job.id,
                },
            )
        return _serialize_job(finished)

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

    @app.delete(
        "/v1/video/{job_id}",
        response_model=VideoJobResponse,
        dependencies=protected,
        summary="Withdraw a queued video job",
    )
    async def cancel_video(job_id: str, jobs: VideoJobsDep) -> VideoJobResponse:
        """Withdraw a job that is still `queued`: it ends `failed` and nothing
        is rendered. A job already `running` (or finished) is returned unchanged
        - its render is paid for. 404 for an unknown id.
        """
        job = jobs.cancel(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Video job not found")
        return _serialize_job(job)

    @app.post(
        "/v1/images/generations",
        response_model=ImageResponse,
        dependencies=protected,
        summary="Generate an image with Flow",
        responses=VIDEO_RESPONSES,
    )
    async def generate_image(
        body: Annotated[ImageRequest, Body(openapi_examples=IMAGE_EXAMPLES)],
        pool: PoolDep,
    ) -> ImageResponse:
        """Generate an image through Flow's image composer.

        Uses the same account rotation as video: name one with `account`, or let
        it round-robin.
        """
        client = await pick(pool, body.account)
        try:
            result = await client.generate_image(
                body.prompt,
                aspect_ratio=body.aspect_ratio,
                output_count=body.output_count,
            )
        except WrongMediaKindError as exc:
            # The kind check firing is the wrapper working, not crashing: report
            # it as the caller's answer rather than a 500.
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except BrowserUnavailableError as exc:
            pool.note_failure(client.id, exc)
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except Exception as exc:
            pool.note_failure(client.id, exc)
            raise HTTPException(
                status_code=502,
                detail=f"Flow failed the image generation on account {client.id!r}: {exc}",
            ) from exc
        images = result.get("videos") or result.get("images") or []
        if not images:
            raise HTTPException(
                status_code=422,
                detail=(
                    "Flow did not return an image. Generation needs Flow access and "
                    f"remaining credits. Flow reported: {result.get('text') or 'no detail'}"
                ),
            )
        return ImageResponse(
            model="flow-image",
            created=int(time.time()),
            data=[VideoAsset(**item) for item in images],
            note=result.get("note"),
        )

    @app.get("/files/{name}", dependencies=protected)
    async def download(name: str) -> FileResponse:
        output_dir = settings.output_dir.resolve()
        target = (output_dir / name).resolve()
        if not target.is_relative_to(output_dir) or not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        return FileResponse(target)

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
