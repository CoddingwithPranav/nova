"""Drive Google Flow (labs.google) in a persistent Playwright profile.

Flow has no public API, so the wrapper uses the web app. Two findings shape this
client:

* Flow's session lives on `labs.google`, separate from the Google account cookies
  on `google.com`; loading only the latter silently lands on the marketing page.
* `gflow-cli`, the maintained open-source precedent, reports that Google rejects
  Playwright's bundled *Chromium* and requires a headed real Chrome. That is a
  Chromium-specific problem: headless **Firefox** with the labs.google cookies
  reaches the editor, which is what this client uses.
"""

import asyncio
import contextlib
import random
import re
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, TypeVar

from core.accounts import Account, remember
from core.browser_client import RETRY_FIRST, RETRY_MAX
from core.display import ensure_background_display
from core.firefox import WarmupResult, health_wait, warm_up
from core.firefox.profiles import logger
from core.google_session import adopt, psid, psidts, rotate
from core.idle import PageUse, browser_slot, register
from core.lease import ProfileBusyError, ProfileLease, acquire
from core.nova_browser import (
    BrowserContext,
    Page,
)
from core.nova_browser import (
    Error as PlaywrightError,
)
from core.nova_browser import (
    TimeoutError as PlaywrightTimeoutError,
)
from core.nova_browser.launcher import headroom_for, open_context, share_key
from core.stamped import StampsErrors

from . import grid, lite, rpc
from .budget import commit_current_reservation
from .direct import DirectError, FlowDirect
from .grid import Tile
from .session import (
    FLOW_HOME,
    FLOW_URL,
    SIGNED_OUT_PATH,
    FlowSession,
    account_email,
    session_for,
    session_refreshed,
    session_token,
    signed_in,
)

# Selectors read off the live editor. Flow's classes are hashed build artefacts,
# so anchor on roles and stable labels instead wherever possible.
PROMPT_BOX = '[contenteditable="true"]'
# The composer holds two "Create" buttons: `add_2 Create` opens the media picker,
# and `arrow_forward Create` submits the prompt. Verified live - clicking the
# arrow_forward one fires flowCreationAgent:streamChat and produces media, so it
# is matched by its icon rather than by document order.
# Anchored on the aria-label, which is prose Google writes for screen readers
# rather than an icon font ligature. Captured live on the rebuilt editor; the
# `arrow_forward` text is kept as a fallback because it still renders.
CREATE_BUTTON = (
    'button[aria-label="Start generation"], button:has-text("arrow_forward")'
)
# The composer carries its own model picker, and its current value decides
# whether a submit produces video or images. Defaulting to whatever the project
# was last left on is why generations came back as the wrong kind (or not at all).
# The picker's label is the currently selected model. Confirmed healthy on this
# account: veo_3_1_quality / veo_3_1_lite / veo_3_1_fast (video) and the Nano
# Banana image models. The label text is what the UI shows, e.g. "Veo 3.1 Fast".
# Captured live from the rebuilt editor. The picker is a menu trigger labelled
# for screen readers; its face carries the current family ("Omni 1.1 Flash") and
# the menu offers the four selectable families - the upsamplers in Flow's
# catalogue are not composer choices.
MODEL_PICKER = 'button[aria-label="Select model family"]'
# What a failure snapshot writes beside the screenshot: the first grid tiles,
# the composer (the prompt box's enclosing form, or its grandparent), and any
# open dialog, each under a heading so the file reads top to bottom.
SNAPSHOT_MARKUP = """() => {
  const parts = [];
  const box = document.querySelector('[contenteditable="true"]');
  const composer = box && (box.closest('form') || box.parentElement?.parentElement || box);
  parts.push('<!-- composer -->\\n' + (composer ? composer.outerHTML : '(no contenteditable found)'));
  for (const d of document.querySelectorAll('[role="dialog"], [role="alertdialog"]'))
    parts.push('<!-- dialog -->\\n' + d.outerHTML);
  parts.push('<!-- grid -->\\n' + [...document.querySelectorAll('flow-grid-tile-container')]
    .slice(0, 4).map(c => c.outerHTML).join('\\n\\n'));
  return parts.join('\\n\\n');
}"""
# Flow's own low-balance banner over the grid ("You're running low on Google
# Flow credits..."). Logged, never dismissed.
READ_CREDIT_BANNER = """() => {
  const el = [...document.querySelectorAll('body *')].find(e =>
    e.children.length === 0 && /running low on .*credits/i.test(e.textContent || ''));
  return el ? (el.textContent || '').replace(/\\s+/g, ' ').trim() : null;
}"""
# Anything Flow has put in front of the composer: an open dialog, or a visible
# element carrying its "unusual activity" wording. Read, logged, never clicked.
READ_BLOCKERS = """() => {
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const text = el => (el.innerText || '').replace(/\\s+/g, ' ').trim();
  const out = [];
  for (const d of document.querySelectorAll('[role="dialog"], [role="alertdialog"]'))
    if (visible(d)) out.push('dialog: ' + text(d));
  for (const el of document.querySelectorAll('body *'))
    if (el.children.length === 0 && visible(el) &&
        /unusual activity|help center/i.test(el.textContent || ''))
      out.push('notice: ' + text(el.parentElement || el));
  return [...new Set(out)].filter(Boolean);
}"""
# Flow's "what's new" modal ("Introducing Omni 1.2!" … View all changelogs /
# Get started), shown once per account after a release. It covers the composer,
# so every submit on that account failed at "focus the prompt box" until a
# person closed it (2026-11-07). Only a dialog that *announces* something and
# says nothing about the account is answered — a flag, a limit or a sign-in is
# still read and logged by READ_BLOCKERS, never clicked. Marks the button so the
# click is a real one rather than a scripted `click()`.
MARK_ANNOUNCEMENT_DISMISS = """() => {
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  for (const d of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
    if (!visible(d)) continue;
    const said = (d.innerText || '').replace(/\\s+/g, ' ');
    if (!/\\bintroducing\\b|what['’]s new|changelog/i.test(said)) continue;
    if (/unusual activity|credits? (left|remaining)|out of credits|limit|sign in|verify/i.test(said)) continue;
    const button = [...d.querySelectorAll('button')].find(b =>
      visible(b) && /^(get started|got it|close|dismiss|maybe later|continue|ok)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
    if (!button) continue;
    button.setAttribute('data-nova-dismiss', '1');
    return said.slice(0, 120);
  }
  return null;
}"""
ANNOUNCEMENT_DISMISS = '[data-nova-dismiss="1"]'
MODEL_OPTION = '[role="menuitem"]'
# Omni 1.2's clip length is a slider, not the 4/6/8/10 s toggles 1.1 had
# (captured live 2026-11-07): `mat-slider.duration-slider`, one thumb with
# positions 0-12 in one-second steps, labelled beside it "Length N sec" - 3 s
# at the left end, 15 s at the right. The panel's cost line follows it
# ("Generating will use 60 credits" at 15 s, 720p).
LENGTH_SLIDER = "mat-slider.duration-slider input[type=range]"
READ_LENGTH = """el => {
  let box = el.closest('mat-slider');
  for (let i = 0; i < 6 && box && !/Length\\s*\\d+\\s*sec/i.test(box.innerText || ''); i++) box = box.parentElement;
  const m = /Length\\s*(\\d+)\\s*sec/i.exec((box && box.innerText) || '');
  return m ? Number(m[1]) : null;
}"""


def model_candidates(model: str) -> list[str]:
    """The family to pick. Omni 1.2 or nothing: no stand-in (operator, 2026-11-07)."""
    return [model]
# `button:text-is("Agent")` matched **nothing** on the rebuilt editor, so
# `mode="direct"` silently did nothing at all. The chip carries its own class and
# reports its state in `aria-pressed`, which is what makes setting it idempotent.
# Flow's own default is now agent mode *off*, which is the mode plain generation
# was verified working in.
AGENT_TOGGLE = "button.agent-mode-chip"
# The chat panel a project left in agent mode shows in place of the composer.
AGENT_PANEL_CLOSE = '.agent-panel-header button[aria-label="Close"]'
# Where the creation agent renders its conversational replies.
AGENT_REPLY = '[class*="message"], [class*="chat"], [class*="response"]'
# Before spending credits the agent asks "Would you like me to kick off this
# generation, costing N credits?" and then waits. Without clicking Approve
# nothing is ever generated - this is why submissions ran to timeout having
# silently done nothing at all.
# Flow renders these with their icon name in the text ("check Approve"), so an
# exact-text match never fires - substring matching is required. "Approve, do not
# ask again" is excluded: that would permanently change the account's setting.
# Flow's agent chooses the model from the wording of the prompt: a bare scene
# description produces a still image, while explicitly asking for a video makes
# it propose a Veo/video model. The route's intent has to be stated.
# The length rides in the wording *as well*, when the caller named one - the
# settings panel is what actually decides it (lesson 101), and the two must agree.
# With no length requested the prompt says nothing about one, because the panel
# keeps whatever it was last set to and claiming "10-second" over a panel pinned
# to 8s is simply a lie to the agent reading it.
# The settings panel's first toggle group, captured live: `Image` / `Video`. It,
# not the prompt, is what decides which kind of model runs.
KIND_TOGGLES = {"video": "Video", "image": "Image"}
# What the saved bytes have to look like for each kind. The final arbiter of what
# a generation actually produced.
VIDEO_EXTENSIONS = frozenset({".mp4", ".webm"})

KIND_PROMPTS = {
    "video": "Generate a{length} video: {prompt}",
    "image": "Generate an image: {prompt}",
}

APPROVE_BUTTON = (
    'button:has-text("Approve"):not(:has-text("do not ask")), '
    '[role="button"]:has-text("Approve"):not(:has-text("do not ask"))'
)

