from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    wrapper_api_key: str | None = Field(default=None, alias="WRAPPER_API_KEY")
    output_dir: Path = Field(default=Path("./var/output"), alias="OUTPUT_DIR")
    chatgpt_profile_dir: Path = Field(
        default=Path("./var/profiles/chatgpt"), alias="CHATGPT_PROFILE_DIR"
    )
    chatgpt_headless: bool = Field(default=True, alias="CHATGPT_HEADLESS")
    chatgpt_locale: str = Field(default="en-US", alias="CHATGPT_LOCALE")
    chatgpt_request_timeout: float = Field(
        default=300, ge=30, le=1800, alias="CHATGPT_REQUEST_TIMEOUT"
    )
    # Optional. Auto-detection is the default: every Firefox profile signed in to
    # ChatGPT becomes an account. `name:/path/to/profile`, comma-separated.
    chatgpt_accounts: str | None = Field(default=None, alias="CHATGPT_ACCOUNTS")
    chatgpt_cooldown_seconds: float = Field(
        default=2_700, ge=0, le=86_400, alias="CHATGPT_COOLDOWN_SECONDS"
    )
    chatgpt_image_timeout: float = Field(
        default=120, ge=60, le=600, alias="CHATGPT_IMAGE_TIMEOUT"
    )
    # Replies one account writes at once. 1, because measured live: with several
    # generations at once on one account ChatGPT leaves some of them hanging
    # (see StalledReplyError). Parallelism comes from more accounts - requests
    # past this spill onto the next signed-in account, then queue for
    # CHATGPT_MAX_QUEUE_WAIT seconds.
    chatgpt_max_concurrent: int = Field(
        default=1, ge=1, le=10, alias="CHATGPT_MAX_CONCURRENT"
    )
    chatgpt_max_queue_wait: float = Field(
        default=300, ge=0, le=3600, alias="CHATGPT_MAX_QUEUE_WAIT"
    )
    # How often the keep-alive may load chatgpt.com in a throwaway tab.
    chatgpt_deep_probe_interval: float = Field(
        default=600, ge=60, le=86_400, alias="CHATGPT_DEEP_PROBE_INTERVAL"
    )
