from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    wrapper_api_key: str | None = Field(default=None, alias="WRAPPER_API_KEY")
    # Accounts and conversations. Refresh tokens live here, so the
    # directory and its files are created 0700 / 0600.
    data_dir: Path = Field(default=Path("./var/antigravity"), alias="ANTIGRAVITY_DATA_DIR")
    # Generated images and uploaded attachments - served at /files.
    output_dir: Path = Field(
        default=Path("./var/output/antigravity"), alias="ANTIGRAVITY_OUTPUT_DIR"
    )
    # Fixed by the OAuth client's registered redirect URI; do not change.
    oauth_callback_port: int = Field(default=51121, alias="ANTIGRAVITY_OAUTH_CALLBACK_PORT")
    # The whole model call, and how long the body may stall between bytes.
    request_timeout: float = Field(
        default=300, ge=10, le=3600, alias="ANTIGRAVITY_REQUEST_TIMEOUT_SECONDS"
    )
    upstream_timeout: float = Field(
        default=60, ge=5, le=600, alias="ANTIGRAVITY_UPSTREAM_TIMEOUT_SECONDS"
    )
    # Requests on one account are serialised and spaced by at least this much.
    account_min_interval: float = Field(
        default=1.0, ge=0, le=60, alias="ANTIGRAVITY_ACCOUNT_MIN_INTERVAL_SECONDS"
    )
    image_max_bytes: int = Field(
        default=5 * 1024 * 1024, ge=1024, alias="ANTIGRAVITY_IMAGE_MAX_BYTES"
    )
