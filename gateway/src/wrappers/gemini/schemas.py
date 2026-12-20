from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, Field


class GeminiModel(StrEnum):
    PRO = "gemini-pro"
    FLASH = "gemini-flash"
    FLASH_LITE = "gemini-flash-lite"


class PromptRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=100_000)
    model: GeminiModel = Field(
        default=GeminiModel.FLASH,
        description="Canonical Gemini web model. Use gemini-flash for normal responses.",
    )
    account: str | None = Field(
        default=None,
        description=(
            "Pin one Google account by `id` from `GET /v1/accounts`. Omit to use "
            "the primary, spilling onto another account when it is busy and "
            "falling back to one if it fails."
        ),
    )


class MediaPromptRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=100_000)
    model: GeminiModel = Field(
        default=GeminiModel.PRO,
        description="Gemini Pro invokes the account's image or music tool.",
    )
    account: str | None = Field(
        default=None,
        description=(
            "Which Google account to spend the quota of, by `id` from "
            "`GET /v1/accounts`. Omit to round-robin over every ready account - "
            "which is the point of having several: image, video, music and deep "
            "research are the quota-bound routes."
        ),
    )


class ImagePromptRequest(MediaPromptRequest):
    image: str | None = Field(
        default=None,
        description=(
            "Optional source image to edit or restyle with the prompt: a "
            "/files/<name> reference from an earlier generation, an http(s) URL, "
            "or base64 (data: URI accepted). Without it the prompt is drawn from scratch."
        ),
    )
    references: list[str] | None = Field(
        default=None,
        max_length=3,
        description=(
            "Up to three more pictures to hold to - a place sheet, an object - each in "
            "the same forms as `image`. Uploaded after `image` as reference, not edited."
        ),
    )


class VideoPromptRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=100_000)
    model: Literal["gemini-3-video"] = Field(
        default="gemini-3-video",
        description="Dedicated Gemini web Veo mode used by the video pipeline.",
    )
    image: str | None = Field(
        default=None,
        description=(
            "Optional source image to animate: a /files/<name> reference from an "
            "earlier generation, an http(s) URL, or base64 (data: URI accepted)."
        ),
    )
    account: str | None = Field(
        default=None,
        description=(
            "Which Google account to spend the quota of, by `id` from "
            "`GET /v1/accounts`. Omit to round-robin over every ready account."
        ),
    )

    model_config = {
        "json_schema_extra": {
            "example": {"prompt": "a golden retriever puppy running across a sunny lawn"}
        }
    }


class AnalyzeMediaRequest(MediaPromptRequest):
    """Asks Gemini to *describe* an attached video or image — never to generate one.

    Distinct from `ImagePromptRequest`/`VideoPromptRequest`, whose `image` is a
    source to edit or animate: here the media is the whole point, read and
    answered about in `response.text`. Exactly one of `video`/`image` is
    expected; `video` wins if both are given.
    """

    video: str | None = Field(
        default=None,
        description=(
            "The video to analyze: a /files/<name> reference, an http(s) URL, "
            "or base64 (data: URI accepted, capped at 32 MB inline — send a URL "
            "for anything larger). MP4, MOV, WebM or AVI."
        ),
    )
    image: str | None = Field(
        default=None,
        description="A still image to analyze instead of a video — a /files/<name> reference, an http(s) URL, or base64.",
    )


class MusicRequest(MediaPromptRequest):
    download_type: Literal["audio", "video", "both"] = "both"
    pro: bool = Field(
        default=True,
        description=(
            "Generate with Gemini Pro, which produces a full-length (~2 minute) "
            "track. Turn it off for the short (~30 second) clip a non-Pro model "
            "returns. An explicit `model` overrides this."
        ),
    )

    model_config = {
        "json_schema_extra": {
            "example": {
                "prompt": "a warm acoustic song about small everyday moments",
                "pro": True,
                "download_type": "both",
            }
        }
    }


class ResearchRequest(MediaPromptRequest):
    poll_interval: float = Field(default=10, ge=2, le=60)
    timeout: float = Field(default=900, ge=30, le=7200)


class Asset(BaseModel):
    kind: str
    url: str


class GenerationResponse(BaseModel):
    text: str
    model: str | None = None
    thoughts: str | None = None
    metadata: list[str] = Field(default_factory=list)
    assets: list[Asset] = Field(default_factory=list)
    account: str | None = Field(
        default=None,
        description=(
            "The account whose quota this spent. Rotating routes pick one, so "
            "the caller cannot otherwise know which."
        ),
    )


class ModelInfo(BaseModel):
    name: str
    display_name: str
    description: str
    available: bool
    aliases: list[str] = Field(default_factory=list)


class ResearchJobResponse(BaseModel):
    id: str
    status: Literal["queued", "running", "completed", "failed", "timed_out"]
    model: str | None = None
    title: str | None = None
    eta: str | None = None
    report: str | None = None
    sources: list[dict[str, str | int | None]] = Field(default_factory=list)
    error: str | None = None
    account: str | None = Field(
        default=None, description="The account whose quota this job spends."
    )


class VideoJobResponse(BaseModel):
    id: str
    status: Literal["queued", "running", "completed", "failed", "timed_out"]
    model: str | None = None
    result: GenerationResponse | None = None
    error: str | None = None
    account: str | None = Field(
        default=None, description="The account whose quota this job spends."
    )
