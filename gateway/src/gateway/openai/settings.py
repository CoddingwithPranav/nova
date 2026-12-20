from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from .keepalive import WARM_SERVICES


class GatewaySettings(BaseSettings):
    """What the OpenAI-compatible layer reads from `.env`."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # The same key every wrapper checks. Callers send it as `Authorization:
    # Bearer ...` (what OpenAI SDKs do) or `X-Api-Key`.
    wrapper_api_key: str | None = Field(default=None, alias="WRAPPER_API_KEY")
    chat_db_path: Path = Field(default=Path("./var/chat.sqlite"), alias="CHAT_DB_PATH")
    # Seconds between keep-alive rounds (jittered by 20%). 0 turns it off.
    keepalive_interval: float = Field(default=240, ge=0, le=86_400, alias="KEEPALIVE_INTERVAL")
    # Which providers the keep-alive warms, comma-separated. ChatGPT and Qwen
    # are warmed by loading their web app in a browser every round, which costs
    # CPU all day and keeps that browser from ever going idle (core/idle.py);
    # the lab's server sets this to `gemini`, which is plain HTTP.
    keepalive_services: str = Field(
        default=",".join(WARM_SERVICES), alias="KEEPALIVE_SERVICES"
    )
    # How long one provider's health check may take inside a round.
    keepalive_timeout: float = Field(default=90, ge=5, le=900, alias="KEEPALIVE_TIMEOUT")
    # SSE comment sent while a streamed reply is still being written, so a
    # tunnel or proxy never sees an idle connection. Cloudflare cuts at ~100s.
    stream_ping_interval: float = Field(
        default=15, gt=0, le=90, alias="STREAM_PING_INTERVAL"
    )

    @property
    def warm_services(self) -> tuple[str, ...]:
        return tuple(
            slug.strip() for slug in self.keepalive_services.split(",") if slug.strip()
        )
