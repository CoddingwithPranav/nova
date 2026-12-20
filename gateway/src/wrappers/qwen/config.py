from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    wrapper_api_key: str | None = Field(default=None, alias="WRAPPER_API_KEY")
    output_dir: Path = Field(default=Path("./var/output"), alias="OUTPUT_DIR")
    qwen_profile_dir: Path = Field(
        default=Path("./var/profiles/qwen"), alias="QWEN_PROFILE_DIR"
    )
    qwen_headless: bool = Field(default=True, alias="QWEN_HEADLESS")
    qwen_locale: str = Field(default="en-US", alias="QWEN_LOCALE")
    qwen_request_timeout: float = Field(
        default=300, ge=30, le=1800, alias="QWEN_REQUEST_TIMEOUT"
    )
    qwen_video_timeout: float = Field(
        default=900, ge=60, le=3600, alias="QWEN_VIDEO_TIMEOUT"
    )
    # Replies Qwen writes at once; later requests queue for up to
    # QWEN_MAX_QUEUE_WAIT seconds. 1 by default, like ChatGPT: one account's web
    # app is not built to stream several replies at once.
    qwen_max_concurrent: int = Field(default=1, ge=1, le=10, alias="QWEN_MAX_CONCURRENT")
    qwen_max_queue_wait: float = Field(
        default=300, ge=0, le=3600, alias="QWEN_MAX_QUEUE_WAIT"
    )
    # How often the keep-alive may load chat.qwen.ai in a throwaway tab.
    qwen_deep_probe_interval: float = Field(
        default=600, ge=60, le=86_400, alias="QWEN_DEEP_PROBE_INTERVAL"
    )
