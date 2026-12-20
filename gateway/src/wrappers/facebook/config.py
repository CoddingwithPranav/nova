from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    wrapper_api_key: str | None = Field(default=None, alias="WRAPPER_API_KEY")
    output_dir: Path = Field(default=Path("./var/output"), alias="OUTPUT_DIR")
    facebook_profile_dir: Path = Field(default=Path("./var/profiles/facebook"), alias="FACEBOOK_PROFILE_DIR")
    facebook_headless: bool = Field(default=True, alias="FACEBOOK_HEADLESS")
    facebook_locale: str = Field(default="en-US", alias="FACEBOOK_LOCALE")
    facebook_accounts: str | None = Field(default=None, alias="FACEBOOK_ACCOUNTS")
    facebook_timeout: float = Field(default=60, ge=10, le=600, alias="FACEBOOK_TIMEOUT")
    facebook_upload_timeout: float = Field(default=3600, ge=120, le=6 * 3600, alias="FACEBOOK_UPLOAD_TIMEOUT")
    # Meta restricted the lab's app once for burst posting (2026-09): a Page
    # posts at a person's pace, two a day by default, minutes apart.
    facebook_per_page_per_day: int = Field(default=2, ge=1, le=50, alias="FACEBOOK_PER_PAGE_PER_DAY")
    facebook_gap_min_seconds: float = Field(default=120, ge=0, le=7200, alias="FACEBOOK_GAP_MIN_SECONDS")
    facebook_gap_max_seconds: float = Field(default=300, ge=0, le=14_400, alias="FACEBOOK_GAP_MAX_SECONDS")
