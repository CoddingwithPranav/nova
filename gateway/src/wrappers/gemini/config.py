from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    secure_1psid: str | None = Field(default=None, alias="SECURE_1PSID")
    secure_1psidts: str | None = Field(default=None, alias="SECURE_1PSIDTS")
    wrapper_api_key: str | None = Field(default=None, alias="WRAPPER_API_KEY")
    output_dir: Path = Field(default=Path("./var/output"), alias="OUTPUT_DIR")
    gemini_cookie_path: Path = Field(
        default=Path("./var/cookies/gemini"), alias="GEMINI_COOKIE_PATH"
    )
    max_concurrent_requests: int = Field(
        default=2, ge=1, le=10, alias="MAX_CONCURRENT_REQUESTS"
    )
    # How long a text request waits for a free slot once every account is busy.
    gemini_max_queue_wait: float = Field(
        default=300, ge=0, le=3600, alias="GEMINI_MAX_QUEUE_WAIT"
    )
    gemini_request_timeout: float = Field(
        default=900, ge=120, le=3600, alias="GEMINI_REQUEST_TIMEOUT"
    )
    # gemini-webapi gives up recovering a dropped stream after
    # min(request_timeout, watchdog_timeout). A full-length music track outlived
    # the old 600s and surfaced as "the connection to Gemini was lost ... and
    # recovery timed out" for a track Gemini was still writing, so this is the
    # setting that governs how long a long generation may take.
    gemini_watchdog_timeout: float = Field(
        default=900, ge=120, le=3600, alias="GEMINI_WATCHDOG_TIMEOUT"
    )
    media_download_timeout: float = Field(
        default=1800, ge=120, le=7200, alias="MEDIA_DOWNLOAD_TIMEOUT"
    )
    video_generation_timeout: float = Field(
        default=600, ge=120, le=1800, alias="VIDEO_GENERATION_TIMEOUT"
    )
    gemini_session_refresh_interval: float = Field(
        default=900, ge=60, le=86400, alias="GEMINI_SESSION_REFRESH_INTERVAL"
    )
    # Optional. Auto-detection is the default: every Firefox profile holding a
    # Google session becomes an account. Format:
    # `name:/path/to/firefox/profile`, comma-separated.
    gemini_accounts: str | None = Field(default=None, alias="GEMINI_ACCOUNTS")
    # How long an account rests after Google rejects it. Never retried: a
    # rejected request only raises that account's score further.
    gemini_cooldown_seconds: float = Field(
        default=2_700, ge=0, le=86_400, alias="GEMINI_COOLDOWN_SECONDS"
    )
    gemini_session_retry_interval: float = Field(
        default=60, ge=10, le=3600, alias="GEMINI_SESSION_RETRY_INTERVAL"
    )
    # /v1/generate and /v1/music answer synchronously, but a public gateway in
    # front of this wrapper (e.g. Cloudflare) commonly enforces its own ~120s
    # proxy read timeout that this process cannot see or configure. A
    # generation still running after this grace period switches the response
    # to a heartbeat stream (see `heartbeat.py`) so that proxy never kills the
    # connection before Gemini finishes.
    gemini_stream_grace_seconds: float = Field(
        default=60, ge=5, le=100, alias="GEMINI_STREAM_GRACE_SECONDS"
    )
    gemini_heartbeat_interval_seconds: float = Field(
        default=20, ge=5, le=60, alias="GEMINI_HEARTBEAT_INTERVAL_SECONDS"
    )
