from pathlib import Path

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    wrapper_api_key: str | None = Field(default=None, alias="WRAPPER_API_KEY")
    output_dir: Path = Field(default=Path("./var/output"), alias="OUTPUT_DIR")
    # The *root* for per-account browser profiles: each account gets its own
    # subdirectory, because one Playwright profile cannot serve two accounts and
    # a second process on one profile dies on a browser lock.
    flow_profile_dir: Path = Field(
        default=Path("./var/profiles/flow"), alias="FLOW_PROFILE_DIR"
    )
    # Optional. Auto-detection is the default: every Firefox profile holding a
    # Google session becomes an account, so adding one is a sign-in, not an edit.
    # Format: `name:/path/to/firefox/profile[:project_url]`, comma-separated.
    flow_accounts: str | None = Field(default=None, alias="FLOW_ACCOUNTS")
    # How long a profile Flow rejected stays out of rotation. Never retried: each
    # rejected request raises that profile's score.
    flow_cooldown_seconds: float = Field(
        default=2_700, ge=0, le=86_400, alias="FLOW_COOLDOWN_SECONDS"
    )
    flow_headless: bool = Field(default=True, alias="FLOW_HEADLESS")
    # Headed on a background Xvfb (e.g. ":98") instead of headless — only
    # with FLOW_HEADLESS=false. Off by default; try it on a few accounts and
    # compare their flags (docs/flow-accounts.md).
    flow_headed_display: str | None = Field(default=None, alias="FLOW_HEADED_DISPLAY")
    flow_locale: str = Field(default="en-US", alias="FLOW_LOCALE")
    flow_request_timeout: float = Field(
        default=300, ge=30, le=1800, alias="FLOW_REQUEST_TIMEOUT"
    )
    flow_video_timeout: float = Field(
        default=900, ge=60, le=3600, alias="FLOW_VIDEO_TIMEOUT"
    )
    # The balance below which an account is not asked for a video: the job goes
    # to the next account instead of failing on this one. Read off the account
    # panel before each submit (a few seconds). 0 turns the check off.
    # 15 is what an Omni 10 s clip costs, measured on nova (every reading fell by
    # exactly 15, 2026-10-04); at 20 an account holding 15-19 sat out a clip it
    # could pay for.
    flow_min_credits: int = Field(default=15, ge=0, alias="FLOW_MIN_CREDITS")
    # Where spent slots are kept, so a restart does not reset anyone's count.
    # Defaults to `<OUTPUT_DIR>/state/flow-video-budget.json`.
    flow_budget_file: Path | None = Field(default=None, alias="FLOW_BUDGET_FILE")
    # How long an account Flow answered "unusual activity" stays out of
    # rotation. A day by default: a flag is Google's reCAPTCHA scoring the
    # account, it lasts, and each further submission deepens it.
    flow_flag_seconds: float = Field(
        default=86_400, ge=0, le=7 * 86_400, alias="FLOW_FLAG_SECONDS"
    )
    # A generation Flow refuses with "unusual activity" is tried again from a
    # fresh page this many times before the account is benched. Seen live: the
    # first refusal can be a passing warning on an account that renders fine.
    flow_unusual_activity_retries: int = Field(
        default=1, ge=0, le=3, alias="FLOW_UNUSUAL_ACTIVITY_RETRIES"
    )
    # Flow lite (wrappers/flow/lite.py): the page only submits - previews,
    # thumbnails, fonts and analytics blocked - and closes once Flow has
    # accepted the prompt; the clip is collected over plain HTTP. Off by
    # default until it has rendered on every account.
    flow_lite: bool = Field(default=False, alias="FLOW_LITE")
    # Lite: how many Flow pages may be open at once, across every account. One
    # core loads one Flow app at a time well; a render waiting costs nothing.
    flow_submit_concurrency: int = Field(default=1, ge=1, le=8, alias="FLOW_SUBMIT_CONCURRENCY")
    # Lite: seconds the page is kept after Flow accepts a prompt, so an instant
    # refusal ("unusual activity") is still seen and handled on the page.
    flow_lite_grace: float = Field(default=20, ge=0, le=120, alias="FLOW_LITE_GRACE")
    # Lite: seconds between HTTP checks of a render in flight.
    flow_lite_poll: float = Field(default=5, ge=1, le=60, alias="FLOW_LITE_POLL")
    # Where flags are kept across restarts. Defaults to `<OUTPUT_DIR>/state/flow-flags.json`.
    flow_flag_file: Path | None = Field(default=None, alias="FLOW_FLAG_FILE")

    @field_validator("flow_budget_file", "flow_flag_file", mode="before")
    @classmethod
    def _blank_is_default(cls, value: object) -> object:
        # `FLOW_BUDGET_FILE=` (as in .env.example) would otherwise parse as
        # Path("."), a directory the ledger can never be written to.
        return None if isinstance(value, str) and not value.strip() else value
