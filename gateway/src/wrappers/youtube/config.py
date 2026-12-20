from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    wrapper_api_key: str | None = Field(default=None, alias="WRAPPER_API_KEY")
    output_dir: Path = Field(default=Path("./var/output"), alias="OUTPUT_DIR")
    youtube_profile_dir: Path = Field(default=Path("./var/profiles/youtube"), alias="YOUTUBE_PROFILE_DIR")
    # Headful on a desktop is how a person watches it work; the container
    # has no display and runs it headless.
    youtube_headless: bool = Field(default=True, alias="YOUTUBE_HEADLESS")
    youtube_locale: str = Field(default="en-US", alias="YOUTUBE_LOCALE")
    youtube_accounts: str | None = Field(default=None, alias="YOUTUBE_ACCOUNTS")
    youtube_timeout: float = Field(default=60, ge=10, le=600, alias="YOUTUBE_TIMEOUT")
    # A long film over a home uplink; the bytes must all arrive before Save.
    youtube_upload_timeout: float = Field(default=3600, ge=120, le=6 * 3600, alias="YOUTUBE_UPLOAD_TIMEOUT")
    # Posts per channel per rolling day. YouTube's own unverified limit is far
    # higher; this is the pace a person keeps.
    youtube_per_channel_per_day: int = Field(default=3, ge=1, le=50, alias="YOUTUBE_PER_CHANNEL_PER_DAY")
    youtube_gap_min_seconds: float = Field(default=60, ge=0, le=7200, alias="YOUTUBE_GAP_MIN_SECONDS")
    youtube_gap_max_seconds: float = Field(default=180, ge=0, le=14_400, alias="YOUTUBE_GAP_MAX_SECONDS")
