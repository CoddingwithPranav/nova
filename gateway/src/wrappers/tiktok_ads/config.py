from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    wrapper_api_key: str | None = Field(default=None, alias="WRAPPER_API_KEY")
    output_dir: Path = Field(default=Path("./var/output"), alias="OUTPUT_DIR")
    tiktok_ads_profile_dir: Path = Field(
        default=Path("./var/profiles/tiktok-ads"), alias="TIKTOK_ADS_PROFILE_DIR"
    )
    # Pins the account list explicitly when auto-detection picks the wrong
    # profiles — exclusive, like FIREFOX_PROFILE_DIR, so a pinned setup can
    # never be silently widened. Unset (the default): every imported profile
    # holding a TikTok Ads login becomes an account.
    tiktok_ads_accounts: str | None = Field(default=None, alias="TIKTOK_ADS_ACCOUNTS")
    tiktok_ads_headless: bool = Field(default=True, alias="TIKTOK_ADS_HEADLESS")
    tiktok_ads_locale: str = Field(default="en-US", alias="TIKTOK_ADS_LOCALE")
    tiktok_ads_request_timeout: float = Field(
        default=300, ge=30, le=1800, alias="TIKTOK_ADS_REQUEST_TIMEOUT"
    )
    # Public docs put Text to Video / Showcase Products generation in the
    # minutes range, not seconds - closer to Qwen's video budget than a chat
    # reply. Confirm against real timing before trusting this number.
    tiktok_ads_video_timeout: float = Field(
        default=900, ge=60, le=3600, alias="TIKTOK_ADS_VIDEO_TIMEOUT"
    )
    # One Firefox session, one composer: TikTok Ads Manager is not built for
    # concurrent generations any more than ChatGPT's or Qwen's web app is.
    tiktok_ads_max_concurrent: int = Field(
        default=1, ge=1, le=10, alias="TIKTOK_ADS_MAX_CONCURRENT"
    )
    tiktok_ads_max_queue_wait: float = Field(
        default=300, ge=0, le=3600, alias="TIKTOK_ADS_MAX_QUEUE_WAIT"
    )
    tiktok_ads_deep_probe_interval: float = Field(
        default=600, ge=60, le=86_400, alias="TIKTOK_ADS_DEEP_PROBE_INTERVAL"
    )