# --- Flow's private API, captured from the live app -------------------------
#
# AGENT MODE (why UI automation alone does not produce a clip): this project's
# composer ("What do you want to create?") submits to
#   POST /v1/flowCreationAgent:streamChat?alt=sse
# a conversational agent that decides what to build, NOT a direct render call.
# Nothing appears as a <video> on the page in response, so waiting for one times
# out. Driving Flow properly means either switching the composer out of Agent
# mode, or speaking to the agent/generation API directly.
#
# The generation API itself is reachable and accepts our credentials:
#   POST https://aisandbox-pa.googleapis.com/v1/video:batchAsyncGenerateVideoText
#   headers: Authorization: Bearer ya29...        (captured from any page request
#                                                  to aisandbox-pa; see below)
#            Content-Type: text/plain;charset=UTF-8
#            Origin/Referer: https://labs.google
#   body:    {"clientContext": {"tool": "PINHOLE", "projectId": <uuid>},
#             "requests": [{"aspectRatio": ..., "seed": ..., "videoModelKey": ...,
#                           "textInput": {"prompt": ...},
#                           "metadata": {"sceneId": ...}}]}
#   -> returns operations to poll, plus remainingCredits.
#
# A randomly generated sceneId returns 404 "Requested entity was not found"
# (NOT 401), which proves the auth path works and means the scene must already
# exist in the project. The web API key the app uses for unauthenticated calls
# is embedded in the page source (a public client identifier, not a user
# credential, so it is deliberately not reproduced here), but /v1/credits
# rejects it with
# "API keys are not supported by this API" - the Bearer token is what counts.
API_HOST = "https://aisandbox-pa.googleapis.com"
GENERATE_VIDEO_ENDPOINT = f"{API_HOST}/v1/video:batchAsyncGenerateVideoText"
AGENT_CHAT_ENDPOINT = f"{API_HOST}/v1/flowCreationAgent:streamChat"
CLIENT_TOOL = "PINHOLE"
# There is no longer an `input[type="file"]` anywhere in the editor's DOM - the
# old selector timed out for 60s on every image request. Reference images now go
# through this button's menu, which opens a native file chooser (accepting
# multiple files); Playwright intercepts that with `expect_file_chooser`.
ADD_INGREDIENTS = 'button[aria-label="Add ingredients to the prompt box"]'
# Scoped to the open overlay panel, and to role=menuitem only: the left nav
# rail's "Uploads" tab is a `<button>` (and an `<li>`) whose text also matches
# "Upload" as a substring, sits earlier in the DOM than the menu CDK appends,
# and has no `role=menuitem` - so the old document-wide, three-way selector
# always resolved `.first` to the nav tab. Confirmed live (2026-10-14): a
# screenshot showed the real "Upload" item open top-right while the selector
# was clicking the sidebar at (16, 340), which opened the Uploads *tab* and
# never fired a filechooser - no error, just silence, for every retry.
UPLOAD_ITEM = '.cdk-overlay-pane [role=menuitem]:has-text("Upload")'
# What that menu offers, captured live: Upload, New collection, Create character,
# New scene. "Create character" is Flow's own first-class character feature.
# The settings panel decides the output kind, resolution, aspect ratio and clip
# length - and it outranks the prompt's wording. Its trigger's own face
# summarises the current state ("Video - 720p - 8s"), which is worth reading when
# a generation comes back the wrong shape.
# The project header's own upload menu. The composer's "Add ingredients" button
# disappears in Frames mode, so this is the only upload path that always exists.
ADD_MEDIA_MENU = 'button[aria-label="Add media menu"]'
# Flow's image-to-video, captured live: inside Video mode a toggle group offers
# `Frames` (a first/last frame to animate) or `Ingredients` (reference images for
# style and subject). They are different features - attaching to Ingredients and
# calling it image-to-video animates nothing.
FRAME_SOURCE = "Frames"
INGREDIENT_SOURCE = "Ingredients"
# The settings that decide *what* comes back; a request fails without them. The
# rest (duration, resolution, ratio, count, model) are best-effort preferences.
# `model` and `duration` too since 2026-11-07: every video is Omni 1.2 at 15 s,
# and a render on another family or length is a failure, not a preference.
# How long the clip from Flow's own retry button is waited for: a render takes
# about two minutes, and past five the operator calls a Flow render stuck.
RETRY_WAIT_MS = 5 * 60_000
REQUIRED_SETTINGS = frozenset({"kind", "source", "model", "duration"})
# The empty first/last frame slots. The bar reads "Start / swap_horiz / End".
EMPTY_CHIP = ".empty-chip"
# Each frame slot, Start first and End second (captured live 2026-10-02): an
# empty one holds `.empty-chip` ("Start" / "End"), a filled one an image chip.
FRAME_SLOT = "flow-ingredient-bar .frame-trigger"
FRAME_SLOT_NAMES = ("first", "last")
# Ingredients mode, captured live 2026-10-02: the composer's "+" opens the
# project's asset picker; a row is chosen by its file name and, when it is not
# already the highlighted one, confirmed with "Add to prompt". Each reference
# then sits in the prompt's ingredient bar as one chip, which is what a
# successful attach is counted by. Flow takes three at most.
ASSET_PICKER_ITEM = ".cdk-overlay-container .asset-item"
DETAIL_ADD_TO_PROMPT = ".detail-add-to-prompt-btn"
INGREDIENT_CHIP = 'flow-ingredient-bar button[aria-label="Ingredient"]'
MAX_INGREDIENTS = 3
# Flow's "We noticed some unusual activity" tile. A first one is retried from a
# fresh page after this pause (seconds); a second is the account being flagged.
UNUSUAL_ACTIVITY = "unusual activity"
# Flow's own word that an account is spent - its credits gone, or its daily
# limit reached. That message, not a count kept here, retires the account:
# the operator's rule is one account until Flow says it is done (2026-10-31).
SPENT_WORDS = re.compile(
    r"out of credits|not enough credits|insufficient credits|run out of credits|no credits left|"
    r"daily (generation |video )?limit|reached (your|the) (daily |generation )?limit|limit reached|"
    r"try again tomorrow|come back tomorrow",
    re.IGNORECASE,
)
# Only where Flow speaks for itself - dialogs, alerts, status lines, toasts and
# overlays - never an editable box, and never text the prompt itself contains:
# a prompt reading "a shop that ran out of credits" is shown back on the page,
# and matching it retired a working account (security review, 2026-10-31).
READ_SPENT = """([pattern, prompt]) => {
  const re = new RegExp(pattern, 'i');
  const norm = (t) => (t || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const asked = norm(prompt);
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const surfaces = '[role="dialog"], [role="alertdialog"], [role="alert"], [role="status"], '
    + '.cdk-overlay-container, mat-snack-bar-container, [class*="snack"], [class*="toast"]';
  for (const root of document.querySelectorAll(surfaces)) {
    for (const el of [root, ...root.querySelectorAll('*')]) {
      if (el.children.length > 3 || !visible(el)) continue;
      if (el.closest('textarea, input, [contenteditable="true"], [contenteditable=""]')) continue;
      const text = norm(el.innerText);
      if (!text || text.length >= 400 || !re.test(text)) continue;
      if (asked && (asked.includes(text) || text.includes(asked.slice(0, 60)))) continue;
      return text;
    }
  }
  return null;
}"""
UNUSUAL_ACTIVITY_PAUSE = (45.0, 90.0)
# The failed tile's retry: an icon button (refresh, undo, delete) with no label
# but its ligature, found inside the nearest box around the refusal's text.
RETRY_FAILED_TILE = (
    "xpath=//*[contains(text(), 'unusual activity')]"
    "/ancestor::*[.//mat-icon[normalize-space()='refresh']][1]"
    "//button[.//mat-icon[normalize-space()='refresh']]"
)
# The picker the Start chip opens. It has no file input at all - it only lists
# media already in the project, which is why an upload has to happen first.
FRAME_PICKER = '.cdk-overlay-container:has-text("Select a frame image")'
ASSET_ITEM = ".asset-item"
ADD_TO_PROMPT = 'button:has-text("Add to prompt")'
# Flow asks the uploader to affirm they have the rights to an image, once per
# upload, as a modal. Until it is answered its backdrop blocks every control on
# the page - which is what made image-to-video fail on the settings panel.
UPLOAD_CONSENT = (
    '.mat-mdc-dialog-panel button:has-text("I agree"), '
    '[role="dialog"] button:has-text("I agree")'
)

# Angular Material's modal backdrop. Escape does *not* reliably dismiss it, and
# while it is up it intercepts every click on the page underneath.
OVERLAY_BACKDROP = ".cdk-overlay-backdrop"

SETTINGS_TRIGGER = 'button[aria-label="Settings trigger"]'
# Angular Material radios. The visible label is a nested span; the control is the
# button around it, and `aria-checked` is what says which is selected. Groups sit
# side by side, so `Video` and `Ingredients` are both checked at once.
SETTING_TOGGLE = 'button.mat-button-toggle-button[role="radio"]'
TOGGLE_LABEL = "span.toggle-text"
RESULT_VIDEO = "video"
DOWNLOAD_BUTTON = 'button:has-text("Download")'
# Shown instead of the app when the labs.google session is missing or expired.
# The editor serves from flow.google.com now; labs.google keeps the marketing
# page these markers were read off, so both are checked.
SIGNED_OUT_MARKERS = (
    'button:has-text("Create with Google Flow")',
    'a:has-text("Try in Google Flow")',
    'a:has-text("Sign in")',
    'button:has-text("Sign in")',
)


T = TypeVar("T")

# Rotation first, then Firefox: see `renew()`.
RENEWALS_ON_START = 2
# Google's in-page login rotation: the page that runs it and the call it makes.
ROTATION_ENDPOINT = re.compile(r"^https://accounts\.google\.com/RotateCookies")


async def _refuse_rotation(route: Any) -> None:
    await route.abort()


class BrowserUnavailableError(RuntimeError):
    pass


class NoSessionError(BrowserUnavailableError):
    """The profile holds no Flow session at all: a person signs it in."""


class SessionExpiredError(BrowserUnavailableError):
    """Flow rendered signed-out despite a locally readable cookie file.

    Distinct from a plain `BrowserUnavailableError` because it is recoverable in
    one specific way: forcing Firefox to reload the page renews Google's session
    cookies on disk, which a fresh `renew()` then picks up. A generic timeout or
    a moved selector is not this - those must not trigger a browser relaunch.
    """


class OutOfCreditsError(BrowserUnavailableError):
    """The account's balance is below what one video costs; nothing was sent.

    Raised before the composer is touched, so no slot is spent and the job can
    go to another account. The message carries "out of credits" so the pool's
    `looks_rejected` rests the account until the next check.
    """


class WrongMediaKindError(RuntimeError):
    """Flow generated a different media kind than the route asked for."""


class AgentDeclinedError(RuntimeError):
    """Flow's agent answered in words instead of generating anything."""


class GenerationFailedError(RuntimeError):
    """Flow marked this generation "Failed" in the grid, with its own reason.

    The message carries Flow's sentence verbatim, so a rejection ("We noticed
    some unusual activity") is recognised by the pool's `looks_rejected` and
    cools the account off, while a plain failure is just a failure. Before this
    the only signal was the timeout, a quarter of an hour later, and the account
    stayed in rotation for the next job.
    """


def _needs_person(exc: BaseException) -> bool:
    """A start failure only a person can fix: no session, an expired one, no
    project, no credits. Everything else - a browser killed mid-launch, a page
    that timed out - is retried on its own (`FlowClient._record_start_failure`)."""
    if isinstance(exc, (SessionExpiredError, OutOfCreditsError)):
        return True
    if isinstance(exc, BrowserUnavailableError):
        detail = str(exc)
        return "no Flow project" in detail or isinstance(exc, NoSessionError)
    return False


def _without_prompt(text: str, prompt: str) -> str:
    """`text` with the submitted prompt taken out: a failed tile shows the prompt too."""
    squash = lambda value: " ".join((value or "").split()).lower()  # noqa: E731
    text, prompt = squash(text), squash(prompt)
    return text.replace(prompt, " ") if prompt else text


def _model_name(text: str) -> str:
    """A model menu label without its leading emoji or icon ligature: "🍌 Nano Banana 2.1" → "Nano Banana 2.1"."""
    return re.sub(r"^[^0-9A-Za-z]+", "", text.strip())


class FlowClient(StampsErrors):
    @property
    def shared_browser_key(self) -> str | None:
        """The running Nova Browser Flow's accounts share (`core.idle`)."""
        return share_key("flow")

    def launch_headroom(self) -> int | None:
        return headroom_for("flow")

    def __init__(
        self,
        *,
        account: Account,
        output_dir: Path,
        headless: bool = True,
        locale: str = "en-US",
        timeout: float = 300,
        video_timeout: float = 900,
        min_credits: int = 0,
        display: str | None = None,
        unusual_activity_retries: int = 1,
        lite_mode: bool = False,
        submit_concurrency: int = 1,
        lite_grace: float = 20.0,
        lite_poll: float = lite.POLL_SECONDS,
    ) -> None:
        self.account = account
        # Flow lite (`lite.py`): the page only submits, and loads only what a
        # submit needs; the clip is collected over HTTP.
        self.lite = lite_mode
        self.submit_concurrency = max(1, int(submit_concurrency))
        self.lite_grace = max(0.0, float(lite_grace))
        self.lite_poll = max(1.0, float(lite_poll))
        # True while a lite render is collected over HTTP: the compose lock is
        # held (one composer per account) but no page is, so the reaper may
        # close this account's context around it.
        self._waiting_http = False
        self._asked = ""
        # How many times a generation Flow refused for "unusual activity" is
        # tried again from scratch before the refusal is reported (and the
        # account benched). `FLOW_UNUSUAL_ACTIVITY_RETRIES`; 0 restores the old
        # behaviour of benching on the first.
        self.unusual_activity_retries = max(0, int(unusual_activity_retries))
        # Headed on a background X display (`FLOW_HEADED_DISPLAY`), instead of
        # headless — a headless browser is one more automation signal.
        self.display = display
        # Below this balance a video is not attempted here; see `_refuse_if_broke`.
        self.min_credits = max(0, int(min_credits))
        self.profile_dir = account.profile_dir
        self.output_dir = output_dir.resolve()
        # May be None until the first start(): a project belongs to one account, so
        # each client finds its own rather than sharing a configured URL.
        self.project_url = account.project_url
        self.headless = headless
        self.locale = locale
        self.timeout_ms = int(timeout * 1000)
        self.video_timeout_ms = int(video_timeout * 1000)
        self.context: BrowserContext | None = None
        self.start_error: str | None = None
        # Whether `start_error` is the kind that clears itself (a browser killed
        # mid-launch, a timeout), and when to try again. See `_record_start_failure`.
        self._start_transient = False
        self._retry_at = 0.0
        self._retry_delay = RETRY_FIRST
        self.authentication = "persistent-browser-profile"
        self.last_warmup: WarmupResult | None = None
        self._session_token: str | None = None
        self._psidts: str | None = None
        self._psid: str | None = None
        self._lease: ProfileLease | None = None
        self._start_lock = asyncio.Lock()
        # One generation at a time *per account*. The project has a single
        # composer, and a result is detected as "a tile that was not in the
        # snapshot" - so two concurrent generations both claim the first tile to
        # finish and one returns the other's clip. Queueing is why /v1/video is a
        # job in the first place. Different accounts run in parallel freely.
        self._compose_lock = asyncio.Lock()
        # Open pages and last use, for `core.idle`'s reaper.
        self.use = PageUse()
        # Told every credit balance this client reads (`_saw_credits`); the app
        # points it at the video budget, which keeps the last one per account
        # for `/v1/limits` and the lab's Overview.
        self.on_credits: Callable[[str, int], None] | None = None
        register(self)

    @property
    def id(self) -> str:
        return self.account.id

    def _saw_credits(self, balance: int | None) -> None:
        if balance is None or self.on_credits is None:
            return
        try:
            self.on_credits(self.account.id, balance)
        except Exception as exc:  # noqa: BLE001 - a balance nobody records never stops a render
            logger.debug(f"Could not record the Flow balance of {self.account.id}: {exc}")

    # -- lifecycle ---------------------------------------------------------

    async def _load_session(
        self,
        *,
        stale: str | None = None,
        wait: float | None = None,
        force: bool = False,
        refresh: bool = False,
    ) -> FlowSession | None:
        """Read the Flow session, opening Firefox on labs.google if it is stale.

        A closed Firefox leaves an expired NextAuth token on disk, and re-reading
        that file can never recover - the browser has to load the tool again.
        `warm_up` rate-limits itself, so a retry loop cannot spawn windows. Only
        the *user's* Firefox is opened - on this account's own profile, since a
        bare `firefox` with several profiles stops at the profile picker -
        never `self.profile_dir`, this wrapper's Playwright profile.

        `refresh` opens Firefox even though a session is readable: the caller
        already knows the cookies it holds are being refused.
        """
        cookie_file = self.account.cookie_file
        session = await asyncio.to_thread(session_for, cookie_file)
        # `stale is None` is a first start: a readable session is used as it
        # is. Comparing tokens there read every flow.google.com account - which
        # carries no labs.google NextAuth token, so None == None - as stale,
        # and every Flow start first ran a whole headless Firefox on the
        # profile (~40 s on one core, profile-2, 2026-10-31). The page itself
        # proves the login; a refused one comes back through `renew()`.
        if not refresh and session is not None and (stale is None or session_token(session) != stale):
            return session
        self.last_warmup = await warm_up(
            FLOW_URL,
            profile=cookie_file.parent,
            ready=lambda: session_refreshed(stale, cookie_file),
            wait=wait,
            force=force,
        )
        if not self.last_warmup.launched:
            return session
        return await asyncio.to_thread(session_for, cookie_file)

    async def start(self, *, wait: float | None = None, force: bool = False, renew: bool = True) -> None:
        """Bring the browser up, opening Firefox on labs.google if it is needed.

        `force` bypasses the warm-up's anti-spam cooldown. A request path passes it
        because the caller is explicitly asking for work: the cooldown exists to
        stop a *background* retry loop opening a browser every minute, and the
        gateway's own start-up warm-up otherwise claims it for five minutes, during
        which every video request failed without ever opening a tab.
        """
        self.use.touch()
        if self.context is not None:
            return
        async with self._start_lock:
            if self.context is not None:
                return
            try:
                self.profile_dir.mkdir(parents=True, exist_ok=True)
                self.output_dir.mkdir(parents=True, exist_ok=True)
                session = await self._load_session(wait=wait, force=force)
                if session is None:
                    raise NoSessionError(self._no_session_guidance())
                async with browser_slot(self):
                    # Before launching, not after: two contexts on one profile die on
                    # a browser lock, and the lease says which account is stuck.
                    self._lease = await asyncio.to_thread(
                        acquire, self.profile_dir, account_id=self.account.id
                    )
                    # Nova Browser: the stock Firefox, every Flow account a jar in
                    # one process; it answers navigator.webdriver itself.
                    headed = bool(self.display and not self.headless)
                    if headed:
                        ensure_background_display(self.display)
                    self.context = await open_context(
                        self, "flow", self.profile_dir, headless=not headed, locale=self.locale, gated=False,
                        viewport={"width": 1600, "height": 900},
                        env={"DISPLAY": self.display} if headed else None,
                    )
                self.context.set_default_timeout(self.timeout_ms)
                # Google's pages rotate the login from inside the browser within
                # seconds (measured: RotateCookiesPage at 3s). Here that value
                # would live only in this context's memory and supersede the
                # user's Firefox copy - signing Firefox out. The profile's own
                # rotator is `core.google_session`, never this browser.
                await self.context.route(ROTATION_ENDPOINT, _refuse_rotation)
                if self.lite:
                    await lite.install_blocks(self.context)
                await self._install_session(session)
                await self._identify()
                await self._probe(renew=renew)
                self.authentication = session.source
                self._clear_start_failure()
            except ProfileBusyError as exc:
                await self.close()
                self._record_start_failure(str(exc), transient=True)
                raise BrowserUnavailableError(self.start_error) from exc
            except (BrowserUnavailableError, PlaywrightError, OSError) as exc:
                logger.opt(exception=exc).warning(f"Flow account {self.account.id} did not start: {type(exc).__name__}: {exc}")
                await self.close()
                self._record_start_failure(
                    str(exc)
                    if isinstance(exc, BrowserUnavailableError)
                    else self._startup_guidance(exc),
                    transient=not _needs_person(exc),
                )
                raise BrowserUnavailableError(self.start_error) from exc

    def _record_start_failure(self, error: str, *, transient: bool) -> None:
        """Remember why the browser did not start, and whether it clears itself.

        A failed start used to stay failed: `state()` read `start_error` as
        "not ready", `usable_ids` left the account out, and the queue only ever
        picks usable accounts - so nothing tried it again until a sign-in or a
        restart. On nova (2026-10-03) the kernel's OOM killer took Firefoxes
        mid-launch and fourteen of nineteen accounts sat out for nine hours
        with their sessions fine. A transient failure is now tried again after
        a backoff (`RETRY_FIRST`, doubling to `RETRY_MAX`); a session that
        needs a person stays out until one acts.
        """
        self.start_error = error
        self._start_transient = transient
        self._retry_at = time.monotonic() + self._retry_delay
        self._retry_delay = min(RETRY_MAX, self._retry_delay * 2)

    def _clear_start_failure(self) -> None:
        self.start_error = None
        self._start_transient = False
        self._retry_at = 0.0
        self._retry_delay = RETRY_FIRST

    def retry_due(self, now: float | None = None) -> bool:
        """A transient start failure whose backoff has run out: worth trying again."""
        return (
            self.start_error is not None
            and self._start_transient
            and (time.monotonic() if now is None else now) >= self._retry_at
        )

    def _no_session_guidance(self) -> str:
        """Why there is no session, including what opening Firefox achieved.

        Without the warm-up's own account of itself this said "sign in at
        labs.google" on a headless host with no browser to sign in with, and on a
        machine where Firefox was never launched at all - three different problems
        wearing the same message.
        """
        base = (
            "No signed-in Flow session was found in Firefox. Sign in at "
            "https://labs.google/fx/tools/flow in Firefox, or set "
            "FIREFOX_PROFILE_DIR to the profile that holds the session."
        )
        if self.last_warmup is None:
            return base
        opened = (
            "opened Firefox" if self.last_warmup.launched else "did not open Firefox"
        )
        return f"{base} (The wrapper {opened}: {self.last_warmup.detail})"

    @staticmethod
    def _startup_guidance(exc: Exception) -> str:
        # Never an empty reason: a bare TimeoutError() read "Could not start
        # the Flow browser: " and said nothing (nova, 2026-10-31).
        message = str(exc).strip() or type(exc).__name__
        lowered = message.lower()
        if "already running" in lowered or ("profile" in lowered and "lock" in lowered):
            return (
                "The Flow browser profile is locked by another process. Another copy "
                "of this gateway is probably already running against the same "
                "FLOW_PROFILE_DIR - stop it, or use a different profile directory."
            )
        return f"Could not start the Flow browser: {message}"

    async def close(self) -> None:
        if self.context is not None:
            # A newer Google session this browser was handed would otherwise die
            # with it, and the profile's older copy then be refused (the 401s of
            # 2026-10-18). The reaper closes accounts that are only waiting, and a
            # failed job never reached the harvest after a success.
            await self._harvest_session()
            with contextlib.suppress(PlaywrightError):
                await self.context.close()
            self.context = None
        if self._lease is not None:
            self._lease.release()
            self._lease = None

    async def _install_session(self, session: FlowSession) -> None:
        if self.context is None:
            raise BrowserUnavailableError("Flow browser is not running")
        await self.context.add_cookies(session.cookies)
        self._session_token = session_token(session)
        self._psidts = psidts(session.cookies)
        self._psid = psid(session.cookies)

    async def _harvest_session(self) -> None:
        """Keep any newer Google session this browser was handed (`adopt`).

        Google hands a working browser a fresh `__Secure-1PSIDTS` even with
        `RotateCookies` refused here; kept only in this context, it made the
        profile's own copy stale and Gemini refused it. Never raises: a
        session not kept is the state before this existed, not a failure.
        """
        if self.context is None:
            return
        try:
            cookies = await self.context.cookies(["https://www.google.com", "https://accounts.google.com"])
        except Exception:  # noqa: BLE001 - a closed or odd context keeps nothing
            return
        current = psidts(cookies)  # type: ignore[arg-type]
        if current is None or current == self._psidts:
            return
        try:
            await asyncio.to_thread(adopt, self.account.cookie_file, cookies, holder=f"Flow ({self.account.id})")  # type: ignore[arg-type]
        except Exception as exc:  # noqa: BLE001
            logger.debug(f"Could not keep the newer Google session for {self.account.id}: {exc}")
        # This context holds it either way; do not re-install the older one over it.
        self._psidts = current

    def _unchanged(self, cookies: list[dict[str, Any]]) -> bool:
        """Whether `cookies` is the same login already installed.

        Checks both halves: a re-auth can reissue `__Secure-1PSID` without
        rotating `__Secure-1PSIDTS`, and comparing only the latter would then
        report a genuine new login as "nothing changed."
        """
        return psidts(cookies) == self._psidts and psid(cookies) == self._psid

    async def renew(self) -> bool:
        """Get this account a working Google session again, cheapest way first.

        1. Re-read the Firefox profile: whoever rotates the login (Firefox
           itself, or the session keeper) has usually already moved it on.
        2. Rotate it with Google directly - one POST, no browser - which also
           writes the new value back into the profile. Skipped while Firefox
           is running, because then Firefox is the one rotating.
        3. Only then load Flow in this account's Firefox profile.

        Returns whether different cookies were installed; a False here means
        another attempt would be identical to the one that just failed.
        """
        if self.context is not None and (
            await self._sync_session() or await self._rotate_session()
        ):
            return True
        # Forced: this runs because a request has already failed, so the cooldown
        # would only guarantee the retry is as useless as the first attempt.
        session = await self._load_session(
            stale=self._session_token, force=True, refresh=True
        )
        if session is None or self.context is None:
            return False
        if self._unchanged(session.cookies) and session_token(session) == self._session_token:
            return False
        await self._install_session(session)
        self.authentication = session.source
        return True

    async def _sync_session(self) -> bool:
        """Install the profile's current login if it has moved on since the last.

        Cheap - a cookie file read - so it runs before every operation: the
        login is rotated by someone else now, and presenting a superseded value
        is exactly what gets a session refused.
        """
        if self.context is None:
            return False
        current = await asyncio.to_thread(session_for, self.account.cookie_file)
        if current is None or self._unchanged(current.cookies):
            return False
        await self._install_session(current)
        self.authentication = current.source
        return True

    async def _rotate_session(self) -> bool:
        rotated = await rotate(self.account.cookie_file)
        if rotated is None or self._unchanged(rotated):
            return False
        await self._install_session(
            FlowSession(cookies=rotated, profile_path=self.account.cookie_file)
        )
        return True

    async def _identify(self) -> None:
        """Learn who this profile is signed in as, and which project it uses.

        Both are cached on disk, so this costs a page load on the first start and
        nothing afterwards. The email is what makes `/v1/accounts` legible - an
        account whose id is a profile directory tells the caller nothing about
        which Google account is about to spend credits.
        """
        if self.account.email and self.project_url:
            return
        page = await self._new_page()
        try:
            project_url = self.project_url
            if not project_url:
                project_url = await grid.resolve_project(page, FLOW_HOME)
                if not project_url:
                    raise BrowserUnavailableError(
                        f"Account {self.account.id!r} has no Flow project and one "
                        "could not be created. Open https://flow.google.com and "
                        "make a project, or pin one with FLOW_ACCOUNTS."
                    )
                self.project_url = project_url
            email = self.account.email
            if not email:
                if FLOW_HOME not in page.url:
                    await page.goto(
                        FLOW_HOME, wait_until="commit", timeout=self.timeout_ms
                    )
                    await page.wait_for_timeout(3_000)
                email = await account_email(page)
            self.account = remember(
                self.account, email=email, project_url=self.project_url
            )
        finally:
            await page.close()

    async def _probe(self, *, renew: bool = True) -> None:
        """Confirm the freshly-started browser is actually signed in.

        `start()` only checks the *file* is readable before launching; Google can
        still refuse those cookies, typically because a newer `__Secure-1PSIDTS`
        has been issued elsewhere. Up to two renewals are tried, and `renew()`
        escalates on its own: re-read the profile, then rotate with no browser,
        then load Flow in this account's Firefox profile.
        """
        if self.lite and self.project_url and await self._probe_http():
            return
        page = await self._new_page()
        try:
            # A status read passes renew=False: it reports a signed-out
            # session instead of rotating it — rotating is what signs the
            # user's own copy out (see `probe`).
            for attempt in range(RENEWALS_ON_START + 1 if renew else 1):
                try:
                    await self._open_project(page)
                    break
                except SessionExpiredError:
                    if not renew or attempt == RENEWALS_ON_START:
                        raise
                    logger.warning(
                        f"Flow account {self.account.id} came up signed out; "
                        "refreshing its Google session and retrying."
                    )
                    if not await self.renew():
                        raise
        finally:
            await page.close()

    async def _probe_http(self) -> bool:
        """Lite: prove the login with one GET of the project page, no Flow app loaded.

        The page carries the app's tokens only for a signed-in account
        (`direct.page_tokens`), in ~0.6 s where loading the app to look is a
        full page load on a busy core - the start the pool's 120 s limit kept
        cutting off (nova, 2026-10-31). False sends the start to the page check,
        which renews a session that is really signed out.
        """
        try:
            direct = await self._direct()
        except BrowserUnavailableError:
            return False
        try:
            await direct._tokens(fresh=True)
            return True
        except DirectError as exc:
            logger.info(f"Flow lite: {self.account.id} not proved signed in over HTTP ({exc}); checking the page.")
            return False
        finally:
            await direct.aclose()

    async def _new_page(self) -> Page:
        if self.context is None:
            raise BrowserUnavailableError("Flow browser is not running")
        return self.use.opened(await self.context.new_page())

    def running(self) -> bool:
        return self.context is not None

    def busy(self) -> bool:
        """Rendering or holding a page: never closed idle. Not the start lock -
        the reaper holds that itself while it closes."""
        return self.use.busy or (self._compose_lock.locked() and not self._waiting_http)

    async def _open_project(self, page: Page) -> None:
        try:
            # Flow's bundle is heavy; `commit` avoids waiting on assets that never
            # settle, and the prompt box is the real readiness signal.
            await page.goto(
                self.project_url, wait_until="commit", timeout=self.timeout_ms
            )
            await page.wait_for_selector(PROMPT_BOX, timeout=self.timeout_ms)
        except PlaywrightTimeoutError as exc:
            if await self._looks_signed_out(page):
                raise SessionExpiredError(
                    f"Flow served its marketing page instead of the project for "
                    f"account {self.account.id!r}, so that Google session is missing "
                    "or expired. Sign in at https://flow.google.com in the Firefox "
                    f"profile {self.account.cookie_file.parent}, then retry."
                ) from exc
            raise BrowserUnavailableError(
                f"The Flow prompt box ({PROMPT_BOX}) never appeared. Set "
                "FLOW_HEADLESS=false once to see what the page is showing."
            ) from exc
        if await self._looks_signed_out(page):
            raise SessionExpiredError(
                f"Flow loaded signed out for account {self.account.id!r}. Sign in at "
                f"https://flow.google.com in the Firefox profile "
                f"{self.account.cookie_file.parent}, then retry."
            )

    @staticmethod
    async def _looks_signed_out(page: Page) -> bool:
        """Whether the loaded page belongs to nobody.

        The account avatar is the positive signal and it is checked first: the
        marketing copy below still renders on some signed-in surfaces, so a
        marker match alone was never proof of being signed out.

        And *nothing* is not proof either: a page showing neither an avatar
        nor a sign-in prompt is a page still loading. Signed out means a
        sign-in prompt on the page or Flow's signed-out URL; otherwise the
        page is unknown, which the caller reports as a `BrowserUnavailableError`.
        """
        if await signed_in(page):
            return False
        if SIGNED_OUT_PATH in page.url:
            return True
        for marker in SIGNED_OUT_MARKERS:
            if await page.locator(marker).count():
                return True
        return False

    # -- state -------------------------------------------------------------

    async def health(self) -> dict[str, Any]:
        if self.context is None:
            # Recover in-band, but with a bounded wait: the full warm-up timeout
            # would hang /health, and a second call picks up anything slower.
            with contextlib.suppress(BrowserUnavailableError):
                await self.start(wait=health_wait())
        ready = self.context is not None and self.start_error is None
        return {
            "status": "ok" if ready else "unavailable",
            "ready": ready,
            "provider": "google-flow",
            "account": self.account.id,
            "email": self.account.email,
            "authentication": self.authentication,
            "project_url": self.project_url,
            "browser_warmup": self.last_warmup.as_dict() if self.last_warmup else None,
            "detail": self.start_error,
        }

    def session_available(self) -> bool:
        """Whether this account's profile still holds a Google session.

        A cookie read, not a browser launch: `/health` must be able to say
        whether an account could work without starting one browser per account
        every time something polls it.
        """
        return session_for(self.account.cookie_file) is not None

    async def probe(self) -> dict[str, Any]:
        """Actually try this account, and say what happened.

        `state()` answers "without starting anything" — for Flow that is
        `start_error is None and a cookie row exists`, which reported fourteen
        accounts as having a session while none of them could open a project,
        and reported expired cookies as ready. A roster built from it cannot
        answer "which account is not logged in", and pressing Refresh re-reads
        the same cached guess. This is the read that costs a page load and is
        therefore worth believing.

        **It never renews.** `renew()` rotates the account's Google session, and
        a slow page load becoming a renewal is what signed real accounts out in
        September — which is why `_probe()`, with its `RENEWALS_ON_START` loop,
        is deliberately not reused here and why the credit read omits
        `_with_renew` for the same reason. A probe that fails is a probe whose
        answer is "this needs a person", never a reason to touch the session.

        A profile another operation holds is reported `busy` rather than waited
        for: a live render owns that lock, and the point of a status read is
        never to interrupt one.
        """
        verdict: dict[str, Any] = {"account": self.account.id, "email": self.account.email}
        # Whether this account was already running before the probe. One that
        # was is left alone; one this probe starts is closed again below.
        # Measured: a pass over nineteen Flow accounts left nineteen browsers
        # open and took the gateway container to 97% of its 4 GiB limit, and
        # every ChatGPT probe after it died on "Page crashed" — a status read
        # exhausting the machine it is reporting on.
        was_running = self.context is not None
        try:
            # renew=False: `start()` would otherwise run `_probe()`'s renewal
            # loop on a signed-out session — `renew()` → `rotate()` — the very
            # thing this read promises never to do (found 2026-09-28).
            await self.start(force=True, renew=False)
            # A probe loads Google's pages too: keep what they hand out.
            await self._harvest_session()
        except ProfileBusyError as exc:
            # Not a fault, and the caller must not overwrite good state with it.
            return {**verdict, "verdict": "busy", "detail": str(exc)}
        except SessionExpiredError as exc:
            return {**verdict, "verdict": "signed_out", "detail": str(exc)}
        except BrowserUnavailableError as exc:
            detail = str(exc)
            if "no Flow project" in detail:
                return {**verdict, "verdict": "no_project", "detail": detail}
            if PROMPT_BOX in detail or "never appeared" in detail:
                return {**verdict, "verdict": "page", "detail": detail}
            return {**verdict, "verdict": "error", "detail": detail}
        except (PlaywrightError, OSError) as exc:
            return {**verdict, "verdict": "error", "detail": str(exc)}
        finally:
            if not was_running:
                with contextlib.suppress(Exception):
                    await self.close()
        return {**verdict, "verdict": "ok", "email": self.account.email, "detail": None}

    def note_source_changed(self) -> None:
        """The session in Firefox was just replaced: forget what the old one did.

        `AccountPool.note_source_changed` clears the pool's own view and then
        forwards to the client through `getattr(client, "note_source_changed",
        None)`. This class is not a `ManagedBrowser`, so it had no such method
        and the `getattr` found nothing — `start_error` survived every sign-in,
        `state()` reports it as both `ready: false` and `detail`, and the
        dashboard shows *Sign in* on a row for a reason signing in had just
        fixed. Permanently: nothing else ever clears it.

        The cached identity goes too. `_identify` returns early when it already
        has an email and a project, and a profile that has just been signed in
        may hold a *different* Google account — which is how one profile came to
        report two addresses, one per provider. Forgetting both makes the next
        start re-read who this is.
        """
        self._clear_start_failure()
        # `Account` is frozen and `project_url` reads out of `extra`, so this is
        # a replacement rather than two assignments.
        extra = {key: value for key, value in self.account.extra.items() if key != "project_url"}
        self.account = replace(self.account, email=None, extra=extra)
        self.project_url = None
        self.last_warmup = None

    def state(self) -> dict[str, Any]:
        """This account's status without starting anything."""
        started = self.context is not None and self.start_error is None
        return {
            "account": self.account.id,
            "email": self.account.email,
            "label": self.account.label,
            "started": started,
            "ready": started
            or ((self.start_error is None or self.retry_due()) and self.session_available()),
            "authentication": self.authentication,
            "project_url": self.project_url,
            "profile": str(self.account.cookie_file.parent),
            "detail": (
                f"{self.start_error} (retrying)"
                if self.start_error and self._start_transient
                else self.start_error
            ),
        }

    async def list_options(self) -> dict[str, Any]:
        """What this account's composer offers, read from the live panel.

        Both modes, because they are genuinely different: Image publishes five
        aspect ratios and neither a duration nor a resolution, while Video
        publishes two ratios plus clip lengths and the Frames/Ingredients choice.
        Reading them rather than hardcoding them is what makes this report the
        *account's* real options, tier and all.
        """
        return await self._with_renew(self._list_options)

    async def _list_options(self) -> dict[str, Any]:
        page = await self._new_page()
        try:
            await self._open_project(page)
            # Agent mode collapses the settings panel to nothing, so there would
            # be no options to read at all without this.
            await self._leave_agent_mode(page)
            if not await grid.open_settings(
                page, SETTINGS_TRIGGER, timeout_ms=min(self.timeout_ms, 30_000)
            ):
                raise BrowserUnavailableError(
                    "Flow's composer settings panel would not open, so its "
                    "options cannot be read. Set FLOW_HEADLESS=false to look."
                )
            found: dict[str, Any] = {}
            for kind in ("video", "image"):
                label = KIND_TOGGLES[kind]
                if not await self._select_toggle(page, label):
                    logger.debug(f"Flow does not offer the {label} mode here.")
                    continue
                await asyncio.sleep(1.5)
                settings = await grid.read_settings(page)
                # The kind group itself is the switch, not an option of the mode.
                settings.pop("kind", None)
                found[kind] = settings
            return found
        finally:
            await self._close_overlay(page)
            with contextlib.suppress(PlaywrightError):
                await page.close()

    async def credits(self) -> int | None:
        """This account's remaining Flow credit balance, or None if unreadable.

        Best-effort on purpose: a balance nobody can read must never stop a
        generation, so every failure below answers None. The caller reports the
        gap rather than presenting a wrong total. Renews once like every other
        operation here (`_with_renew`) - without it a context that goes stale
        mid-uptime never recovers on its own, since `start()` only checks a
        context exists and never re-validates the cookies it injected.
        """
        # No `_with_renew` here, deliberately. A balance read that fails is a
        # balance nobody sees - never a reason to rotate the account's Google
        # session, which is what renewal escalates to, and what signed real
        # accounts out every time Read credits was pressed. Renewal belongs to
        # the generation path, where a dead session costs a render.
        try:
            await self._ensure_ready()
            await self._sync_session()
            balance = await self._credits_once()
            await self._harvest_session()
            self._saw_credits(balance)
            return balance
        except (
            BrowserUnavailableError,
            PlaywrightError,
            PlaywrightTimeoutError,
            SessionExpiredError,
        ) as exc:
            logger.debug(f"Credit read failed for {self.account.id}: {exc}")
            return None

    async def _credits_once(self) -> int | None:
        page = await self._new_page()
        try:
            await self._open_project(page)
            return await grid.credits(page)
        finally:
            with contextlib.suppress(PlaywrightError):
                await page.close()

    # -- generation --------------------------------------------------------

    async def _ensure_ready(self) -> None:
        """Bring the browser up for a request, opening Firefox if it is closed.

        `force=True` because a request is the user asking for work. Without it the
        gateway's start-up warm-up claims the per-URL cooldown for five minutes and
        every call in that window failed with "sign in at labs.google" while never
        opening anything.
        """
        await self.start(force=True)

    async def _with_renew(self, operation: Callable[[], Awaitable[T]]) -> T:
        """Run `operation`, renewing the session once if it turns out to be dead.

        `start()` returns early whenever a context exists and never re-validates the
        cookies it injected, so a session that expires while the gateway is up stays
        broken until a restart. This is the only thing that notices. Single-shot, so
        a genuinely signed-out account still fails fast.
        """
        await self._ensure_ready()
        await self._sync_session()
        try:
            result = await operation()
            await self._harvest_session()
            return result
        except BrowserUnavailableError:
            if not await self.renew():
                raise
        try:
            return await operation()
        except SessionExpiredError:
            # Still signed out after one renewal: the next renew() escalates.
            # Only for a proven sign-out, never a generic failure.
            if not await self.renew():
                raise
            return await operation()

    async def generate_video(
        self,
        prompt: str,
        image: Path | None = None,
        mode: str = "direct",
        model: str | None = None,
        duration: int | None = None,
        resolution: str | None = None,
        aspect_ratio: str | None = None,
        output_count: int | None = None,
        *,
        last_frame: Path | None = None,
        images: Sequence[Path] | None = None,
    ) -> dict[str, Any]:
        """Generate one clip, renewing the session once if it has expired.

        `image` and `last_frame` fill Frames' Start and End slots; `images` are
        Ingredients — up to three references for the subject and style. The two
        modes exclude each other, which the route has already checked.
        """
        return await self._with_renew(
            lambda: self._generate(
                prompt,
                image,
                mode=mode,
                want="video",
                model=model,
                duration=duration,
                resolution=resolution,
                aspect_ratio=aspect_ratio,
                output_count=output_count,
                last_frame=last_frame,
                images=images,
            )
        )

    async def generate_image(
        self,
        prompt: str,
        *,
        aspect_ratio: str | None = None,
        output_count: int | None = None,
    ) -> dict[str, Any]:
        """Generate a still image through Flow's composer."""
        return await self._with_renew(
            lambda: self._generate(
                prompt,
                None,
                mode="direct",
                want="image",
                aspect_ratio=aspect_ratio,
                output_count=output_count,
            )
        )

    async def _apply_settings(
        self,
        page: Page,
        *,
        kind: str | None = None,
        source: str | None = None,
        duration: int | None = None,
        resolution: str | None = None,
        aspect_ratio: str | None = None,
        output_count: int | None = None,
        model: str | None = None,
    ) -> tuple[dict[str, str], list[str]]:
        """Set the composer's settings panel, one control at a time.

        This is the panel that actually decides the output - not the prompt.
        Captured live: with the panel pinned to `8s`, a prompt reading "Generate a
        10-second video" produced `abra_t2v_8s` every time, because Flow's
        settings win over its agent's reading of the wording. The panel is also
        sticky per project, so whatever the last request chose is what the next
        one gets unless it says otherwise.

        Every control is opt-in: only what the caller named is touched. An
        unconditional click here once opened a menu that left the composer
        unusable and silently killed submissions that had worked minutes earlier.

        Returns what was actually applied, so the caller can report it rather
        than assume it, and what was skipped. Only `kind` and `source` are
        required - they decide *what* comes back. The rest are preferences: the
        set genuinely varies by account and model (one account's Video mode has
        no duration or resolution control at all), and failing a whole render
        over a clip length the account cannot pick - then cooling a healthy
        account off for it - is how a request broke from one day to the next.
        A skipped preference is reported in the result, never dropped silently.
        """
        wanted = {
            "kind": kind,
            # `Frames` (animate a first/last frame) or `Ingredients` (reference
            # images). Video mode only - the group does not exist under Image.
            "source": source,
            "duration": f"{duration}s" if duration else None,
            "resolution": resolution,
            "aspect_ratio": aspect_ratio,
            # Flow labels the output count "x1".."x4" - how many variations one
            # submission produces. Left alone it keeps whatever the project had,
            # which is why a single request could come back having made two.
            "output_count": f"x{output_count}" if output_count else None,
        }
        if not any(wanted.values()) and not model:
            return {}, []
        # The preferences the *caller* named. `kind` is the wrapper's own hint,
        # derived from which route was called, and the kind check verifies what
        # comes back - so a panel that cannot be opened fails nothing. What the
        # caller asked for is reported as skipped rather than dropped silently.
        preferences = [
            f"{name}={label}"
            for name, label in wanted.items()
            if label and name not in REQUIRED_SETTINGS
        ] + ([f"model={model}"] if model else [])

        # Probe before opening anything: the cleanup below closes a panel, and
        # there is nothing to close if the panel was never reachable.
        trigger = page.locator(SETTINGS_TRIGGER).first
        try:
            await trigger.wait_for(
                state="visible", timeout=min(self.timeout_ms, 30_000)
            )
        except (PlaywrightTimeoutError, PlaywrightError):
            # Seen live: a project left in agent mode renders its chat panel over
            # the composer, so the trigger exists but is never visible.
            logger.warning(
                "Flow's composer settings panel is not reachable on account "
                f"{self.account.id}; relying on the prompt's wording for the "
                "output kind, which the kind check still verifies."
            )
            self._refuse_unset(model, duration)
            return {}, preferences

        applied: dict[str, str] = {}
        try:
            await trigger.click()
            await asyncio.sleep(2)
            # Captured live (2026-10-02): the panel's second opening in one page
            # does nothing — the backdrop close leaves the trigger thinking it is
            # open, so its next click "closes" it. Switching Ingredients to Frames
            # in one composer failed on exactly this. One more click opens it.
            if not await page.locator(SETTING_TOGGLE).count():
                await trigger.click()
                await asyncio.sleep(2)

            # The kind first: the model menu lists only the current kind's
            # families, so a panel left on Image offered Nano Banana and never
            # Omni (2026-10-31).
            for name, label in wanted.items():
                if name == "duration":
                    continue  # after the model: the control belongs to it
                if label and await self._select_toggle(page, label):
                    applied[name] = label

            if model:
                chosen = await self._select_model_family(page, model)
                if chosen:
                    applied["model"] = chosen
            if duration and await self._set_length(page, duration):
                applied["duration"] = wanted["duration"]
        except (PlaywrightTimeoutError, PlaywrightError) as exc:
            # Same reasoning as the visibility probe above. Seen live with a
            # reference image attached, where Flow rearranges the composer and
            # the trigger stops being clickable - which failed image-to-video
            # outright on an account that generates perfectly well.
            logger.warning(
                f"Flow's composer settings panel would not open on account "
                f"{self.account.id} ({exc}); relying on the prompt's wording for "
                "the output kind, which the kind check still verifies."
            )
            self._refuse_unset(model, duration)
            return {}, preferences
        finally:
            # Leave the panel closed however this went: the backdrop an open
            # overlay leaves behind intercepts every later click, which is what
            # made the composer unusable.
            await self._close_overlay(page)

        missing = [
            f"{name}={label}"
            for name, label in wanted.items()
            if label and name not in applied
        ] + ([f"model={model}"] if model and "model" not in applied else [])
        required = [
            item for item in missing if item.split("=", 1)[0] in REQUIRED_SETTINGS
        ]
        if required:
            raise BrowserUnavailableError(
                "Flow's composer does not offer "
                + ", ".join(required)
                + ". Open the composer's settings panel in Flow to see what this "
                "account can pick."
            )
        if missing:
            logger.warning(
                f"Flow account {self.account.id} does not offer "
                f"{', '.join(missing)}; generating with its own defaults."
            )
        return applied, missing

    def _refuse_unset(self, model: str | None, duration: int | None) -> None:
        """A model or length that could not be set fails the render, never downgrades it."""
        if model or duration:
            raise BrowserUnavailableError(
                f"Flow's settings panel could not be opened on {self.account.id}, so "
                f"{', '.join(x for x in (f'model={model}' if model else '', f'duration={duration}s' if duration else '') if x)} "
                "could not be set. Nothing was generated."
            )

    async def _set_length(self, page: Page, seconds: int) -> bool:
        """Set the clip length: Omni 1.2's slider, or the older toggle row.

        The slider is moved with the keyboard - Home, then one ArrowRight per
        second - because Angular's slider ignores a value written into its
        input. The label beside it is read back; only "Length {seconds} sec"
        counts as set.
        """
        slider = page.locator(LENGTH_SLIDER).first
        if not await slider.count():
            return await self._select_toggle(page, f"{seconds}s")
        await slider.focus()
        await slider.press("Home")
        await asyncio.sleep(0.3)
        shortest = await slider.evaluate(READ_LENGTH)
        if not isinstance(shortest, int) or seconds < shortest:
            logger.warning(f"Flow's length slider read {shortest!r} at its left end on {self.account.id}.")
            return False
        for _ in range(seconds - shortest):
            await slider.press("ArrowRight")
        await asyncio.sleep(0.5)
        now = await slider.evaluate(READ_LENGTH)
        if now != seconds:
            logger.warning(f"Flow's length slider reads {now!r} s, not {seconds} s, on {self.account.id}.")
            return False
        logger.info(f"Flow clip length set to {seconds} s.")
        return True

    async def _select_toggle(self, page: Page, label: str) -> bool:
        """Click the settings radio whose visible label is exactly `label`.

        These are Angular Material radios: the text sits in a `span.toggle-text`
        and clicking *that* does nothing - the clickable element is its ancestor
        `button.mat-button-toggle-button[role=radio]`, and `aria-checked` rather
        than the label is what says which one is on.
        """
        toggle = (
            page.locator(SETTING_TOGGLE)
            .filter(has=page.locator(f'{TOGGLE_LABEL}:text-is("{label}")'))
            .first
        )
        if not await toggle.count():
            return False
        if await toggle.get_attribute("aria-checked") == "true":
            return True
        await toggle.click()
        await asyncio.sleep(1.5)
        return await toggle.get_attribute("aria-checked") == "true"

    async def _select_model_family(self, page: Page, model: str) -> str | None:
        """Pick a model family by its display name, e.g. "Omni 1.1 Flash".

        Matched case-insensitively on a prefix so "omni" or "veo 3.1 - fast" both
        work; the menu carries an icon ligature alongside the name, so the text is
        cleaned before comparing.
        """
        picker = page.locator(MODEL_PICKER).first
        # Waited for, not counted at once: on a fresh profile's first visit the
        # panel's toggles were drawn before its model dropdown, and an instant
        # count reported "does not offer model=Omni 1.1 Flash" on an account
        # whose menu lists it (2026-10-02).
        with contextlib.suppress(PlaywrightTimeoutError, PlaywrightError):
            await picker.wait_for(state="visible", timeout=8_000)
        if not await picker.count():
            return None
        current = _model_name((await picker.inner_text()).strip().splitlines()[0])
        if current.lower().startswith(model.lower()):
            return current
        await picker.click()
        await asyncio.sleep(2)
        options = page.locator(MODEL_OPTION)
        names: list[tuple[str, Any]] = []
        for index in range(await options.count()):
            option = options.nth(index)
            if not await option.is_visible():
                continue
            names.append((_model_name((await option.inner_text()).strip().splitlines()[-1]), option))
        for wanted in model_candidates(model):
            for name, option in names:
                if name.lower().startswith(wanted.lower()):
                    await option.click()
                    await asyncio.sleep(2)
                    if wanted != model:
                        logger.info(f"{self.account.id} does not offer {model!r} yet; using {name!r}.")
                    logger.info(f"Flow model family set to {name!r}.")
                    return name
        with contextlib.suppress(PlaywrightError):
            await page.keyboard.press("Escape")
        return None

    async def _generate(
        self,
        prompt: str,
        image: Path | None,
        *,
        mode: str = "direct",
        want: str = "video",
        model: str | None = None,
        duration: int | None = None,
        resolution: str | None = None,
        aspect_ratio: str | None = None,
        output_count: int | None = None,
        last_frame: Path | None = None,
        images: Sequence[Path] | None = None,
    ) -> dict[str, Any]:
        async with self._compose_lock:
            compose = lambda: self._compose(  # the same request, twice at most
                prompt,
                image,
                mode=mode,
                want=want,
                model=model,
                duration=duration,
                resolution=resolution,
                aspect_ratio=aspect_ratio,
                output_count=output_count,
                last_frame=last_frame,
                images=images,
            )
            for attempt in range(self.unusual_activity_retries + 1):
                try:
                    return await compose()
                except GenerationFailedError as exc:
                    if (
                        UNUSUAL_ACTIVITY not in str(exc).lower()
                        or attempt >= self.unusual_activity_retries
                        # The tile's own retry already ran and was refused too.
                        or getattr(exc, "retried", False)
                    ):
                        raise
                    # Seen live (2026-10-02): Flow answered "unusual activity …
                    # you have not been charged", and the same account rendered
                    # fine by hand minutes later — a warning, not always a
                    # flag. So it is tried once more from the start (a fresh
                    # page, the uploads again) after a person-sized pause; only
                    # a second refusal reaches the pool, which benches the
                    # account. Nothing was charged for the first.
                    pause = random.uniform(*UNUSUAL_ACTIVITY_PAUSE)
                    logger.warning(
                        f"Flow said 'unusual activity' on {self.account.id}; "
                        f"trying once more from a fresh page in {pause:.0f}s."
                    )
                    await asyncio.sleep(pause)
            raise AssertionError("unreachable")

    async def _compose(
        self,
        prompt: str,
        image: Path | None,
        *,
        mode: str = "direct",
        want: str = "video",
        model: str | None = None,
        duration: int | None = None,
        resolution: str | None = None,
        aspect_ratio: str | None = None,
        output_count: int | None = None,
        last_frame: Path | None = None,
        images: Sequence[Path] | None = None,
    ) -> dict[str, Any]:
        # Lite: one page loading at a time across every account (`lite.submit_gate`).
        gate = await lite.GateHold(lite.submit_gate(self.submit_concurrency)).acquire() if self.lite else None
        try:
            page = await self._new_page()
        except BaseException:
            if gate is not None:
                gate.release()
            raise
        note = ""
        # What was asked, so Flow showing the prompt back is never read as Flow speaking.
        self._asked = prompt
        try:
            await self._open_project(page)
            if want == "video":
                await self._refuse_if_broke(page)
            # Image-to-video is a three-step dance, and doing it in this order
            # matters: the frame picker only lists media that is already in the
            # project, and the composer's own upload button disappears once
            # Frames mode is on.
            #   1. upload the image into the project,
            #   2. put the composer in Video + Frames,
            #   3. select the upload in the Start slot.
            #
            # Ingredients is the same dance with a different mode and a
            # different picker: upload, Video + Ingredients, then each
            # reference added to the prompt's ingredient bar.
            references = list(images or [])[:MAX_INGREDIENTS] if want == "video" else []
            animating = (image is not None or last_frame is not None) and want == "video" and not references
            frames = [path for path in (image, last_frame) if path is not None] if animating else []
            paths = references or frames or ([image] if image is not None else [])
            attached = await self._upload_media(page, paths)
            if attached < len(paths):
                note = f"Flow accepted only {attached} of {len(paths)} images."
                logger.warning(note)
            # Always off unless the caller explicitly asks for it. See
            # _leave_agent_mode for why: it is a liability on every path here.
            if mode != "agent":
                await self._leave_agent_mode(page)
            # Only what the caller asked for: the panel is sticky, and touching a
            # control that was already right is how a working composer got broken.
            # The panel decides the output kind, not the prompt: account 2's
            # composer was pinned to Video, so "Generate an image: ..." produced
            # a clip and the kind check rejected it. Stating the kind here is the
            # fix; the wording alone is not enough (lesson 24). `_select_toggle`
            # reads aria-checked first, so this is a no-op when it is already
            # right - which is what keeps lesson 29 satisfied.
            settings, skipped = await self._apply_settings(
                page,
                kind=KIND_TOGGLES.get(want),
                source=INGREDIENT_SOURCE if references else FRAME_SOURCE if animating else None,
                duration=duration,
                resolution=resolution,
                aspect_ratio=aspect_ratio,
                output_count=output_count,
                model=model,
            )
            if settings:
                logger.info(f"Flow composer settings applied: {settings}.")
            if skipped:
                extra = (
                    f"This Flow account does not offer {', '.join(skipped)}, "
                    "so its own defaults were used."
                )
                note = f"{note} {extra}".strip() if note else extra
            for slot, frame in enumerate((image, last_frame) if animating else ()):
                if frame is None:
                    continue
                which = FRAME_SLOT_NAMES[slot]
                if await self._set_frame(page, frame.name, slot):
                    logger.info(f"Flow {which} frame set from {frame.name}.")
                else:
                    # Said out loud rather than left to look like the model
                    # ignoring the picture.
                    extra = (
                        f"Flow would not take the image as the clip's {which} frame, "
                        "so the video was generated without it."
                    )
                    note = f"{note} {extra}".strip() if note else extra
                    logger.warning(extra)
            if references:
                added = await self._add_ingredients(page, [path.name for path in references])
                if added < len(references):
                    extra = (
                        f"Flow took {added} of {len(references)} reference images as "
                        "ingredients; the clip was generated with those."
                    )
                    note = f"{note} {extra}".strip() if note else extra
                    logger.warning(extra)
                else:
                    logger.info(f"Flow ingredients set from {', '.join(p.name for p in references)}.")
            if len(images or []) > MAX_INGREDIENTS:
                extra = f"Flow takes {MAX_INGREDIENTS} reference images at most; the rest were left out."
                note = f"{note} {extra}".strip() if note else extra
            prompt = KIND_PROMPTS.get(want, "{prompt}").format(
                prompt=prompt,
                length=f" {duration}-second" if duration else "",
            )
            # One line, always. Playwright's `type()` presses Enter for every
            # newline, and Flow submits on Enter - so a prompt pasted with a
            # line break went in mid-typing, the Create button never enabled,
            # and the wrapper reported a failure while the clip rendered
            # unclaimed. Three accounts paid for one job that way.
            typed = _one_line(prompt)
            if typed != prompt:
                logger.debug("Flow prompt had line breaks; typed as one line.")
            prompt = typed

            # Snapshot the grid first: the finished generation is detected as a
            # tile that was not here before. It has to be a *settled* reading -
            # an instantaneous one on a project that already holds media often
            # comes back empty, and then the first poll after submitting returns
            # an earlier generation as this request's result.
            before = await grid.settled_keys(
                page, timeout_ms=min(self.timeout_ms, 45_000)
            )
            logger.debug(f"Flow grid baseline: {len(before)} tile(s).")

            watch, failed_before = await self._submit_prompt(page, prompt, before)
            # The prompt is in: from here a video costs credits whatever happens,
            # so its budget slot is spent rather than handed back.
            commit_current_reservation()

            timeout = self.video_timeout_ms if want == "video" else self.timeout_ms
            try:
                found = None
                if self.lite and want == "video":
                    found = await self._lite_collect(
                        page, watch, timeout, want=want, failed_before=failed_before, before=before, gate=gate
                    )
                if found is None:
                    found = await self._await_rpc_result(
                        page, watch, timeout, want=want, failed_before=failed_before, before=before
                    )
                if found is not None:
                    asset, label = found
                else:
                    await asyncio.sleep(4)
                    tile = await self._wait_for_new_tile(
                        page, before, timeout, want=want, failed_before=failed_before
                    )
                    asset = await self._save_tile_media(page, tile, want=want)
                    label = tile.label
            except (
                TimeoutError,
                AgentDeclinedError,
                WrongMediaKindError,
            ):
                # A picture settled in seconds what three rounds of inference had
                # not (lesson 25). Taking it automatically means the next failure
                # is diagnosable from the log alone.
                await self._snapshot(page, "generation-failed")
                raise
            except GenerationFailedError as exc:
                # Its own name, so each "unusual activity" refusal can be
                # found and checked by a person (the operator asked, 2026-10-02).
                unusual = UNUSUAL_ACTIVITY in str(exc).lower()
                await self._snapshot(page, "unusual-activity" if unusual else "generation-failed")
                if not unusual or self.unusual_activity_retries < 1:
                    raise
                # The operator's own fix, seen in the UI: the failed tile's
                # retry button, and a few seconds later it renders. Tried here,
                # on the same page, before anything heavier.
                if not await self._retry_failed_tile(page):
                    raise
                try:
                    await asyncio.sleep(4)
                    retried_before = await grid.tile_keys(page)
                    retried_failed = len(await grid.failed_tiles(page))
                    # Bounded: a clip renders in about two minutes, and Flow's
                    # retry can re-run the generation inside the *same* tile, so
                    # a new one may never come. Waiting the job's whole timeout
                    # held the account for fourteen minutes on 2026-11-07.
                    tile = await self._wait_for_new_tile(
                        page, retried_before, min(timeout, RETRY_WAIT_MS), want=want, failed_before=retried_failed
                    )
                    asset = await self._save_tile_media(page, tile, want=want)
                    label = tile.label
                    extra = "Flow first answered 'unusual activity'; its retry button rendered the clip."
                    note = f"{note} {extra}".strip() if note else extra
                    logger.info(extra)
                except TimeoutError as slow:
                    await self._snapshot(page, "unusual-activity-after-retry")
                    raise GenerationFailedError(
                        "Flow failed the generation: We noticed some unusual activity - and its retry button "
                        f"produced no clip within {RETRY_WAIT_MS // 60_000} minutes."
                    ) from slow
                except GenerationFailedError as again:
                    await self._snapshot(page, "unusual-activity-after-retry")
                    # Said, so the fresh-page attempt is not stacked on top.
                    again.retried = True  # type: ignore[attr-defined]
                    raise
            finally:
                watch.close()
            if want == "video":
                # What is left after this clip, for the Overview (best-effort:
                # `grid.credits` never raises, and None records nothing).
                self._saw_credits(await self._credits_http() if self.lite else await grid.credits(page))
            text = label or ""
            if note:
                text = f"{text} ({note})" if text else note
            return {"text": text, "videos": [asset], "note": note or None}
        finally:
            if gate is not None:
                gate.release()
            await page.close()

    async def _retry_failed_tile(self, page: Page) -> bool:
        """Press the retry button on the newest "unusual activity" tile.

        The tile carries three icon buttons — refresh, undo, delete — with no
        label but the icon's ligature, so the button is found by that, inside
        the nearest box around the refusal's text. False when there is none.
        """
        button = page.locator(RETRY_FAILED_TILE).first
        try:
            if not await button.count():
                logger.warning("Flow's failed tile shows no retry button.")
                return False
            await button.click(timeout=min(self.timeout_ms, 30_000))
        except (PlaywrightTimeoutError, PlaywrightError) as exc:
            logger.warning(f"Could not press retry on Flow's failed tile: {exc}")
            return False
        logger.warning(f"Flow said 'unusual activity' on {self.account.id}; pressed its retry button.")
        return True

    async def _submit_prompt(
        self, page: Page, prompt: str, before: set[str]
    ) -> tuple["rpc.RpcWatch", int]:
        """Type the prompt and press Create; the RPC watch and failed-tile count.

        Every step here says which one gave up, with a screenshot beside it.
        One message for all of them cost three accounts six minutes each and
        blamed the selectors, when nothing said whether the box was ever
        reached or the button ever enabled (lesson 30).
        """
        box = page.locator(PROMPT_BOX).first
        create = page.locator(CREATE_BUTTON).first
        # Listening before a single key goes in, so a submit Flow fires on its
        # own mid-typing is this request's and gets collected, not lost. The
        # composer is serialised per account, so the first submit seen is ours.
        watch = rpc.RpcWatch(page, prompt=prompt, known=before)
        failed_before = len(await grid.failed_tiles(page))
        tiles_before = await self._tile_count(page)
        step = "focus the prompt box"
        try:
            await self._warn_if_blocked(page)
            # Bounded: the default is five minutes, and a box that cannot be
            # clicked in thirty seconds is covered or gone, not slow.
            await box.click(timeout=min(self.timeout_ms, 30_000))
            step = "type the prompt"
            # Typed as real key events: the composer is framework-controlled
            # and ignores a value set outright.
            await box.type(prompt, delay=15)
            step = "find the Create button"
            await create.wait_for(state="visible", timeout=min(self.timeout_ms, 60_000))
            step = "enable the Create button"
            enabled = False
            for _ in range(20):
                if await create.is_enabled():
                    enabled = True
                    break
                await asyncio.sleep(0.5)
            if not enabled:
                # Two reasons Create stays disabled. Flow already took the
                # prompt (it submits on Enter, and empties the box): then the
                # watch has seen the submit, or the box is empty, and the
                # generation is collected like any other. Otherwise Flow is
                # refusing the composer's contents, and Playwright's click
                # would now wait the whole default timeout for nothing.
                held = ""
                with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                    held = (await box.inner_text(timeout=5_000)).strip()
                if await watch.wait_submitted(3) or (
                    not held and await self._tile_count(page) > tiles_before
                ):
                    logger.info("Flow submitted the prompt on its own; collecting it.")
                    return watch, failed_before
                await self._snapshot(page, "compose-failed")
                raise BrowserUnavailableError(
                    "Flow did not accept the prompt: the Create button never "
                    f"became clickable and the composer holds {len(held)} chars. "
                    "Flow may be refusing this account (check the screenshot "
                    "for a notice)."
                )
            # Flow arms its submit handler a moment after the last keystroke.
            await asyncio.sleep(1.5)
            step = "click Create"
            await create.click(timeout=min(self.timeout_ms, 30_000))
        except PlaywrightTimeoutError as exc:
            watch.close()
            await self._snapshot(page, "compose-failed")
            raise BrowserUnavailableError(
                f"Flow did not accept the prompt: could not {step} "
                f"({PROMPT_BOX} / {CREATE_BUTTON}). The composer may have changed."
            ) from exc
        except BrowserUnavailableError:
            watch.close()
            raise
        return watch, failed_before

    async def _refuse_if_broke(self, page: Page) -> None:
        """Stop before the composer when the balance cannot pay for a video.

        Nothing has been typed yet, so nothing is spent: the job goes to the
        next account. Best-effort like the read itself - a balance Flow does
        not show is not a refusal. Flow's own "running low" banner is logged
        for the record whatever the number says.
        """
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            banner = await page.evaluate(READ_CREDIT_BANNER)
            if banner:
                logger.warning(
                    f"Flow warns on {self.account.id}: {str(banner)[:200]!r}"
                )
        if not self.min_credits:
            return
        balance = await self._credits_http() if self.lite else await grid.credits(page)
        if balance is None:
            logger.debug(f"Flow balance unreadable on {self.account.id}; going ahead.")
            return
        logger.info(f"Flow balance on {self.account.id}: {balance} credits.")
        self._saw_credits(balance)
        if balance < self.min_credits:
            raise OutOfCreditsError(
                f"Flow account {self.account.id} is out of credits ({balance} left, "
                f"{self.min_credits} needed for a video). Nothing was submitted; "
                "another account takes the job. Credits reset monthly, or top up."
            )

    @staticmethod
    async def _tile_count(page: Page) -> int:
        """How many tiles the grid holds, a rendering one included.

        `grid.read_tiles` keys a tile by its media, which a generation at 3%
        does not have yet - so the count of containers is what says a submit
        just happened. An empty composer alone is not proof: typing into the
        wrong element leaves it empty too, and waiting a quarter of an hour
        for a generation that never started is the failure this replaces.
        """
        try:
            return int(
                await page.evaluate(
                    "() => document.querySelectorAll('flow-grid-tile-container').length"
                )
            )
        except (PlaywrightError, PlaywrightTimeoutError):
            return 0

    async def _warn_if_blocked(self, page: Page) -> None:
        """Log a dialog or notice sitting over the composer; never dismiss it.

        This is what tells "the account is flagged" apart from "the selectors
        changed" in the log. Guessing at Google's dialogs is not done here —
        the one exception is a release announcement (MARK_ANNOUNCEMENT_DISMISS),
        which says nothing about the account and blocks the composer.
        """
        await self._dismiss_announcement(page)
        try:
            found = await page.evaluate(READ_BLOCKERS)
        except (PlaywrightError, PlaywrightTimeoutError):
            return
        for text in found:
            logger.warning(
                f"Flow shows a notice over the composer: {str(text)[:300]!r}"
            )

    async def _dismiss_announcement(self, page: Page) -> bool:
        """Close Flow's "Introducing …" release modal, if one is up."""
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            said = await page.evaluate(MARK_ANNOUNCEMENT_DISMISS)
            if not said:
                return False
            await page.locator(ANNOUNCEMENT_DISMISS).first.click(timeout=10_000)
            logger.info(f"Closed Flow's release announcement on {self.account.id}: {said!r}")
            await asyncio.sleep(1)
            return True
        return False

    def _account_spent(self, said: str) -> None:
        """Flow said this account has no more to give today: hand the job on."""
        logger.warning(f"Flow says {self.account.id} is spent: {said[:200]!r}")
        raise OutOfCreditsError(
            f"Flow account {self.account.id} is out of credits or at its limit - Flow said: "
            f"{said[:200]!r}. Another account takes the job."
        )

    async def _raise_if_failed(self, page: Page, failed_before: int) -> None:
        """Stop waiting the moment Flow marks this generation "Failed".

        Compared by count against the grid as it was before the submit: a
        failed tile that was already there belongs to an earlier request.
        """
        # Flow saying the account is spent - in a toast, a dialog or the tile.
        spent = None
        with contextlib.suppress(Exception):  # a page that cannot be read says nothing
            spent = await page.evaluate(READ_SPENT, [SPENT_WORDS.pattern, self._asked])
        if isinstance(spent, str) and spent:
            self._account_spent(spent)
        failed = await grid.failed_tiles(page)
        if len(failed) <= failed_before:
            return
        reason = failed[0][:300]
        if SPENT_WORDS.search(_without_prompt(reason, self._asked)):
            self._account_spent(reason)
        logger.warning(f"Flow marked the generation failed: {reason}")
        raise GenerationFailedError(f"Flow failed the generation: {reason}")

    async def _await_rpc_result(
        self,
        page: Page,
        watch: "rpc.RpcWatch",
        timeout_ms: int,
        *,
        want: str,
        failed_before: int = 0,
        before: set[str] | None = None,
    ) -> tuple[dict[str, str | None], str | None] | None:
        """This request's media, identified by the id Flow's submit call returned.

        Returns None - and the caller falls back to diffing the grid - when no
        submit response could be read, which is what a change to Flow's RPC
        shape would look like. That is logged, so the fallback is never silent.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_ms / 1000
        # Agent mode can ask for approval before it submits anything.
        submit_by = loop.time() + min(120.0, timeout_ms / 1000)
        while not await watch.wait_submitted(timeout=5):
            await self._approve_if_asked(page)
            await self._raise_if_failed(page, failed_before)
            if loop.time() > submit_by:
                logger.warning(
                    "Flow RPC shape changed or no submit response was seen "
                    f"(rpcs seen: {', '.join(watch.seen) or 'none'}); used grid fallback."
                )
                return None
        if want and watch.kind and watch.kind != want:
            raise WrongMediaKindError(
                f"Flow produced {watch.kind} rather than {want} for this prompt. "
                "Set the kind in the composer, or say it explicitly in the prompt."
            )
        media_id = watch.ids[0]
        logger.info(
            f"Flow accepted the {want or 'generation'}: media {media_id} "
            f"(via {watch.rpc})."
        )
        if watch.rpc not in rpc.SUBMIT_RPCS and watch.rpc not in rpc.STATUS_RPCS:
            logger.info(
                f"Flow named the new media in rpc {watch.rpc!r}, recognised by its "
                "prompt echo; if that is a submit call, add it to SUBMIT_RPCS."
            )

        while loop.time() < deadline:
            label = await grid.label_for_media(page, media_id)
            found = watch.url_for(want or "image")
            if found is not None:
                asset = await self._save_url(page, found[1], want=want, label=label)
                return asset, label
            if want == "video":
                # The page fetches the finished clip's URL on its own; if it has
                # not yet, opening the tile makes it (lesson 98j). Every id is
                # tried: an image-to-video reply can also name its source frame.
                for candidate in watch.ids:
                    tile = await grid.tile_for_media(page, candidate)
                    if tile is None or not tile.is_video:
                        continue
                    url = await grid.media_url(page, tile, timeout_ms=30_000)
                    if url:
                        label = tile.label or label
                        asset = await self._save_url(page, url, want=want, label=label)
                        return asset, label
            if want == "video" and before is not None:
                # Captured live (2026-10-02, Frames with a Start and an End
                # picture): Flow's reply named media ids the grid never shows —
                # a finished video tile is keyed by its URL — so the id lookups
                # above found nothing while the clip sat finished at the top of
                # the grid, and the request waited out its whole deadline. The
                # newest tile that was not there before the submit is this
                # request's: one generation per account at a time.
                fresh = await grid.newest_new_tile(page, before)
                if fresh is not None and fresh.is_video:
                    url = await grid.media_url(page, fresh, timeout_ms=30_000)
                    if url:
                        label = fresh.label or label
                        asset = await self._save_url(page, url, want=want, label=label)
                        return asset, label
            await self._approve_if_asked(page)
            await self._raise_if_failed(page, failed_before)
            await asyncio.sleep(5)
        raise TimeoutError(
            "Flow did not finish the generation in time. Raise FLOW_VIDEO_TIMEOUT if "
            "the account is simply slow, or check the credit balance."
        )

    async def _lite_collect(
        self,
        page: Page,
        watch: "rpc.RpcWatch",
        timeout_ms: int,
        *,
        want: str,
        failed_before: int,
        before: set[str],
        gate: "lite.GateHold | None",
    ) -> tuple[dict[str, str | None], str | None] | None:
        """Lite: hand the render to HTTP as soon as Flow has accepted it.

        None - with the page still open - when no submit reply was seen or it
        names another kind: `_await_rpc_result` then decides, as before. Once
        the page is closed this returns the clip or raises, falling back to a
        fresh page and the grid when HTTP never sees the clip.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_ms / 1000
        submit_by = loop.time() + min(120.0, timeout_ms / 1000)
        while not await watch.wait_submitted(timeout=5):
            await self._approve_if_asked(page)
            await self._raise_if_failed(page, failed_before)
            if loop.time() > submit_by:
                return None
        if not watch.ids or (watch.kind and watch.kind != want):
            return None
        media_id = watch.ids[0]
        logger.info(f"Flow accepted the {want}: media {media_id} (via {watch.rpc}); lite hand-off.")
        # An instant refusal ("unusual activity", a policy block) shows on the
        # page within seconds of the submit: watched for a short grace, so the
        # existing handlers - snapshot, the tile's retry - still see it.
        grace_end = loop.time() + self.lite_grace
        while True:
            await self._raise_if_failed(page, failed_before)
            found = watch.url_for(want)
            if found is not None:
                return await self._save_url(page, found[1], want=want, label=None), None
            if loop.time() >= grace_end:
                break
            await asyncio.sleep(min(5.0, grace_end - loop.time()))
        label = None
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            label = await grid.label_for_media(page, media_id)
        # Whatever newer Google session the submit was handed goes to the profile
        # now: the account may be closed by the reaper while the render waits.
        await self._harvest_session()
        watch.close()
        await page.close()
        if gate is not None:
            gate.release()
        logger.info(f"Flow lite: page closed on {self.account.id}; collecting media {media_id} over HTTP.")

        self._waiting_http = True
        try:
            try:
                url = await lite.await_media(await self._direct(prefer_profile=True), media_id, want=want,
                                             deadline=deadline, poll=self.lite_poll,
                                             reconnect=lambda: self._direct(prefer_profile=True))
            except lite.MediaDroppedError as exc:
                # No tile will ever come: the page fallback would wait out the deadline.
                raise GenerationFailedError(f"Flow failed the generation: {exc}") from exc
            if url is not None:
                direct = await self._direct(prefer_profile=True)
                try:
                    asset = await self._store_http(direct, url, want=want, label=label, deadline=deadline)
                finally:
                    await direct.aclose()
                if asset is not None:
                    return asset, label
        finally:
            self._waiting_http = False

        logger.warning(f"Flow lite: media {media_id} not collected over HTTP; looking for it on the page.")
        hold = await lite.GateHold(lite.submit_gate(self.submit_concurrency)).acquire()
        try:
            await self._ensure_ready()
            again = await self._new_page()
            try:
                await self._open_project(again)
                remaining = max(30_000, int((deadline - loop.time()) * 1000))
                tile = await self._wait_for_new_tile(
                    again, before, remaining, want=want, failed_before=len(await grid.failed_tiles(again))
                )
                return await self._save_tile_media(again, tile, want=want), tile.label or label
            finally:
                await again.close()
        finally:
            hold.release()

    async def _direct(self, *, prefer_profile: bool = False) -> FlowDirect:
        """This account's HTTP reads, on the login the browser holds now (or the profile's).

        `prefer_profile` reads the profile first: it is where the session keeper
        writes a rotated login, so a long wait follows the rotation instead of
        holding the copy the browser was handed before it.
        """
        cookies: list[dict[str, Any]] = []
        if prefer_profile:
            session = await asyncio.to_thread(session_for, self.account.cookie_file)
            cookies = list(session.cookies) if session is not None else []
        if not cookies and self.context is not None:
            with contextlib.suppress(Exception):
                cookies = await self.context.cookies()
        if not cookies:
            session = await asyncio.to_thread(session_for, self.account.cookie_file)
            cookies = list(session.cookies) if session is not None else []
        if not self.project_url:
            raise BrowserUnavailableError(f"Flow account {self.account.id} has no project yet.")
        return FlowDirect.from_cookies(cookies, self.project_url.rstrip("/").rsplit("/", 1)[1],
                                       on_new_login=self._adopt_http_login)

    async def _adopt_http_login(self, cookies: list[dict[str, Any]]) -> None:
        """A newer Google session an HTTP read was handed, written back like a browser's."""
        try:
            await asyncio.to_thread(adopt, self.account.cookie_file, cookies, holder=f"Flow HTTP ({self.account.id})")
        except Exception as exc:  # noqa: BLE001 - never fails a read
            logger.debug(f"Could not keep the newer Google session for {self.account.id}: {exc}")

    async def _credits_http(self) -> int | None:
        try:
            direct = await self._direct()
        except BrowserUnavailableError:
            return None
        try:
            return await lite.credits(direct)
        finally:
            await direct.aclose()

    async def _store_http(
        self, direct: FlowDirect, url: str, *, want: str, label: str | None, deadline: float
    ) -> dict[str, str | None] | None:
        """Download `url` over HTTP into OUTPUT_DIR; None if it never serves media."""
        loop = asyncio.get_running_loop()
        for _ in range(6):
            try:
                data = await direct.download(url)
            except DirectError as exc:
                logger.debug(f"Flow media not servable yet: {exc}")
                data = b""
            extension = _media_extension(data) if data else None
            if extension is not None:
                produced = "video" if extension in VIDEO_EXTENSIONS else "image"
                if produced != want:
                    raise WrongMediaKindError(
                        f"Flow produced {produced} rather than {want} for this prompt: the saved bytes are {extension}."
                    )
                name = f"{uuid.uuid4().hex}{extension}"
                await asyncio.to_thread((self.output_dir / name).write_bytes, data)
                return {"url": f"/files/{name}", "revised_prompt": label}
            if loop.time() >= deadline:
                break
            await asyncio.sleep(5)
        return None

    async def _save_url(
        self, page: Page, url: str, *, want: str | None, label: str | None
    ) -> dict[str, str | None]:
        """Download a known media URL into OUTPUT_DIR, checking what it is."""
        deadline = asyncio.get_running_loop().time() + self.video_timeout_ms / 1000
        last: Exception | None = None
        while asyncio.get_running_loop().time() < deadline:
            try:
                data = await grid.download(page, url, timeout_ms=self.video_timeout_ms)
            except (RuntimeError, PlaywrightError, PlaywrightTimeoutError) as exc:
                last = exc
                logger.debug(f"Flow media not servable yet: {exc}")
                await asyncio.sleep(5)
                continue
            extension = _media_extension(data)
            if extension is None:
                last = RuntimeError(
                    f"Flow returned {len(data)} bytes that are not a recognised "
                    "image or video."
                )
                await asyncio.sleep(5)
                continue
            produced = "video" if extension in VIDEO_EXTENSIONS else "image"
            if want and produced != want:
                raise WrongMediaKindError(
                    f"Flow produced {produced} rather than {want} for this "
                    f"prompt: the saved bytes are {extension}."
                )
            name = f"{uuid.uuid4().hex}{extension}"
            (self.output_dir / name).write_bytes(data)
            return {"url": f"/files/{name}", "revised_prompt": label}
        raise BrowserUnavailableError(
            "Flow finished the generation but never served its media"
            + (f": {last}" if last else ".")
        )

    async def _leave_agent_mode(self, page: Page) -> bool:
        """Make sure the composer is NOT in agent mode.

        Agent mode is a conversational layer that decides for itself what to
        build. It costs an approval round-trip before it will spend credits, it
        answers in words instead of generating when it feels like it, and its
        chat panel covers the composer - which is what made the settings panel
        unreachable and took a whole account's settings out of service. Nothing
        this wrapper does needs it.

        Idempotent, and that matters: this used to click whenever the chip
        existed, which *enabled* agent mode on every project that already had it
        off. `aria-pressed` is what says which way the chip is set.
        """
        # A project that has been used in agent mode shows the agent's chat panel
        # instead of the composer. Close it first: while it is up the composer's
        # own controls are not there to be switched.
        with contextlib.suppress(PlaywrightTimeoutError, PlaywrightError):
            close = page.locator(AGENT_PANEL_CLOSE).first
            if await close.count():
                await close.click(timeout=15_000)
                await asyncio.sleep(2)

        with contextlib.suppress(PlaywrightTimeoutError, PlaywrightError):
            toggle = page.locator(AGENT_TOGGLE).first
            if not await toggle.count():
                # No chip at all: this project is locked into agent mode, and its
                # settings panel is gone with it. Nothing to switch off here - the
                # wrapper works in a project of its own for exactly this reason.
                return True
            if await toggle.get_attribute("aria-pressed") != "true":
                return True
            await toggle.click()
            await asyncio.sleep(2)
            left = await toggle.get_attribute("aria-pressed") != "true"
            logger.info(
                "Flow agent mode turned off."
                if left
                else "Flow agent mode would not turn off."
            )
            return left
        return False

    @staticmethod
    async def _close_overlay(page: Page) -> None:
        """Dismiss an Angular Material overlay, backdrop and all.

        Escape does *not* reliably close one, and the backdrop it leaves behind
        intercepts every click on the page underneath - which is how a settings
        panel opened for one request made the composer unusable for the next.
        Clicking the backdrop is what actually closes it.
        """
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            backdrop = page.locator(OVERLAY_BACKDROP)
            if await backdrop.count():
                await backdrop.first.click(timeout=10_000)
                await asyncio.sleep(1)
                return
            await page.keyboard.press("Escape")
            await asyncio.sleep(1)

    async def _upload_media(self, page: Page, images: Sequence[Path]) -> int:
        """Put files into the project through the header's Add media menu.

        The composer's own "Add ingredients" button vanishes once the composer is
        in Frames mode, so the header menu - which is always present - is what
        this drives. There is no `input[type=file]` anywhere in the rebuilt app;
        the menu opens a *native* chooser, intercepted with `expect_file_chooser`
        (which also reports that Flow accepts several files at once).
        """
        if not images:
            return 0
        timeout = min(self.timeout_ms, 60_000)
        try:
            add = page.locator(ADD_MEDIA_MENU).first
            await add.wait_for(state="visible", timeout=timeout)
            await add.click()
            await asyncio.sleep(2)
            async with page.expect_file_chooser(timeout=timeout) as chooser_info:
                await page.locator(UPLOAD_ITEM).first.click()
            chooser = await chooser_info.value
            paths = [str(path) for path in images]
            if not chooser.is_multiple() and len(paths) > 1:
                paths = paths[:1]
            await chooser.set_files(paths)
            await self._accept_upload_terms(page)
            # The menu that opened the chooser leaves its overlay backdrop up,
            # and while that is there every later click is intercepted - which
            # is what stopped the settings panel opening on the request right
            # after an upload.
            await self._close_overlay(page)
            await self._await_upload(page, len(paths))
            return len(paths)
        except (PlaywrightTimeoutError, PlaywrightError) as exc:
            # The generic message below is all the caller ever sees (jobs.py
            # records only `str(exc)` on the wrapping BrowserUnavailableError),
            # so the real Playwright error - which selector, which timeout -
            # was lost on every past failure. Logged here, once, before it is
            # replaced.
            logger.exception(f"Flow upload failed for real cause ({len(images)} image(s)): {exc}")
            raise BrowserUnavailableError(
                "Could not upload the image to Flow. The rebuilt editor has no "
                f"file input, so this drives {ADD_MEDIA_MENU} and the Upload item "
                "in its menu; one of those has moved. Set FLOW_HEADLESS=false "
                "once to see the page."
            ) from exc

    async def _accept_upload_terms(self, page: Page) -> bool:
        """Answer Flow's "Rights to use this image" dialog.

        Flow shows it on every upload: the uploader has to affirm they have the
        rights to the file and will comply with Google's prohibited-use policy.
        It is modal, so until it is answered its backdrop intercepts every click
        on the page - the settings panel included, which is exactly how
        image-to-video came to fail with "the settings trigger has moved".

        Answering it is the caller's affirmation, made when they submitted their
        own image to their own signed-in account - the same reasoning as
        approving a generation's credit cost. Cancelling would abandon the
        upload, so there is no third option.
        """
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            agree = page.locator(UPLOAD_CONSENT).first
            if await agree.count() and await agree.is_visible():
                logger.info("Accepting Flow's rights-to-use prompt for the upload.")
                await agree.click()
                await asyncio.sleep(2)
                return True
        return False

    async def _attach_images(self, page: Page, images: Sequence[Path]) -> int:
        """Backwards-compatible name for uploading into the project."""
        return await self._upload_media(page, images)

    async def _set_first_frame(self, page: Page, name: str) -> bool:
        """Put an uploaded image in the Start slot — `_set_frame` slot 0."""
        return await self._set_frame(page, name, 0)

    async def _set_frame(self, page: Page, name: str, slot: int) -> bool:
        """Put an uploaded image in a Frames slot: 0 is Start, 1 is End.

        Each slot is its own `.frame-trigger`, so the End slot is clicked by its
        place rather than as "the first empty chip" — which is Start whenever
        only a last frame is given. Verified by the slot itself no longer
        holding its empty chip.
        """
        timeout = min(self.timeout_ms, 60_000)
        which = FRAME_SLOT_NAMES[slot]
        try:
            slots = page.locator(FRAME_SLOT)
            if await slots.count() <= slot:
                logger.warning(f"Flow's composer shows no {which} frame slot; is it in Frames mode?")
                return False
            empty = slots.nth(slot).locator(EMPTY_CHIP)
            if not await empty.count():
                logger.warning(f"Flow's {which} frame slot is already filled.")
                return False
            await empty.first.click(timeout=timeout)
            await asyncio.sleep(3)
            picker = page.locator(FRAME_PICKER).first
            await picker.wait_for(state="visible", timeout=timeout)
            asset = picker.locator(ASSET_ITEM).filter(has_text=name).first
            if not await asset.count():
                logger.warning(f"Flow's frame picker does not list {name}.")
                await self._close_overlay(page)
                return False
            await asset.click()
            await asyncio.sleep(1.5)
            confirm = picker.locator(ADD_TO_PROMPT).first
            if await confirm.count():
                await confirm.click()
            await asyncio.sleep(3)
            return not await slots.nth(slot).locator(EMPTY_CHIP).count()
        except (PlaywrightTimeoutError, PlaywrightError) as exc:
            logger.warning(f"Could not set Flow's {which} frame from {name}: {exc}")
            await self._close_overlay(page)
            return False

    async def _add_ingredients(self, page: Page, names: Sequence[str]) -> int:
        """Add uploaded images to the prompt as Ingredients; how many went in.

        Captured live (2026-10-02): "+" opens the project's asset picker. A row
        that is not yet highlighted shows a preview with "Add to prompt"; the
        highlighted one (the newest upload) is added by the click itself. Both
        are handled, and each attach is counted by the chips in the ingredient
        bar — the only evidence that survives the picker closing.
        """
        timeout = min(self.timeout_ms, 60_000)
        added = 0
        for name in names[:MAX_INGREDIENTS]:
            before = await page.locator(INGREDIENT_CHIP).count()
            try:
                trigger = page.locator(ADD_INGREDIENTS).first
                await trigger.wait_for(state="visible", timeout=timeout)
                await trigger.click()
                await asyncio.sleep(2.5)
                row = page.locator(ASSET_PICKER_ITEM).filter(has_text=name).first
                if not await row.count():
                    logger.warning(f"Flow's asset picker does not list {name}.")
                    await self._close_overlay(page)
                    continue
                await row.click()
                await asyncio.sleep(1.5)
                confirm = page.locator(DETAIL_ADD_TO_PROMPT).first
                if await confirm.count() and await confirm.is_visible():
                    await confirm.click()
                await asyncio.sleep(2.5)
            except (PlaywrightTimeoutError, PlaywrightError) as exc:
                logger.warning(f"Could not add {name} to Flow's ingredients: {exc}")
                await self._close_overlay(page)
                continue
            if await page.locator(INGREDIENT_CHIP).count() > before:
                added += 1
            else:
                logger.warning(f"Flow did not show {name} in the prompt's ingredients.")
                await self._close_overlay(page)
        return added

    async def _await_upload(self, page: Page, count: int) -> None:
        """Wait for the grid to actually hold the newly uploaded media.

        Submitting before the upload lands loses the reference silently, which
        looks exactly like the model ignoring the image.
        """
        # Short, because this is advisory. An upload does not reliably surface in
        # the "All media" grid - Flow files it under Uploads - so waiting the old
        # 90s here bought nothing and cost three minutes across a retry. The real
        # verification is `_set_first_frame`, which looks the file up by name in
        # the frame picker and reports honestly when it is not there.
        deadline = asyncio.get_running_loop().time() + 25
        start = len(await grid.read_tiles(page))
        while asyncio.get_running_loop().time() < deadline:
            if len(await grid.read_tiles(page)) >= start + count:
                return
            await asyncio.sleep(3)
        logger.debug("Flow's grid did not show the uploaded image; carrying on.")

    async def _wait_for_new_tile(
        self,
        page: Page,
        before: set[str],
        timeout_ms: int,
        want: str | None = None,
        failed_before: int = 0,
    ) -> Tile:
        """Poll the grid until a new generation appears and settles.

        The rebuilt app renders every generation as a tile, so the page is the
        signal again. A tile is only accepted once its key has stopped changing:
        Flow swaps a placeholder for the finished media, and the first key seen
        can belong to the placeholder rather than the result.
        """
        deadline = asyncio.get_running_loop().time() + timeout_ms / 1000
        settled_reply: str | None = None
        candidate: Tile | None = None
        while asyncio.get_running_loop().time() < deadline:
            # The agent may ask for approval at any point, not only right after
            # submitting, so consent is offered on every pass (lesson 26).
            await self._approve_if_asked(page)
            await self._raise_if_failed(page, failed_before)
            await asyncio.sleep(10)

            fresh = await grid.newest_new_tile(page, before)
            if fresh is not None and fresh.kind == "unknown":
                # Still rendering: Flow shows the tile before it knows what it
                # is. Accepting it here skipped the kind check entirely and then
                # downloaded the placeholder thumbnail as the "result".
                fresh = None
            if fresh is not None:
                # The agent can answer a video request with a still image; only
                # accept the kind that was asked for, so /v1/video never returns
                # a JPEG as if it were a clip (lesson 27).
                if want and fresh.kind != want:
                    raise WrongMediaKindError(
                        f"Flow produced {fresh.kind} rather than {want} for this "
                        f"prompt. Its agent picks the model from the wording - say "
                        f"what you want explicitly (e.g. 'a 10-second video of ...'), "
                        f"or set a {want} model in the composer."
                    )
                # Two consecutive polls agreeing is what "finished" means here
                # (lesson 17: wait for the media to stop changing, not to appear).
                if candidate is not None and candidate.key == fresh.key:
                    return fresh
                candidate = fresh
                continue

            # The composer is a conversational agent: it may answer in words and
            # never generate. Once it has clearly finished replying and started
            # no work, say so immediately instead of burning the whole timeout.
            reply = await self._agent_reply(page)
            if reply and reply == settled_reply:
                raise AgentDeclinedError(reply)
            settled_reply = reply
        raise TimeoutError(
            "Flow did not finish the generation in time. Raise FLOW_VIDEO_TIMEOUT if "
            "the account is simply slow, or check the credit balance."
        )

    async def _approve_if_asked(self, page: Page) -> bool:
        """Approve the agent's generation proposal.

        Flow's agent will not spend credits without confirmation: it posts
        "Would you like me to kick off this generation, costing N credits?" with
        Approve / Reject and waits indefinitely. Calling this API is the caller's
        consent, so the proposal is approved once it appears.

        "Approve, do not ask again" is deliberately NOT used - that would change
        the user's account setting permanently as a side effect of one request.
        """
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            approve = page.locator(APPROVE_BUTTON).last
            if await approve.count() and await approve.is_visible():
                logger.info("Approving Flow's generation proposal.")
                await approve.click()
                await asyncio.sleep(3)
                return True
            # Fall back to matching the text node itself: the control is not
            # always a <button> in Flow's markup.
            text_hit = page.get_by_text(
                re.compile(r"^\s*Approve\s*$", re.IGNORECASE)
            ).last
            if await text_hit.count() and await text_hit.is_visible():
                logger.info("Approving Flow's generation proposal (text match).")
                await text_hit.click()
                await asyncio.sleep(3)
                return True
        return False

    async def _agent_reply(self, page: Page) -> str | None:
        """The agent's latest message, when it has answered rather than generated."""
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            nodes = page.locator(AGENT_REPLY)
            count = await nodes.count()
            if count:
                text = (await nodes.nth(count - 1).inner_text()).strip()
                # Ignore the prompt echo and any one-word status chrome.
                if len(text) > 40:
                    return text[:600]
        return None

    async def _save_tile_media(
        self, page: Page, tile: Tile, *, want: str | None = None
    ) -> dict[str, str | None]:
        """Download a finished tile's media into OUTPUT_DIR.

        The bytes are retried rather than trusted first time: Flow shows a tile
        before its blob is servable, and that gap reads as a 404 or a truncated
        body (lesson 28, "an id can exist before its bytes do").
        """
        deadline = asyncio.get_running_loop().time() + self.video_timeout_ms / 1000
        last: Exception | None = None
        while asyncio.get_running_loop().time() < deadline:
            url = await grid.media_url(page, tile)
            if url is None:
                await asyncio.sleep(5)
                continue
            try:
                data = await grid.download(page, url, timeout_ms=self.video_timeout_ms)
            except (RuntimeError, PlaywrightError, PlaywrightTimeoutError) as exc:
                last = exc
                logger.debug(f"Flow media not servable yet: {exc}")
                await asyncio.sleep(5)
                continue
            extension = _media_extension(data)
            if extension is None:
                last = RuntimeError(
                    f"Flow returned {len(data)} bytes that are not a recognised "
                    "image or video."
                )
                await asyncio.sleep(5)
                continue
            # The last word on what this is, taken from the bytes rather than
            # from the tile or the prompt. Everything above can be fooled; magic
            # bytes cannot, and returning a JPEG to /v1/video must never be a
            # thing this can do quietly (lesson 27).
            produced = "video" if extension in VIDEO_EXTENSIONS else "image"
            if want and produced != want:
                raise WrongMediaKindError(
                    f"Flow produced {produced} rather than {want} for this "
                    f"prompt: the saved bytes are {extension}. Its agent picks "
                    "the model from the wording - say what you want explicitly, "
                    "or set the kind in the composer."
                )
            name = f"{uuid.uuid4().hex}{extension}"
            (self.output_dir / name).write_bytes(data)
            return {"url": f"/files/{name}", "revised_prompt": tile.label}
        raise BrowserUnavailableError(
            "Flow finished the generation but never served its media"
            + (f": {last}" if last else ".")
        )

    async def _snapshot(self, page: Page, reason: str) -> Path | None:
        """Save what the page looked like when something went wrong."""
        target = (
            self.output_dir
            / f"debug_{reason}_{self.account.id}_{datetime.now(UTC):%Y%m%d%H%M%S}.png"
        )
        try:
            await page.screenshot(path=str(target))
        except (PlaywrightError, PlaywrightTimeoutError) as exc:
            logger.debug(f"Could not screenshot the failure: {exc}")
            return None
        # The grid's markup beside the picture. A "Failed" tile is read by its
        # text, and the one time that missed, the screenshot showed the tile
        # and nothing showed why the selector had not. The composer and any
        # open dialog come too: a submit that never happened is only
        # explained by what was in front of the prompt box.
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            html = await page.evaluate(SNAPSHOT_MARKUP)
            if html:
                target.with_suffix(".html").write_text(str(html)[:400_000])
        logger.warning(f"Flow failure on {self.account.id}; page saved to {target}.")
        return target

    @staticmethod
    def created_at() -> str:
        return datetime.now(UTC).isoformat(timespec="seconds")


def _one_line(text: str) -> str:
    """The prompt with every line break turned into a space."""
    return re.sub(r"[ \t]{2,}", " ", re.sub(r"[\r\n]+", " ", text)).strip()


def _media_extension(data: bytes) -> str | None:
    """Identify media from magic bytes; the served type is not trustworthy."""
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if data[4:8] == b"ftyp":
        return ".mp4"
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return ".webm"
    return None
