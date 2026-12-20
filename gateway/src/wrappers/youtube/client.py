"""Drive YouTube Studio in a persistent Playwright profile.

YouTube has a Data API, and the lab uses it (`tools/youtube`); this wrapper is
the other door, the one a person uses. Studio is driven through its own upload
dialog and edit page, signed in with the Google session a Firefox profile
already holds - the same session Flow and Gemini ride - and every channel that
account manages is reachable by switching to it, as a person does from the
avatar menu.

Everything is read back from Studio's own JSON (`studio.py`) before it is
reported: an upload is not done until Studio lists the video, an edit not
until the field reads back, a delete not until the video is gone. A field the
page would not take is reported in `warnings`, never silently dropped.

Selectors were written against Studio's web components (`ytcp-*`), which have
been stable for years, with role- and text-based fallbacks; when a step still
fails, a screenshot and the page's accessibility tree are saved under
`<output>/debug/` and named in the error, which is how a redesign becomes a
one-line fix.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import random
import re
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote

from core.nova_browser import Error as PlaywrightError
from core.nova_browser import Page
from core.nova_browser import TimeoutError as PlaywrightTimeoutError

from core import page_actions
from core.accounts import Account, has_session
from core.accounts import cookies_for as read_cookies
from core.browser_client import ManagedBrowser
from core.errors import SignedOutError as CoreSignedOutError
from core.lease import acquire
from core.nova_browser.launcher import open_context

from . import studio
from .direct import CONFIG_JS, StudioDirect

COOKIE_DOMAINS = ("google.com", "youtube.com")
LOGIN_COOKIES = ("SAPISID", "__Secure-1PSID")

UPLOAD_DIALOG = "ytcp-uploads-dialog"
FILE_INPUT = 'ytcp-uploads-file-picker input[type="file"], input[name="Filedata"]'
TITLE_BOX = "#title-textarea #textbox"
DESCRIPTION_BOX = "#description-textarea #textbox"
THUMBNAIL_INPUT = "input#file-loader"
SHOW_MORE = "#toggle-button"
NEXT = "#next-button"
DONE = "#done-button"
CLOSE = "#close-button"
ADVANCED = (
    "paid_promotion", "altered_content", "auto_chapters", "auto_places", "auto_concepts", "tags", "language",
    "caption_certification", "recording_date", "location", "license", "embeddable", "notify_subscribers",
    "shorts_remixing", "category", "comments", "comment_moderation", "who_can_comment", "comment_sort", "show_likes",
)
DISCOVERY = bool(__import__("os").environ.get("YOUTUBE_DISCOVERY"))
# Calls every Studio screen makes that carry nothing about the channel.
NOISE = ("att/", "log_event", "notification/", "feedback", "get_survey", "creator/get_creator_communications", "ars/")
PROGRESS = "ytcp-video-upload-progress:visible .progress-label, ytcp-video-upload-progress:visible"
VIDEO_LINK = "a.ytcp-video-info:visible, .video-url-fadeable a:visible, ytcp-video-info a:visible"

# Page text that means a person, not this wrapper, has to act.
CHALLENGE = re.compile(r"verify (that )?it'?s you|confirm (that )?it'?s you|unusual traffic|captcha|try again later", re.IGNORECASE)
SIGNED_OUT_HOSTS = ("accounts.google.com",)
DAILY_LIMIT = re.compile(r"daily upload limit|upload limit reached", re.IGNORECASE)


class BrowserUnavailableError(RuntimeError):
    """The Studio browser cannot serve this request right now (503)."""


class SignedOutError(CoreSignedOutError, BrowserUnavailableError):
    """The Google session in this profile is gone; a person has to sign in (401)."""


class StudioStepError(RuntimeError):
    """A step of a Studio flow failed; `step` names it and `debug` the evidence."""

    code = "upload_rejected"

    def __init__(self, step: str, message: str, debug: list[str] | None = None) -> None:
        super().__init__(f"{step}: {message}")
        self.step = step
        self.debug = debug or []


class WrongChannelError(StudioStepError):
    """Studio would not open the channel asked for. Nothing was written (409)."""

    code = "wrong_channel"


class ChannelTerminatedError(StudioStepError):
    """YouTube removed this channel; Studio shows its appeal page instead (422).

    A terminated channel's owner is sent to `studio.youtube.com/channel-appeal`
    ("<channel> was removed from YouTube … wasn't following our policy on …").
    Waited on as a page that never opened, it read "Studio did not open" for a
    channel that no longer exists (2026-11-05, eight channels at once).
    """

    code = "channel_terminated"


class UploadLimitError(StudioStepError):
    """YouTube refused the upload for the day (429)."""

    code = "rate_limited"


class NotBuiltYetError(RuntimeError):
    """A route exists so the lab's side can be built and tested, but driving
    this particular Studio screen has not had its live discovery pass yet
    (501) — see docs/browser-publishing.md, "Test & compare" and comment
    handling. Raised rather than guessed at: a selector written against
    documentation instead of a captured page is how a redesign of Studio goes
    unnoticed for months.
    """

    code = "not_implemented"


Progress = Callable[[str], Awaitable[None] | None]


class YouTubeStudioClient(ManagedBrowser):

    nova_wrapper = "youtube"
    display_name = "YouTube Studio"
    # Posts go out through this browser: its launch is next in line (core/idle.py).
    launch_priority = 0
    provider = "youtube-studio"
    unavailable_error = BrowserUnavailableError
    signed_out_error = SignedOutError

    def __init__(
        self,
        *,
        output_dir: Path,
        account: Account | None,
        profile_dir: Path | None = None,
        headless: bool = True,
        locale: str = "en-US",
        timeout: float = 60,
        upload_timeout: float = 3600,
        deep_probe_interval: float = 1800,
    ) -> None:
        self.account = account
        self.profile_dir = account.profile_dir if account is not None else profile_dir
        if self.profile_dir is None:
            raise ValueError("A YouTube Studio client needs an account or a profile_dir.")
        self.output_dir = output_dir.resolve()
        # Reads go straight to Studio's API once a page has shown its config.
        self.direct = StudioDirect(self.output_dir / "state" / f"youtube-studio-{getattr(account, 'id', 'default')}.json")
        self.headless = headless
        self.locale = locale
        self.timeout_ms = int(timeout * 1000)
        self.upload_timeout = upload_timeout
        self.authentication = "persistent-browser-profile"
        # One flow at a time per Google account: channel switching is
        # account-wide, so two tabs on two channels would write to one.
        self._setup_lifecycle(max_concurrent=1, deep_probe_interval=deep_probe_interval)
        self.channels_seen: dict[str, dict[str, Any]] = {}
        # Where Studio sent this account at launch when it has no channel yet
        # (YouTube's own first-channel page), else None. Only `create_channel`
        # may use such an account; every other flow refuses it as before.
        self.no_channel_url: str | None = None

    @property
    def id(self) -> str:
        return self.account.id if self.account else "default"

    # -- lifecycle ---------------------------------------------------------

    async def _launch(self) -> None:
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        self._lease = await asyncio.to_thread(
            acquire, self.profile_dir, account_id=self.id, provider="YouTube Studio", setting="YOUTUBE_PROFILE_DIR"
        )
        self.output_dir.mkdir(parents=True, exist_ok=True)
        context = await open_context(
            self, "youtube", self.profile_dir,
            headless=self.headless,
            locale=self.locale,
            viewport={"width": 1440, "height": 960},
        )
        self._adopt_context(context)
        context.set_default_timeout(self.timeout_ms)
        await self._install_session()
        page = await self.context.new_page()
        try:
            await self._goto_home(page, require_channel=False)
        finally:
            await self._close_page(page)

    def _session_fingerprint(self) -> str | None:
        if self.account is None:
            return None
        cookies = read_cookies(self.account.cookie_file, COOKIE_DOMAINS)
        values = sorted(f"{c['name']}={c['value']}" for c in cookies if c["name"] in LOGIN_COOKIES)
        return "|".join(values) or None

    @staticmethod
    def _startup_guidance(exc: Exception) -> str:
        lowered = str(exc).lower()
        if "already running" in lowered or ("profile" in lowered and "lock" in lowered):
            return "The YouTube Studio browser profile is locked by another process (another gateway on the same YOUTUBE_PROFILE_DIR?)."
        return f"Could not start the YouTube Studio browser: {exc}"

    async def _install_session(self) -> None:
        if self.account is None:
            raise SignedOutError(
                "No Firefox profile is signed in to Google. Sign in to YouTube in a profile, then import it from Settings → Gateway."
            )
        cookies = await asyncio.to_thread(read_cookies, self.account.cookie_file, COOKIE_DOMAINS)
        if not has_session(cookies, LOGIN_COOKIES):
            raise SignedOutError(
                f"Profile {self.account.id} holds no Google session (cookies have expired). Sign in to YouTube in it again."
            )
        await self.context.add_cookies(cookies)  # type: ignore[arg-type]
        self.authentication = self.account.source

    async def _goto_home(self, page: Page, *, require_channel: bool = True) -> None:
        # `/channel-appeal` is Studio itself, on an account whose default
        # channel YouTube removed: the account may still hold a live channel.
        landed = re.compile(r"studio\.youtube\.com/channel(/|-appeal)|accounts\.google\.com|/create_channel|www\.youtube\.com/?(\?|$)")
        # Twice the page timeout, then one reload: Studio's first load on nova
        # (two cores, two browsers, a render beside it) outlasted a minute and
        # an upload failed "did not open" with nothing wrong (2026-10-19).
        for attempt in range(2):
            try:
                if attempt == 0:
                    await page.goto(studio.STUDIO + "/", wait_until="domcontentloaded")
                else:
                    await page.reload(wait_until="domcontentloaded")
                await self._await_studio(page, landed, self.timeout_ms * 2)
                break
            except PlaywrightTimeoutError as exc:
                if attempt == 1:
                    # Where it stopped is the diagnosis: a sign-in page, a
                    # verification, or Studio itself not drawing. Profile 15
                    # failed this way all morning with nothing kept to look at.
                    await self._refuse_unusable(page)
                    evidence = await self._evidence(page, "studio open", str(exc))
                    raise BrowserUnavailableError(
                        f"YouTube Studio did not open (stopped at {page.url[:120]}): {str(exc).splitlines()[0]} ({', '.join(evidence)})"
                    ) from exc
        await self._refuse_unusable(page)
        if "studio.youtube.com" not in page.url:
            # Studio sends an account with no channel back to YouTube. The
            # browser itself is fine — it is the one account `create_channel`
            # can give a first channel — so launch keeps it and remembers why.
            self.no_channel_url = page.url
            if require_channel:
                raise self._no_channel_error()
        else:
            self.no_channel_url = None

    async def _await_studio(self, page: Page, landed: re.Pattern[str], timeout_ms: int) -> None:
        """Wait for Studio to land, answering YouTube's "Select a channel" on the way.

        An account with two channels is asked which one to open before Studio
        appears (`/signin_prompt`, a dialog of options and "Don't ask again").
        Profile 15 got its second channel (WildVista beside OddlyReal) and every
        upload on it then waited out the timeout on that dialog, which nothing
        here answered (2026-10-19). Any channel will do - each flow opens its
        own channel by URL next - and "Don't ask again" keeps it from returning.
        """
        deadline = time.monotonic() + timeout_ms / 1000
        while time.monotonic() < deadline:
            if landed.search(page.url):
                return
            chooser = page.get_by_role("dialog").filter(has=page.get_by_role("heading", name=re.compile(r"^select a channel$", re.IGNORECASE)))
            with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                if await chooser.count() and await chooser.first.is_visible():
                    remember = chooser.first.get_by_role("checkbox", name=re.compile(r"don.?t ask again", re.IGNORECASE))
                    if await remember.count() and not await remember.first.is_checked():
                        await remember.first.check(timeout=5_000)
                    await chooser.first.get_by_role("option").first.click(timeout=10_000)
                    await page.wait_for_timeout(3000)
                    continue
            await page.wait_for_timeout(1000)
        raise PlaywrightTimeoutError(f"Timeout {timeout_ms}ms exceeded waiting for Studio (at {page.url[:120]})")

    def _no_channel_error(self) -> BrowserUnavailableError:
        return BrowserUnavailableError(
            f"The Google account in profile {self.id} has no YouTube channel; Studio sent it to {self.no_channel_url}."
        )

    async def _refuse_unusable(self, page: Page) -> None:
        if any(host in page.url for host in SIGNED_OUT_HOSTS):
            raise SignedOutError(
                f"YouTube Studio sent profile {self.id} to Google sign-in: the session is not authenticated. Sign in again."
            )
        with contextlib.suppress(PlaywrightError):
            body = await page.locator("body").inner_text(timeout=3000)
            if CHALLENGE.search(body[:4000]):
                raise SignedOutError(
                    f"Google asks a person to verify profile {self.id} (session unavailable until someone does)."
                )

    def state(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "started": self.alive(),
            "ready": self.alive() and self.start_error is None,
            "signed_out": self.signed_out,
            "detail": self.start_error,
            "email": getattr(self.account, "email", None),
        }

    # -- small tools ---------------------------------------------------------

    async def _page(self, *, allow_no_channel: bool = False) -> Page:
        page = await self._new_page()
        if self.no_channel_url is not None and not allow_no_channel:
            await self._close_page(page)
            raise self._no_channel_error()
        page.set_default_timeout(self.timeout_ms)
        return page

    async def _call(self, page: Page, endpoint: str, body: dict[str, Any]) -> dict[str, Any]:
        """One of Studio's own API calls, made from inside the signed-in page."""
        result = await page.evaluate(studio.INNERTUBE_JS, [endpoint, body])
        status = int(result.get("status") or 0)
        if status in (401, 403) and result.get("error") == "signed_out":
            raise SignedOutError(f"Studio page for {self.id} has no Google session (unauthenticated).")
        if status >= 400 or result.get("json") is None:
            raise BrowserUnavailableError(f"Studio {endpoint} answered {status}: {result.get('text') or result.get('json')}")
        return result["json"]

    async def _evidence(self, page: Page, step: str, detail: str | None = None) -> list[str]:
        """A screenshot and the accessibility tree, for a failed step."""
        return await page_actions.evidence(page, self.output_dir / "debug", f"youtube-{self.id}", step, detail)

    # The ways to act on a page that does not settle (`core.page_actions`).
    _click = staticmethod(page_actions.click)
    _scroll = staticmethod(page_actions.scroll)
    _choose_item = staticmethod(page_actions.choose_item)
    _hover = staticmethod(page_actions.hover)
    _set_checked = staticmethod(page_actions.set_checked)

    @staticmethod
    def _dialog_button(page: Page, name: str) -> Any:
        """A button of the upload dialog by its name, the one copy on screen."""
        return page.get_by_role("button", name=re.compile(name, re.IGNORECASE)).filter(visible=True).last

    async def _press(self, page: Page, name: str) -> None:
        """Click one of the dialog's own buttons once it is enabled.

        Forced: Studio's dialog never settles for Playwright's "stable" check
        (its preview keeps animating), and waiting for it timed out on a
        button that was visible and enabled the whole time.
        """
        button = self._dialog_button(page, name)
        await button.wait_for(state="visible", timeout=30_000)
        # Studio keeps Next disabled while the file is still going up and being
        # processed; on nova that outlasted the minute this allowed and a Short
        # failed "stayed disabled" (CrystalCut, 2026-10-18). Five minutes.
        deadline = time.monotonic() + 300
        while await button.get_attribute("aria-disabled") == "true" or await button.is_disabled():
            await self._refuse_verification(page)
            if time.monotonic() > deadline:
                raise ValueError(f"the {name.strip('^$')} button stayed disabled for five minutes")
            await page.wait_for_timeout(1000)
        await self._click(button)
        await page.wait_for_timeout(1200)

    async def _refuse_terminated(self, page: Page, channel_id: str) -> None:
        """Studio's appeal page in place of the channel: YouTube removed it."""
        if "/channel-appeal" not in page.url:
            return
        said = ""
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            said = " ".join((await page.locator("body").inner_text(timeout=10_000)).split())[:400]
        raise ChannelTerminatedError(
            "channel",
            f"YouTube removed channel {channel_id}; Studio shows its appeal page: {said or 'no detail on the page'}. "
            "Nothing was written. Its owner may not use or create another channel until an appeal succeeds.",
            await self._evidence(page, "channel terminated"),
        )

    async def _refuse_verification(self, page: Page) -> None:
        """Google's "Verify that it's you" over the upload: a person's step, said as one.

        It sat over BuildBig's upload with every button behind it inert, and
        the upload waited out five minutes and failed "Next stayed disabled"
        (2026-10-19) - a selector-shaped message for an account that needs its
        owner to confirm it once in Studio.
        """
        dialog = page.get_by_role("dialog", name=re.compile(r"verify (that )?it'?s you", re.IGNORECASE))
        with contextlib.suppress(PlaywrightError):
            if await dialog.count() and await dialog.first.is_visible():
                raise SignedOutError(
                    f"Google asks the owner of profile {self.id} to verify that it is them before Studio will "
                    "continue. Open the profile in Settings -> Gateway -> Sign in, open YouTube Studio and complete it once."
                )

    async def _refuse_daily_limit(self, page: Page) -> None:
        """YouTube's per-channel upload limit: the dialog greys out and says so.

        An unverified channel gets a handful of uploads a day; past it, every
        control is disabled and the footer reads "Daily upload limit reached".
        That is a 429 with a known wait, never a selector problem.
        """
        with contextlib.suppress(PlaywrightError):
            banner = page.get_by_text(DAILY_LIMIT).filter(visible=True)
            if await banner.count():
                raise UploadLimitError(
                    "upload",
                    "YouTube says this channel reached its daily upload limit: wait 24 hours, or verify the "
                    "channel (youtube.com/verify) for a higher limit",
                    await self._evidence(page, "daily limit"),
                )

    async def _close_tips(self, page: Page) -> int:
        """Close Studio's one-time feature tips ("Now you can choose who can comment…").

        Each is a small dialog of its own - a heading and a Close or Got it
        button - laid over the page, and it swallows the click meant for Next.
        The upload dialog is never one of them, on any step: it carries Next,
        Back or Save, and its own X is also named Close - matching it by the
        title box alone closed it on Video elements, where there is no title
        box, and left a draft ("All changes saved").
        """
        closed = 0
        tips = (
            page.get_by_role("dialog")
            # "Continue" is the "Welcome to YouTube Studio" card's only button:
            # left open on a profile's first visit it swallowed VeggieTale's
            # Publish, and the video stayed a draft (2026-10-19).
            .filter(has=page.get_by_role("button", name=re.compile(r"^(close|got it|dismiss|no thanks|not now|continue)$", re.IGNORECASE)))
            .filter(has_not=page.locator(TITLE_BOX))
            .filter(has_not=page.get_by_role("button", name=re.compile(r"^(next|back|save|publish|schedule|done)$", re.IGNORECASE)))
            .filter(has_not=page.locator("ytcp-uploads-dialog, #step-badge-0, ytcp-video-metadata-editor"))
        )
        with contextlib.suppress(PlaywrightError):
            for index in reversed(range(await tips.count())):
                tip = tips.nth(index)
                if not await tip.is_visible():
                    continue
                await tip.get_by_role(
                    "button", name=re.compile(r"^(close|got it|dismiss|no thanks|not now)$", re.IGNORECASE)
                ).first.click(timeout=3000)
                closed += 1
                await page.wait_for_timeout(400)
        return closed

    async def _step(self, page: Page, step: str, action: Callable[[], Awaitable[Any]]) -> Any:
        """One required step; a tip in the way is closed and the step tried once more."""
        for attempt in (1, 2):
            try:
                return await action()
            except (SignedOutError, StudioStepError):
                raise
            except (PlaywrightError, PlaywrightTimeoutError, TimeoutError, AssertionError, ValueError) as exc:
                await self._refuse_unusable(page)
                await self._refuse_daily_limit(page)
                if attempt == 1 and await self._close_tips(page):
                    continue
                raise StudioStepError(step, (str(exc).splitlines() or [type(exc).__name__])[0][:300], await self._evidence(page, step, str(exc))) from exc
        raise AssertionError("unreachable")

    async def _soft(self, page: Page, step: str, action: Callable[[], Awaitable[Any]], warnings: list[str]) -> None:
        """An optional field: tried, and reported if the page would not take it."""
        try:
            await action()
        except Exception as exc:  # noqa: BLE001 - reported, never fatal
            evidence = await self._evidence(page, step, str(exc))
            with contextlib.suppress(Exception):
                await self._dismiss_overlays(page)
            warnings.append(f"{step}: {(str(exc).splitlines() or [type(exc).__name__])[0][:200]}" + (f" ({evidence[0]})" if evidence else ""))

    @staticmethod
    async def _human_pause(low: float = 0.4, high: float = 1.2) -> None:
        await asyncio.sleep(random.uniform(low, high))

    @staticmethod
    async def _replace_text(page: Page, selector: str, text: str) -> None:
        await page_actions.replace_text(page, page.locator(selector).filter(visible=True).first, text)

    async def _pick_from_dropdown(self, page: Page, trigger: str, option: str) -> None:
        await page_actions.scroll(page.locator(trigger).first)
        await self._click(page.locator(trigger).first)
        item = page.locator(
            "tp-yt-paper-listbox tp-yt-paper-item:visible, ytcp-text-menu tp-yt-paper-item:visible, [role=option]:visible, [role=menuitem]:visible"
        ).filter(has_text=re.compile(rf"^\s*{re.escape(option)}\s*$", re.IGNORECASE))
        await item.first.wait_for(state="visible", timeout=8000)
        await self._click(item.first)

    # -- channels ----------------------------------------------------------

    async def channels(self) -> list[dict[str, Any]]:
        """Every channel this Google account can upload to."""
        async with self._slots:
            page = await self._page()
            try:
                return await self._list_channels(page)
            finally:
                await self._close_page(page)

    async def _list_channels(self, page: Page) -> list[dict[str, Any]]:
        """Every Google account in this profile, then every channel each manages."""
        await page.goto("https://www.youtube.com/", wait_until="domcontentloaded")
        await self._refuse_unusable(page)
        raw = await page.evaluate(
            """async () => {
                const r = await fetch('/getAccountSwitcherEndpoint', {credentials: 'include'});
                return {status: r.status, text: await r.text()};
            }"""
        )
        if int(raw.get("status") or 0) >= 400:
            raise BrowserUnavailableError(f"The account switcher answered {raw.get('status')}")
        accounts = studio.channels_from_switcher(json.loads(studio.strip_xssi(raw["text"])))
        found: dict[str, dict[str, Any]] = {}
        for account in accounts:
            authuser = account.get("authuser") or 0
            listed: list[dict[str, Any]] = []
            with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                await page.goto(f"https://www.youtube.com/channel_switcher?authuser={authuser}", wait_until="domcontentloaded")
                await page.wait_for_function("() => window.ytInitialData", timeout=self.timeout_ms)
                listed = studio.channels_from_switcher(await page.evaluate("() => window.ytInitialData"))
            for channel in listed or [account]:
                channel["authuser"] = channel.get("authuser") if channel.get("authuser") is not None else authuser
                channel["google_account"] = account.get("title")
                if channel.get("channel_id"):
                    found.setdefault(channel["channel_id"], channel)
        for channel in found.values():
            self.channels_seen[channel["channel_id"]] = channel
        return list(found.values())

    async def _open_channel(self, page: Page, channel_id: str, path: str = "") -> None:
        """Open Studio on `channel_id`, switching identity if needed, and prove it."""
        if not studio.CHANNEL_ID.match(channel_id):
            raise WrongChannelError("channel", f"{channel_id!r} is not a YouTube channel id (UC…)")

        async def active() -> str | None:
            with contextlib.suppress(PlaywrightTimeoutError):
                await page.wait_for_url(re.compile(r"/channel/UC|/channel-appeal|accounts\.google\.com"), timeout=self.timeout_ms)
            await self._refuse_unusable(page)
            await self._refuse_terminated(page, channel_id)
            with contextlib.suppress(PlaywrightError):
                await page.wait_for_function("() => window.ytcfg && window.ytcfg.get", timeout=self.timeout_ms)
            return (await page.evaluate(studio.PAGE_STATE_JS)).get("channel_id")

        await page.goto(f"{studio.STUDIO}/channel/{channel_id}{path}", wait_until="domcontentloaded")
        if await active() == channel_id:
            return
        known = self.channels_seen.get(channel_id)
        if known is None:
            await self._list_channels(page)
            known = self.channels_seen.get(channel_id)
        if known is not None:
            target = quote(f"{studio.STUDIO}/channel/{channel_id}{path}", safe="")
            # The switcher's own sign-in link first, pointed at Studio: it is
            # exactly what YouTube's avatar menu follows.
            if known.get("signin_url"):
                link = studio.with_next(known["signin_url"], f"{studio.STUDIO}/channel/{channel_id}{path}")
                if known.get("page_id") and "pageid=" not in link:
                    link += f"&pageid={known['page_id']}"
                await page.goto(link, wait_until="domcontentloaded")
                if await active() == channel_id:
                    return
            # The switch YouTube's own avatar menu makes: sign in as that
            # Google account (`authuser`) and, for a brand channel, that page.
            switch = (
                "https://www.youtube.com/signin?action_handle_signin=true&skip_identity_prompt=true"
                f"&authuser={known.get('authuser') or 0}&next={target}"
            )
            if known.get("page_id"):
                switch += f"&pageid={known['page_id']}"
            await page.goto(switch, wait_until="domcontentloaded")
            if await active() == channel_id:
                return
            # Studio itself takes the account index on its own URLs.
            await page.goto(
                f"{studio.STUDIO}/channel/{channel_id}{path}{'&' if '?' in path else '?'}authuser={known.get('authuser') or 0}",
                wait_until="domcontentloaded",
            )
            if await active() == channel_id:
                return
        raise WrongChannelError(
            "channel",
            f"Studio opened {(await page.evaluate(studio.PAGE_STATE_JS)).get('channel_id')} instead of {channel_id}; "
            f"this Google account does not manage it. Nothing was uploaded.",
            await self._evidence(page, "channel"),
        )

    # -- reads -------------------------------------------------------------

    async def _direct(self, channel_id: str, endpoint: str, body: dict[str, Any]) -> dict[str, Any] | None:
        """Studio's answer without a page, or None (use the page)."""
        if self.account is None:
            return None
        try:
            cookies = await asyncio.to_thread(read_cookies, self.account.cookie_file, COOKIE_DOMAINS)
        except Exception:  # noqa: BLE001 - the page path reads them its own way
            return None
        return await self.direct.call(channel_id, endpoint, body, cookies)

    async def _remember(self, page: Page) -> None:
        with contextlib.suppress(Exception):
            self.direct.remember(await page.evaluate(CONFIG_JS))

    async def videos(self, channel_id: str, video_ids: list[str]) -> list[dict[str, Any]]:
        answer = await self._direct(channel_id, "creator/get_creator_videos", studio.get_videos_body(video_ids))
        if answer is not None:
            return studio.videos_of(answer)
        async with self._slots:
            page = await self._page()
            try:
                await self._open_channel(page, channel_id)
                await self._remember(page)
                return await self._read_videos(page, video_ids)
            finally:
                await self._close_page(page)

    async def _read_videos(self, page: Page, video_ids: list[str]) -> list[dict[str, Any]]:
        answer = await self._call(page, "creator/get_creator_videos", studio.get_videos_body(video_ids))
        return studio.videos_of(answer)

    async def recent(self, channel_id: str, *, limit: int = 30) -> list[dict[str, Any]]:
        direct: list[dict[str, Any]] = []
        for shorts in (False, True):
            answer = await self._direct(channel_id, "creator/list_creator_videos", studio.list_videos_body(channel_id, page_size=limit, shorts=shorts))
            if answer is None:
                break
            direct += studio.videos_of(answer)
        else:
            direct.sort(key=lambda v: v.get("created_at") or 0, reverse=True)
            return direct[:limit]
        async with self._slots:
            page = await self._page()
            try:
                await self._open_channel(page, channel_id)
                await self._remember(page)
                found: list[dict[str, Any]] = []
                for shorts in (False, True):
                    answer = await self._call(
                        page, "creator/list_creator_videos", studio.list_videos_body(channel_id, page_size=limit, shorts=shorts)
                    )
                    found += studio.videos_of(answer)
                found.sort(key=lambda v: v.get("created_at") or 0, reverse=True)
                return found[:limit]
            finally:
                await self._close_page(page)

    async def _capture(self, page: Page, urls: list[str], *, settle_ms: int = 4000) -> list[dict[str, Any]]:
        """Open each Studio screen and keep every JSON answer it loads."""
        captured: list[dict[str, Any]] = []
        pending: list[asyncio.Task[None]] = []

        async def keep(response: Any) -> None:
            request = response.request
            if DISCOVERY:
                with contextlib.suppress(OSError), (self.output_dir / "debug" / "requests.log").open("a") as log:
                    log.write(f"{request.resource_type}\t{request.method}\t{response.status}\t{response.url[:200]}\n")
            if request.resource_type not in ("xhr", "fetch"):
                return
            host = response.url.split("/")[2] if "://" in response.url else ""
            if not host.endswith(("youtube.com", "googleapis.com", "google.com")):
                return
            path = response.url.split(host, 1)[1].split("?")[0]
            endpoint = path.split("/youtubei/v1/", 1)[1] if "/youtubei/v1/" in path else f"{host}{path}"
            if endpoint.startswith(NOISE):
                return
            with contextlib.suppress(Exception):
                text = await response.text()
                body = json.loads(studio.strip_xssi(text))
                captured.append({"endpoint": endpoint, "screen": page.url, "body": body})

        def on_response(response: Any) -> None:
            pending.append(asyncio.ensure_future(keep(response)))

        page.on("response", on_response)
        try:
            for url in urls:
                await page.goto(url, wait_until="domcontentloaded")
                await self._refuse_unusable(page)
                with contextlib.suppress(PlaywrightTimeoutError):
                    await page.wait_for_load_state("networkidle", timeout=20_000)
                await page.wait_for_timeout(settle_ms)
                if DISCOVERY:
                    await self._evidence(page, "screen " + url.rstrip("/").split("/", 5)[-1][:60])
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
        finally:
            page.remove_listener("response", on_response)
        return captured

    def _save_raw(self, kind: str, key: str, captured: list[dict[str, Any]]) -> str:
        folder = self.output_dir / "analytics"
        folder.mkdir(parents=True, exist_ok=True)
        name = f"youtube-{kind}-{key}-{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}.json"
        (folder / name).write_text(json.dumps(captured, ensure_ascii=False))
        return f"/files/analytics/{name}"

    async def _query_analytics(self, page: Page, channel_id: str, video_id: str | None, days: int) -> tuple[list[dict[str, Any]], dict[str, str]]:
        """Each analytics table as its own dashboard call; a refused one is noted, not fatal."""
        end = datetime.now(UTC).date() + timedelta(days=1)
        start = end - timedelta(days=days)
        answers: list[dict[str, Any]] = []
        errors: dict[str, str] = {}
        for key, node in studio.analytics_queries(channel_id, video_id=video_id, start=start, end=end).items():
            body = None
            for attempt in range(3):
                try:
                    body = await self._call(page, "creator/get_channel_dashboard", studio.dashboard_body(channel_id, {key: node}))
                except BrowserUnavailableError as exc:
                    errors[key] = str(exc)[:300]
                    break
                # Studio sometimes answers before the analytics card is ready
                # (it names it in followUpCardIds); asked again, it is there.
                if studio.has_facts(body):
                    break
                await page.wait_for_timeout(1500 * (attempt + 1))
            if body is None or key in errors:
                continue
            if not studio.has_facts(body):
                errors[key] = "Studio did not answer this table (no analytics card after three asks)"
            answers.append({"endpoint": f"analytics/{key}", "query": node, "body": body})
        return answers, errors

    async def _analytics(self, channel_id: str, video_id: str | None, days: int) -> dict[str, Any]:
        async with self._slots:
            page = await self._page()
            try:
                await self._open_channel(page, channel_id)
                answers, errors = await self._query_analytics(page, channel_id, video_id, days)
                comments_screen = (
                    f"{studio.STUDIO}/video/{video_id}/comments" if video_id else f"{studio.STUDIO}/channel/{channel_id}/comments/inbox"
                )
                screens = [comments_screen] + ([] if video_id else [f"{studio.STUDIO}/channel/{channel_id}"])
                # The comments screen's own thread list is a second, lazy RPC
                # after the page's first paint - 2.5 s only ever caught
                # `comment/check_creator_comments_bulk_action` (an eligibility
                # check, not the comments) and `comments` came back empty on
                # every real video tried. Discovered live, 2026-10-09.
                captured = await self._capture(page, screens, settle_ms=8000)
                video = (await self._read_videos(page, [video_id]) or [None])[0] if video_id else None
            finally:
                await self._close_page(page)
        everything = answers + captured
        flat = studio.flatten_analytics(answers)
        dashboard = studio.flatten_analytics([c for c in captured if c["endpoint"] == "creator/get_channel_dashboard"])
        return {
            "channel_id": channel_id,
            "video_id": video_id,
            "days": days,
            "video": video,
            "headline": studio.headline(flat["totals"]),
            "totals": flat["totals"],
            "sections": {**dashboard["sections"], **flat["sections"]},
            "tables": flat["tables"],
            "comments": comments_from(captured),
            "errors": errors,
            "raw_file": self._save_raw("video" if video_id else "channel", video_id or channel_id, everything),
            "endpoints": sorted({entry["endpoint"] for entry in everything}),
        }

    async def _read_channel_settings(self, page: Page, channel_id: str) -> dict[str, Any]:
        # 3 s was enough on a laptop; on nova (two cores) Customization had not
        # asked for its settings yet and every update failed "loaded no
        # settings" (2026-10-18). Ten seconds, then one reload with twenty.
        answer = None
        for settle_ms in (10_000, 20_000):
            captured = await self._capture(page, [f"{studio.STUDIO}/channel/{channel_id}/editing/profile"], settle_ms=settle_ms)
            answer = next((c["body"] for c in captured if c["endpoint"] == "channel_edit/get_channel_page_settings"), None)
            if answer is not None:
                break
        if answer is None:
            raise StudioStepError("channel settings", "Studio's Customization page loaded no settings", await self._evidence(page, "channel settings"))
        return studio.parse_channel_settings(answer)

    async def channel_settings(self, channel_id: str) -> dict[str, Any]:
        """The channel's profile as Studio's Customization page holds it."""
        async with self._slots:
            page = await self._page()
            try:
                await self._open_channel(page, channel_id)
                return await self._read_channel_settings(page, channel_id)
            finally:
                await self._close_page(page)

    async def update_channel(self, channel_id: str, request: dict[str, Any], files: dict[str, Path]) -> dict[str, Any]:
        """Change the channel's profile through Customization -> Profile, Publish, read it back.

        YouTube allows two name and two handle changes in 14 days; Studio
        refuses a third, and the read-back reports what actually stands.
        """
        async with self._slots:
            page = await self._page()
            warnings: list[str] = []
            try:
                await self._open_channel(page, channel_id)
                before = await self._read_channel_settings(page, channel_id)
                await self._close_tips(page)
                boxes = {
                    "name": page.get_by_role("textbox", name="Enter channel name"),
                    "handle": page.get_by_role("textbox", name="Set your handle"),
                    "description": page.get_by_role("textbox", name=re.compile(r"^tell viewers about your channel", re.IGNORECASE)),
                    "email": page.get_by_role("textbox", name="Email address"),
                }
                for key, box in boxes.items():
                    value = request.get(key)
                    if value is None or value == before.get(key):
                        continue

                    async def write(box: Any = box, value: str = value, key: str = key) -> None:
                        # Studio's "textbox" is a wrapper around the real field;
                        # writing into the wrapper changed nothing, and with no
                        # read-back the handle and description silently stayed
                        # as they were (CrystalCut, 2026-10-18). Write into the
                        # field itself, and check it took.
                        target = box.first
                        inner = target.locator("input, textarea, [contenteditable='true']")
                        if await inner.count():
                            target = inner.first
                        await page_actions.replace_text(page, target, value, verify=True)
                        if key == "handle":
                            # YouTube checks a new handle's availability in the
                            # background; Publish pressed before that settled kept
                            # the old one (LittleFeast, 2026-10-18).
                            await page.wait_for_timeout(8000)

                    await self._step(page, key, write)
                for key, label in (("banner", r"^banner image"), ("picture", r"^picture"), ("watermark", r"^video watermark")):
                    if key not in files:
                        continue

                    async def upload(label: str = label, path: Path = files[key], key: str = key) -> None:
                        # Visible only: the first match was a hidden copy, and
                        # measuring it waited out the page's 60 s timeout. The
                        # picture's heading is one run inside a longer text
                        # block, so it is anchored on the profile image itself.
                        section = (
                            page.get_by_role("img", name="Profile picture").filter(visible=True).first
                            if key == "picture"
                            else page.get_by_text(re.compile(label, re.IGNORECASE)).filter(visible=True).first
                        )
                        button = page.get_by_role("button", name=re.compile(r"^(change|upload)$", re.IGNORECASE)).filter(
                            visible=True
                        )
                        # The section's own button: the first Change/Upload at or below its heading.
                        top = (await section.bounding_box(timeout=15_000) or {"y": 0})["y"]
                        chosen = None
                        for index in range(await button.count()):
                            box = await button.nth(index).bounding_box()
                            if box and box["y"] >= top - 5:
                                chosen = button.nth(index)
                                break
                        if chosen is None:
                            raise ValueError(f"no upload button under {label}")
                        async with page.expect_file_chooser(timeout=15_000) as chooser:
                            await page_actions.click(chosen)
                        await (await chooser.value).set_files(str(path))
                        # Studio opens a crop dialog; Done keeps the whole picture.
                        done = page.get_by_role("button", name=re.compile(r"^done$", re.IGNORECASE)).filter(visible=True)
                        with contextlib.suppress(PlaywrightTimeoutError):
                            await done.first.wait_for(timeout=20_000)
                            await page_actions.click(done.first)

                    await self._soft(page, key, upload, warnings)
                publish = page.get_by_role("button", name="Publish", exact=True).filter(visible=True).first
                await page.wait_for_timeout(800)

                async def publishable() -> bool:
                    return await publish.get_attribute("aria-disabled") != "true" and await publish.is_enabled()

                handle_changed = request.get("handle") is not None and request["handle"] != before.get("handle")
                if not await publishable() and handle_changed and before.get("handle"):
                    # A handle Studio will not take (taken, too short, a
                    # reserved word) keeps Publish disabled, and skipping it
                    # silently lost the description and art as well
                    # (CrystalCut, 2026-10-18). Say why, put the old handle
                    # back, and publish everything else.
                    shown = await page.get_by_text(re.compile(r"handle", re.IGNORECASE)).filter(visible=True).all_inner_texts()
                    reason = next((text for text in shown if re.search(r"not available|isn't available|already|invalid|can't|must", text, re.IGNORECASE)), "")
                    warnings.append(f"Studio would not take the handle {request['handle']!r}{f' ({reason.strip()[:120]})' if reason else ''}; kept {before['handle']!r}")
                    await self._evidence(page, "handle refused")
                    old_handle = before["handle"]

                    async def restore() -> None:
                        target = boxes["handle"].first
                        inner = target.locator("input, textarea, [contenteditable='true']")
                        if await inner.count():
                            target = inner.first
                        await page_actions.replace_text(page, target, old_handle, verify=True)
                        await page.wait_for_timeout(8000)

                    await self._soft(page, "handle", restore, warnings)
                if await publishable():
                    await self._step(page, "publish", lambda: self._press(page, r"^publish$"))
                    await page.wait_for_timeout(4000)
                else:
                    warnings.append("Studio kept Publish disabled; nothing was saved")
                    await self._evidence(page, "publish disabled")
                after = await self._read_channel_settings(page, channel_id)
                for key in ("name", "handle", "description", "email"):
                    if request.get(key) is not None and (after.get(key) or "").strip() != request[key].strip():
                        warnings.append(f"{key} reads back as {after.get(key)!r}")
                return {"channel_id": channel_id, "before": before, "settings": after, "warnings": warnings}
            finally:
                await self._close_page(page)

    async def discover_screen(self, channel_id: str, path: str) -> dict[str, Any]:
        """Discovery only: a Studio screen's accessibility tree and the JSON it loads."""
        async with self._slots:
            page = await self._page()
            try:
                await self._open_channel(page, channel_id)
                captured = await self._capture(page, [f"{studio.STUDIO}/channel/{channel_id}/{path}"], settle_ms=5000)
                tree = await page.locator("body").aria_snapshot(timeout=15_000)
                state = await page.evaluate(studio.PAGE_STATE_JS)
                return {"url": page.url, "state": state, "aria": tree[:80_000], "endpoints": sorted({c["endpoint"] for c in captured}), "raw_file": self._save_raw("discover", channel_id, captured)}
            finally:
                await self._close_page(page)

    async def discover_names(self, channel_id: str) -> dict[str, Any]:
        """Discovery only: the analytics column names Studio's own scripts know."""
        async with self._slots:
            page = await self._page()
            try:
                await self._open_channel(page, channel_id, "/analytics/tab-overview/period-default")
                await page.wait_for_timeout(5000)
                return await page.evaluate(ENUM_SCAN_JS, ["VIDEO_THUMBNAIL_IMPRESSIONS_VTR", "TRAFFIC_SOURCE_TYPE"])
            finally:
                await self._close_page(page)

    async def video_analytics(self, channel_id: str, video_id: str, *, days: int = 28) -> dict[str, Any]:
        """Every number Studio keeps for one video, plus its comments.

        Headline totals (views, watch time, subscribers, impressions, CTR,
        average view, likes, comments, shares), each breakdown (by day,
        traffic source, country, age, gender, device, playback location,
        subscribed status) and the retention curve, asked of Studio directly;
        the comments as the comments screen loads them. The tables travel
        inline, the whole capture is saved under /files/analytics/.
        """
        return await self._analytics(channel_id, video_id, days)

    async def channel_analytics(self, channel_id: str, *, days: int = 28) -> dict[str, Any]:
        """The same for a whole channel, with its top videos and the dashboard."""
        return await self._analytics(channel_id, None, days)

    async def create_channel(self, name: str) -> dict[str, Any]:
        """Create a new (brand) channel in this account and read its id back.

        Not reached from Studio at all: its avatar flyout only offers
        "Switch account" (other signed-in Google accounts on this profile),
        and Settings → Channel → Advanced settings dropped the legacy
        "create a new channel" control years ago. The live control is
        `youtube.com/account`'s "Create a new channel" link, which opens a
        dialog asking only for a name (a handle is optional and left blank —
        YouTube assigns one automatically). That link's `channel_creation_token`
        is minted fresh on every `/account` load, so it is followed rather
        than hardcoded. The dialog never reports the new channel's id itself,
        so it is found by diffing `channels()` before and after.

        An account past its first extra channel can hit Google's own
        anti-abuse gate instead: the link is simply gone from `/account`, or
        (reached the same way from `/channel_switcher`'s "Create a channel")
        opens "Get advanced features … complete a quick, one-time
        verification" rather than the name dialog. Both are detected and
        raised as a named, actionable error rather than left to time out
        looking like a broken selector — a person has to clear this once in
        YouTube Studio; no retry here will.
        """
        async with self._slots:
            page = await self._page(allow_no_channel=True)
            try:
                first = self.no_channel_url is not None
                before = set() if first else {c["channel_id"] for c in await self._list_channels(page) if c.get("channel_id")}
                if first:
                    # An account with no channel at all: Studio itself redirects
                    # it to YouTube's "create your channel" dialog (a fresh
                    # `channel_creation_token` each time), the same name form
                    # an extra channel gets — and no verification gate, which
                    # Google keeps for a *second* channel.
                    await self._step(page, "first-channel page", lambda: self._goto_home(page, require_channel=False))
                    if self.no_channel_url is None:
                        first = False  # it has one after all (made elsewhere since launch)
                        before = {c["channel_id"] for c in await self._list_channels(page) if c.get("channel_id")}
                if not first:
                    await self._step(page, "account page", lambda: page.goto("https://www.youtube.com/account", wait_until="domcontentloaded"))
                    await self._refuse_unusable(page)
                    create_link = page.get_by_role("link", name="Create a new channel")
                    if not await self._account_page_offers(page, create_link):
                        raise self._verification_required_error(await self._evidence(page, "create channel"))
                    await self._step(page, "open create-channel dialog", lambda: self._click(create_link))
                state = await self._wait_for_create_dialog(page, timeout=30.0)
                if state == "verify":
                    raise self._verification_required_error(await self._evidence(page, "create channel"))
                if state != "name":
                    raise StudioStepError(
                        "create channel", "Neither the name dialog nor a verification prompt appeared", await self._evidence(page, "create channel")
                    )
                name_box = page.get_by_role("textbox", name="Name").filter(visible=True).first
                await self._step(page, "channel name", lambda: page_actions.replace_text(page, name_box, name))
                # A brand channel's dialog can carry a consent box ("I
                # understand that I'm creating a new Google Account …") that
                # keeps Create disabled until ticked; pressing it then did
                # nothing at all, and the run reported "never listed" on three
                # accounts (2026-10-18). Tick whatever the dialog asks first.
                for box in await page.get_by_role("checkbox").filter(visible=True).all():
                    with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                        if not await box.is_checked():
                            await box.check(timeout=5_000)
                # YouTube checks the auto-filled handle in the background after
                # the name changes; pressing Create before that check settles
                # answers "Failed to create channel. Please try changing your
                # channel name" — every attempt on nova did, and each failure
                # moved the account toward Google's phone check. A person's
                # pace never hits it. Wait for the handle to hold still and for
                # Create to be enabled, then press.
                await self._settle_handle(page)
                await self._step(page, "create channel", lambda: self._press(page, r"^create channel$"))
                await page.wait_for_timeout(6000)
                # What the dialog said right after the press — the evidence a
                # silent failure needs, before the read-back navigates away.
                pressed = await self._evidence(page, "create channel pressed")
                if await page.get_by_text("Failed to create channel").count():
                    raise StudioStepError(
                        "create channel",
                        "YouTube answered 'Failed to create channel. Please try changing your channel name' — stop here rather than "
                        "try another account: each refused attempt counts toward Google's phone-verification gate.",
                        pressed,
                    )
                # YouTube lists a new channel some seconds after the dialog
                # closes — longer on a slow host — so read the list until it
                # shows up rather than once after a fixed pause.
                created = None
                deadline = time.monotonic() + 45
                while created is None and time.monotonic() < deadline:
                    await page.wait_for_timeout(5000)
                    after = await self._list_channels(page)
                    created = next((c for c in after if c.get("channel_id") and c["channel_id"] not in before), None)
                if created is None:
                    raise StudioStepError("create channel", "YouTube never listed a new channel after creation", pressed + await self._evidence(page, "create channel"))
                self.no_channel_url = None
                return {"channel_id": created["channel_id"], "title": created.get("title") or name, "handle": created.get("handle")}
            finally:
                await self._close_page(page)

    async def _account_page_offers(self, page: Page, create_link: Any, *, timeout: float = 30.0) -> bool:
        """Whether `/account` offers "Create a new channel", once it has actually drawn.

        `domcontentloaded` is only YouTube's empty shell: the settings list is
        drawn by script afterwards, and on a slow host (nova, two cores) it was
        still a nine-line skeleton when the link was counted, so every account
        read as "needs phone verification" (2026-10-18; it worked on a laptop).
        The link absent from a page that *has* drawn its settings list is the
        real gate; a page that never draws is a load failure, said as one.
        """
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if await create_link.count():
                return True
            await page.wait_for_timeout(500)
        drawn = await page.get_by_role("link", name="Time management").count()
        if not drawn:
            raise StudioStepError(
                "account page", f"youtube.com/account never drew its settings in {int(timeout)} s", await self._evidence(page, "account page")
            )
        return False

    async def _settle_handle(self, page: Page, *, timeout: float = 30.0) -> None:
        """Wait until the create dialog's Handle field has held one value for a few seconds and Create is enabled."""
        handle = page.get_by_role("textbox", name="Handle").filter(visible=True).first
        create = page.get_by_role("button", name=re.compile(r"^create channel$", re.IGNORECASE)).filter(visible=True).first
        deadline = time.monotonic() + timeout
        last, steady_since = None, time.monotonic()
        while time.monotonic() < deadline:
            value = await handle.input_value() if await handle.count() else ""
            if value != last:
                last, steady_since = value, time.monotonic()
            busy = await page.get_by_text(re.compile(r"checking|verifying", re.IGNORECASE)).filter(visible=True).count()
            enabled = await create.count() and await create.is_enabled()
            if value and not busy and enabled and time.monotonic() - steady_since >= 4.0:
                return
            await page.wait_for_timeout(500)
        # Not fatal: an older dialog has no handle field. Press anyway, after a person-like pause.
        await page.wait_for_timeout(3000)

    @staticmethod
    def _verification_required_error(evidence: list[str]) -> StudioStepError:
        return StudioStepError(
            "create channel",
            'YouTube is asking this account for a one-time phone verification before it will create '
            'another channel ("Get advanced features", reached the same way from youtube.com/channel_switcher\'s '
            "own \"Create a channel\"). This is Google's own anti-abuse gate, not a selector problem — a person "
            "has to verify the account once in YouTube Studio, then retry.",
            evidence,
        )

    async def _wait_for_create_dialog(self, page: Page, *, timeout: float = 10.0) -> str:
        """Which of the two dialogs "Create a new channel" can open: the name form, or a verification gate."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if await page.get_by_text("Get advanced features").count():
                return "verify"
            if await page.get_by_role("textbox", name="Name").filter(visible=True).count():
                return "name"
            await page.wait_for_timeout(300)
        return "timeout"

    # -- writes ------------------------------------------------------------

    async def upload(self, request: dict[str, Any], video: Path, thumbnail: Path | None, progress: Progress) -> dict[str, Any]:
        """Upload one video through Studio's dialog, with every setting asked for."""
        async with self._slots:
            page = await self._page()
            warnings: list[str] = []
            created: dict[str, Any] = {}

            async def on_response(response: Any) -> None:
                if "/upload/createvideo" in response.url:
                    with contextlib.suppress(Exception):
                        body = json.loads(await response.text())
                        if body.get("videoId"):
                            created["video_id"] = body["videoId"]
                        elif body.get("contents"):
                            created.setdefault("raw", body)

            page.on("response", lambda response: asyncio.ensure_future(on_response(response)))
            try:
                await progress("opening the channel")
                await self._open_channel(page, request["channel_id"], "/videos/upload?d=ud")
                dialog = page.locator(UPLOAD_DIALOG)

                async def choose_file() -> None:
                    # `?d=ud` opens the picker, sometimes slowly. The dialog
                    # element is always in the page, hidden, so the test is
                    # whether the *picker* is visible; if it never shows,
                    # YouTube's own upload address is the next way in, and
                    # Create -> Upload videos the last.
                    picker = page.locator("ytcp-uploads-file-picker")

                    async def shown(timeout: float) -> bool:
                        with contextlib.suppress(PlaywrightTimeoutError):
                            await picker.first.wait_for(state="visible", timeout=timeout)
                        return await picker.first.is_visible()

                    if not await shown(20_000):
                        await page.goto("https://www.youtube.com/upload", wait_until="domcontentloaded")
                        await self._refuse_unusable(page)
                        if not await shown(30_000) or (await page.evaluate(studio.PAGE_STATE_JS)).get("channel_id") != request["channel_id"]:
                            await self._open_channel(page, request["channel_id"], "/videos/upload")
                            await self._click(page.get_by_role("button", name=re.compile("^create", re.IGNORECASE)).first)
                            await self._click(
                                page.locator("tp-yt-paper-item:visible, [role=menuitem]:visible")
                                .filter(has_text=re.compile("upload videos?", re.IGNORECASE))
                                .first
                            )
                            await shown(20_000)
                    await page.locator(FILE_INPUT).first.set_input_files(str(video))
                    await page.locator(TITLE_BOX).first.wait_for(state="visible", timeout=120_000)

                await progress("sending the file")
                await self._step(page, "choose file", choose_file)
                await self._human_pause()
                await self._refuse_daily_limit(page)
                video_id = await self._wait_for_video_id(page, created)
                await progress(f"uploading {video_id or ''}".strip())

                await self._fill_details(page, request, thumbnail, warnings, uploading=True)
                if request.get("draft"):
                    await self._wait_for_upload(page, progress)
                    await self._step(page, "save draft", lambda: self._click(page.locator(f"{UPLOAD_DIALOG} {CLOSE}:visible").first))
                    with contextlib.suppress(PlaywrightTimeoutError):
                        await dialog.wait_for(state="hidden", timeout=20_000)
                else:
                    await self._through_to_visibility(page, warnings)
                    await self._set_visibility(page, request, warnings)
                    await self._wait_for_upload(page, progress)
                    await self._step(page, "publish", lambda: self._press(page, r"^(save|publish|schedule|done)$"))
                    # Saved by now: the confirmation is only in the way of the
                    # read-back, and failing here reported a posted video as lost.
                    with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError, TimeoutError):
                        await self._close_published(page)
                video_id = video_id or created.get("video_id") or await self._link_video_id(page)
                if not video_id:
                    raise StudioStepError("read video id", "Studio never named the uploaded video", await self._evidence(page, "video id"))
                await progress("checking what Studio recorded")
                listed = await self._settled(page, video_id, published=not request.get("draft"))
                if listed and listed.get("draft") and not request.get("draft"):
                    # Saved, never published: reporting it as posted is how a
                    # draft passed for VeggieTale's video. Said as the browser's
                    # failure, so the post is tried again (drafts are not
                    # duplicates - main.py's dedupe skips them).
                    raise BrowserUnavailableError(
                        f"Studio kept video {video_id} as a draft - Publish did not take ({', '.join(await self._evidence(page, 'still a draft'))})"
                    )
                warnings += mismatches(request, listed)
                return {"video_id": video_id, "video": listed, "warnings": warnings}
            finally:
                await self._close_page(page)

    async def _wait_for_video_id(self, page: Page, created: dict[str, Any]) -> str | None:
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if created.get("video_id"):
                return str(created["video_id"])
            link = await self._link_video_id(page)
            if link:
                return link
            await page.wait_for_timeout(1000)
        return None

    async def _link_video_id(self, page: Page) -> str | None:
        with contextlib.suppress(PlaywrightError):
            for link in await page.locator(VIDEO_LINK).all():
                found = studio.video_id_from(await link.get_attribute("href") or await link.inner_text())
                if found:
                    return found
        return None

    async def _wait_for_upload(self, page: Page, progress: Progress) -> None:
        """Until the bytes are all at YouTube - closing earlier abandons them."""
        deadline = time.monotonic() + self.upload_timeout
        last = ""
        while time.monotonic() < deadline:
            label = ""
            with contextlib.suppress(PlaywrightError):
                label = " ".join((await page.locator(PROGRESS).first.inner_text(timeout=3000)).split())
            if DAILY_LIMIT.search(label):
                raise UploadLimitError("upload", label, await self._evidence(page, "daily limit"))
            if re.search(r"upload(ed)? complete|processing|checks|finished|100\s*%", label, re.IGNORECASE) and not re.search(
                r"uploading\s+\d", label, re.IGNORECASE
            ):
                return
            if label and label != last:
                last = label
                await progress(label.lower())
            await page.wait_for_timeout(2000)
        raise StudioStepError("upload", f"the file was still uploading after {int(self.upload_timeout)} s ({last})")

    async def _fill_details(
        self, page: Page, request: dict[str, Any], thumbnail: Path | None, warnings: list[str], *, uploading: bool
    ) -> None:
        """The Details step, shared by the upload dialog and the edit page.

        Every control is found by the accessible name Studio gives it (read
        from the live page on 2026-10-07), which is what a screen reader
        announces and what changes least when the layout does.
        """
        if request.get("title") is not None:
            await self._step(page, "title", lambda: self._replace_text(page, TITLE_BOX, request["title"]))
        if request.get("description") is not None:
            await self._step(page, "description", lambda: self._replace_text(page, DESCRIPTION_BOX, request["description"]))
            # A trailing #hashtag leaves Studio's suggestion list open over the
            # page; leaving the box closes it without a key the dialog hears.
            with contextlib.suppress(PlaywrightError):
                await page.evaluate("() => document.activeElement && document.activeElement.blur()")
                await page.wait_for_timeout(300)
        if thumbnail is not None:
            await self._soft(page, "thumbnail", lambda: page.locator(THUMBNAIL_INPUT).first.set_input_files(str(thumbnail)), warnings)
        for name in request.get("playlists") or []:
            await self._soft(page, f"playlist {name}", lambda name=name: self._add_to_playlist(page, name), warnings)
        if request.get("made_for_kids") is not None:
            # Studio quotes the term on some accounts: "No, it's not 'Made for Kids'".
            label = r"^yes, it.s .?made for kids" if request["made_for_kids"] else r"^no, it.s not .?made for kids"
            await self._step(page, "audience", lambda: self._radio(page, label))
        if request.get("age_restricted") is not None:
            await self._soft(page, "age restriction", lambda: self._age_restriction(page, request["age_restricted"]), warnings)
        if not any(request.get(key) is not None for key in ADVANCED):
            return
        await self._soft(page, "show more", lambda: self._show_more(page), warnings)
        radios = {
            "paid_promotion": (r"^yes, my video includes paid promotion", r"^no, my video doesn.t include paid promotion"),
            "altered_content": (r"^yes, ai was used", r"^no, ai wasn.t used"),
        }
        for key, (yes, no) in radios.items():
            if request.get(key) is not None:
                label = yes if request[key] else no
                await self._soft(page, key.replace("_", " "), lambda label=label: self._radio(page, label), warnings)
        checkboxes = {
            "auto_chapters": "Allow automatic chapters",
            "auto_places": "Allow automatic places",
            "auto_concepts": "Allow automatic concepts",
            "embeddable": "Allow embedding",
            "notify_subscribers": "Publish to subscriptions feed and notify subscribers",
            "show_likes": "Show how many viewers like this video",
        }
        if request.get("tags") is not None:
            await self._soft(page, "tags", lambda: self._tags(page, request["tags"]), warnings)
        if request.get("language"):
            await self._soft(page, "language", lambda: self._choose(page, r"^video language", request["language"]), warnings)
        if request.get("caption_certification"):
            await self._soft(page, "caption certification", lambda: self._choose(page, r"^caption certification", request["caption_certification"]), warnings)
        if request.get("recording_date"):
            await self._soft(page, "recording date", lambda: self._recording_date(page, request["recording_date"]), warnings)
        if request.get("location"):
            await self._soft(page, "location", lambda: self._location(page, request["location"]), warnings)
        if request.get("license"):
            label = "Creative Commons" if request["license"] == "creative_commons" else "Standard YouTube License"
            await self._soft(page, "license", lambda: self._choose(page, r"^license", label), warnings)
        if request.get("shorts_remixing"):
            await self._soft(page, "remixing", lambda: self._remixing(page, request["shorts_remixing"]), warnings)
        if request.get("category"):
            await self._soft(page, "category", lambda: self._pick_from_dropdown(page, "#category, ytcp-form-select#category", request["category"]), warnings)
        dropdowns = {
            "comments": (r"^comments (on|off|paused)", {"on": "On", "paused": "Pause", "off": "Off"}),
            "comment_moderation": (r"^moderation", {"none": "None", "basic": "Basic", "strict": "Strict", "hold_all": "Hold all"}),
            "who_can_comment": (r"^who can comment", None),
            "comment_sort": (r"^sort by (top|newest)", {"top": "Top", "newest": "Newest"}),
        }
        for key, (trigger, labels) in dropdowns.items():
            value = request.get(key)
            if value:
                option = (labels or {}).get(value, value)
                await self._soft(page, key.replace("_", " "), lambda trigger=trigger, option=option: self._choose(page, trigger, option), warnings)
        for key, name in checkboxes.items():
            if request.get(key) is not None:
                box = page.get_by_role("checkbox", name=name, exact=True).first
                await self._soft(page, key.replace("_", " "), lambda box=box, want=request[key]: self._set_checked(box, want), warnings)

    @staticmethod
    async def _radio(page: Page, label: str) -> None:
        """Select a radio by its accessible name - Studio's radios all have one."""
        radio = page.get_by_role("radio", name=re.compile(label, re.IGNORECASE)).filter(visible=True).first
        if await radio.get_attribute("aria-checked") != "true":
            await YouTubeStudioClient._click(radio)
            await page.wait_for_timeout(300)
        if await radio.get_attribute("aria-checked") not in ("true", None) and not await radio.is_checked():
            raise ValueError(f"the {label} option did not take")

    async def _choose(self, page: Page, trigger: str, option: str) -> None:
        """Open one of Studio's dropdown buttons (named "<label> <current value>") and pick."""
        button = page.get_by_role("button", name=re.compile(trigger, re.IGNORECASE)).first
        await page_actions.scroll(button)
        current = (await button.get_attribute("aria-label") or await button.inner_text() or "").strip()
        if re.search(rf"\b{re.escape(option)}\s*$", current, re.IGNORECASE):
            return
        await self._click(button)
        choice = re.compile(rf"^\s*{re.escape(option)}\b", re.IGNORECASE)
        item = page.locator("tp-yt-paper-item:visible, [role=option]:visible, [role=menuitem]:visible, [role=menuitemradio]:visible").filter(
            has_text=choice
        )
        await item.first.wait_for(state="visible", timeout=8000)
        await self._click(item.first)

    async def _show_more(self, page: Page) -> None:
        more = page.get_by_role("button", name=re.compile("^show advanced settings", re.IGNORECASE))
        if await more.count():
            await self._click(more.first)
            await page.wait_for_timeout(800)

    async def _add_to_playlist(self, page: Page, name: str) -> None:
        await self._click(page.get_by_role("button", name=re.compile("^select playlists", re.IGNORECASE)).first)
        chooser = page.get_by_role("dialog", name=re.compile("choose playlists", re.IGNORECASE)).first
        await chooser.wait_for(state="visible")
        await page.wait_for_timeout(800)
        wanted = re.compile(rf"^\s*{re.escape(name)}\s*$", re.IGNORECASE)

        def entry() -> Any:
            # The checkbox has no name of its own; its label is the text beside
            # it in the same list item, and the text is what takes the click.
            return chooser.get_by_role("listitem").filter(has_text=wanted)

        if not await entry().count():
            await self._click(chooser.get_by_role("button", name=re.compile("create playlist|new playlist", re.IGNORECASE)).first)
            with contextlib.suppress(PlaywrightError):
                await page.get_by_role("menuitem", name=re.compile("new playlist", re.IGNORECASE)).first.click(timeout=2500)
            with contextlib.suppress(PlaywrightError):
                await page.locator("tp-yt-paper-item:visible").filter(has_text=re.compile("new playlist", re.IGNORECASE)).first.click(timeout=2500)
            creator = page.get_by_role("dialog").filter(has=page.get_by_role("button", name=re.compile("^create$", re.IGNORECASE))).last
            await creator.wait_for(state="visible")
            await self._click(creator.get_by_role("textbox").first)
            await page.keyboard.type(name, delay=25)
            await self._click(creator.get_by_role("button", name=re.compile("^create$", re.IGNORECASE)).first)
            await creator.wait_for(state="hidden", timeout=20_000)
            await page.wait_for_timeout(1500)
        item = entry().first
        box = item.get_by_role("checkbox").first
        if await box.get_attribute("aria-checked") != "true":
            await self._click(item.get_by_text(wanted).first)
            await page.wait_for_timeout(400)
        if await box.get_attribute("aria-checked") != "true":
            await box.click(force=True)
        await self._click(chooser.get_by_role("button", name="Done", exact=True))
        await chooser.wait_for(state="hidden", timeout=10_000)

    async def _dismiss_overlays(self, page: Page) -> None:
        """Close what an optional step left open, so the next step can reach the page.

        Only the pop-ups a step opens - the playlist chooser and its creator, a
        dropdown list - and never with Escape on the page at large: Escape on
        the upload dialog itself closes it and leaves a draft.
        """
        await self._close_tips(page)
        popups = page.get_by_role("dialog", name=re.compile("playlist", re.IGNORECASE))
        for index in reversed(range(await popups.count())):
            popup = popups.nth(index)
            with contextlib.suppress(PlaywrightError):
                if not await popup.is_visible():
                    continue
                button = popup.get_by_role("button", name=re.compile("^(cancel|done|close)$", re.IGNORECASE))
                await button.first.click(timeout=3000)
                await page.wait_for_timeout(500)
        dropdown = page.locator("tp-yt-iron-dropdown:visible, ytcp-text-menu:visible")
        with contextlib.suppress(PlaywrightError):
            if await dropdown.count():
                # Leaving a text box closes a suggestion list; Escape is kept
                # for a menu that is still open, never sent from a text box.
                await page.evaluate("() => document.activeElement && document.activeElement.blur()")
                await page.wait_for_timeout(300)
                if await dropdown.count() and not await page.evaluate(
                    "() => { const el = document.activeElement; return !!el && (el.isContentEditable || /^(input|textarea)$/i.test(el.tagName)); }"
                ):
                    await dropdown.first.press("Escape")

    async def _age_restriction(self, page: Page, restricted: bool) -> None:
        section = page.get_by_role("button", name=re.compile("^age restriction", re.IGNORECASE)).first
        yes = page.get_by_role("radio", name=re.compile(r"^yes, restrict", re.IGNORECASE))
        if not await yes.count():
            await self._click(section)
            await page.wait_for_timeout(600)
        await self._radio(page, r"^yes, restrict" if restricted else r"^no, don.t restrict")

    async def _tags(self, page: Page, tags: list[str]) -> None:
        chips = page.get_by_role("button", name=re.compile(r"\. press enter to edit$", re.IGNORECASE)).filter(visible=True)
        if await chips.count():
            await self._click(page.get_by_role("button", name="Delete all", exact=True).filter(visible=True).first)
            await page.wait_for_timeout(500)
        field = page.get_by_role("textbox", name="Tags", exact=True).filter(visible=True).first
        await self._scroll(field)
        await field.evaluate("(el) => el.focus()")
        if not await field.evaluate("(el) => document.activeElement === el || el.contains(document.activeElement)"):
            raise ValueError("the Tags field would not take focus")
        await page.keyboard.type(",".join(tags) + ",", delay=15)
        await page.wait_for_timeout(500)
        listed = [
            re.sub(r"\. press enter to edit$", "", name or "", flags=re.IGNORECASE)
            for name in [await chip.get_attribute("aria-label") or await chip.inner_text() for chip in await chips.all()]
        ]
        missing = [tag for tag in tags if not any(tag.lower() == item.strip().lower() for item in listed)]
        if missing:
            raise ValueError(f"Studio did not take the tags {missing}")

    async def _recording_date(self, page: Page, value: str) -> None:
        when = datetime.fromisoformat(value)
        await self._click(page.get_by_role("button", name=re.compile("^recording date", re.IGNORECASE)).first)
        box = page.locator("ytcp-date-picker input:visible, tp-yt-paper-dialog input:visible").first
        await box.fill(when.strftime("%b %-d, %Y"))
        await page.keyboard.press("Enter")

    async def _location(self, page: Page, value: str) -> None:
        box = page.get_by_role("textbox", name="Video location", exact=True).first
        await self._click(box)
        await page.keyboard.type(value, delay=30)
        await page.wait_for_timeout(2000)
        await self._click(
            page.locator("tp-yt-paper-item:visible, [role=option]:visible")
            .filter(has_text=re.compile(re.escape(value.split(",")[0]), re.IGNORECASE))
            .first
        )

    async def _remixing(self, page: Page, mode: str) -> None:
        label = {"video_and_audio": r"^allow video and audio remixing", "audio_only": r"^allow only audio remixing"}.get(mode)
        if label is None:
            raise ValueError(f"Studio offers no {mode!r} remixing option (only video_and_audio and audio_only)")
        await self._radio(page, label)

    async def _through_to_visibility(self, page: Page, warnings: list[str]) -> None:
        for step in ("video elements", "checks", "visibility"):
            await self._close_tips(page)
            await self._step(page, f"next to {step}", lambda: self._press(page, r"^next$"))
            await self._human_pause(0.6, 1.4)
        await page.get_by_role("radio", name="Private", exact=True).filter(visible=True).first.wait_for(timeout=30_000)

    async def _set_visibility(self, page: Page, request: dict[str, Any], warnings: list[str]) -> None:
        visibility = request.get("visibility") or "private"
        publish_at = request.get("publish_at")
        if visibility == "scheduled" or publish_at:
            if not publish_at:
                raise StudioStepError("schedule", "visibility 'scheduled' needs publish_at")
            await self._step(page, "schedule", lambda: self._schedule(page, publish_at, bool(request.get("premiere"))))
            return
        label = {"public": r"^public$", "unlisted": r"^unlisted$", "private": r"^private$"}[visibility]
        await self._step(page, "visibility", lambda: self._radio(page, label))
        if visibility == "public" and request.get("premiere"):
            await self._soft(page, "premiere", lambda: self._set_checked(page.locator("#enable-premiere-checkbox").first, True), warnings)

    async def _schedule(self, page: Page, publish_at: str, premiere: bool) -> None:
        when = datetime.fromisoformat(publish_at).astimezone()
        await self._click(page.get_by_role("button", name="Click to expand").filter(visible=True).first)
        await page.wait_for_timeout(800)
        await self._click(page.locator("#datepicker-trigger:visible, ytcp-text-dropdown-trigger#datepicker-trigger").first)
        date_box = page.locator("ytcp-date-picker tp-yt-paper-input input, ytcp-date-picker input").first
        await date_box.fill(when.strftime("%b %-d, %Y"))
        await page.keyboard.press("Enter")
        time_box = page.locator("#time-of-day-container input, ytcp-time-of-day-picker input").first
        await time_box.fill(when.strftime("%-I:%M %p"))
        await page.keyboard.press("Enter")
        if premiere:
            await self._set_checked(page.locator("#enable-premiere-checkbox").first, True)

    async def _close_published(self, page: Page) -> None:
        """Dismiss what Studio shows after Save: "Video saved/published/scheduled"
        with a Close button, or a pre-check warning to publish anyway."""
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            confirmation = (
                page.get_by_role("dialog")
                .filter(has_text=re.compile(r"video (saved|published|scheduled)|share|publish anyway", re.IGNORECASE))
                .filter(has_not=page.locator(TITLE_BOX))
                .filter(has_not=page.locator("ytcp-uploads-dialog #step-badge-0, ytcp-video-metadata-editor"))
            )
            with contextlib.suppress(PlaywrightError):
                if await confirmation.count() and await confirmation.first.is_visible():
                    button = confirmation.first.get_by_role(
                        "button", name=re.compile(r"^(close|publish anyway|got it)$", re.IGNORECASE)
                    ).first
                    await self._click(button)
                    return
            if not await page.locator(f"{UPLOAD_DIALOG} {TITLE_BOX}:visible").count():
                return
            await page.wait_for_timeout(1000)

    async def _settled(self, page: Page, video_id: str, *, wait: float = 90, published: bool = False) -> dict[str, Any] | None:
        """The video as Studio lists it, once it lists it at all.

        `published`: Publish was pressed, so a DRAFT reading is Studio's list
        lagging its own "Video published" dialog, and is read again until the
        deadline. Taking the first one reported GeleeMagic's Short as "Publish
        did not take" and the lab uploaded it a second time (nova, 2026-10-20).
        """
        deadline = time.monotonic() + wait
        latest = None
        while time.monotonic() < deadline:
            with contextlib.suppress(BrowserUnavailableError):
                found = await self._read_videos(page, [video_id])
                if found and found[0].get("video_id") == video_id:
                    latest = found[0]
                    if latest.get("status") not in (None, "uploading") and not (published and latest.get("draft")):
                        return latest
            await page.wait_for_timeout(3000)
        return latest

    async def edit(self, channel_id: str, video_id: str, request: dict[str, Any], thumbnail: Path | None) -> dict[str, Any]:
        """Change any detail of an existing video, visibility included."""
        async with self._slots:
            page = await self._page()
            warnings: list[str] = []
            try:
                await self._open_channel(page, channel_id)
                await page.goto(f"{studio.STUDIO}/video/{video_id}/edit", wait_until="domcontentloaded")
                await self._step(page, "open editor", lambda: page.locator(TITLE_BOX).first.wait_for(state="visible", timeout=60_000))
                await self._close_tips(page)
                edit_draft = page.get_by_role("button", name=re.compile(r"^edit draft$", re.IGNORECASE)).filter(visible=True)
                published_draft = False
                if (request.get("visibility") or request.get("publish_at")) and await edit_draft.count():
                    # A draft has no visibility menu, only "Edit draft", which
                    # reopens its upload dialog: finish it there, as an upload
                    # would have (VeggieTale's stuck draft, 2026-10-19).
                    await self._step(page, "edit draft", lambda: self._click(edit_draft.first))
                    # The dialog's host element reads as hidden to Playwright
                    # while its content shows; its Next button is the sign it is up.
                    await self._step(
                        page, "draft dialog", lambda: page.locator(f"{UPLOAD_DIALOG} {NEXT}").filter(visible=True).first.wait_for(state="visible", timeout=60_000)
                    )
                    await self._fill_details(page, request, thumbnail, warnings, uploading=True)
                    await self._through_to_visibility(page, warnings)
                    await self._set_visibility(page, request, warnings)
                    await self._step(page, "publish", lambda: self._press(page, r"^(save|publish|schedule|done)$"))
                    with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError, TimeoutError):
                        await self._close_published(page)
                    published_draft = True
                else:
                    await self._fill_details(page, request, thumbnail, warnings, uploading=False)
                if not published_draft and (request.get("visibility") or request.get("publish_at")):
                    await self._step(page, "visibility menu", lambda: self._click(page.locator("ytcp-video-metadata-visibility, #visibility-dropdown, ytcp-video-visibility-select").first))
                    await self._set_visibility(page, request, warnings)
                    await self._step(page, "visibility done", lambda: self._click(page.locator("ytcp-video-visibility-edit-popup #save-button, #save-button, ytcp-button#done-button").first))
                await self._close_tips(page)
                save = page.get_by_role("button", name="Save", exact=True).filter(visible=True).first
                await page.wait_for_timeout(1000)
                # Grey Save means Studio sees nothing to change: the fields
                # already hold what was asked, which the read-back confirms.
                if not published_draft and await save.get_attribute("aria-disabled") != "true" and await save.is_enabled():
                    await self._step(page, "save", lambda: self._press(page, r"^save$"))
                    with contextlib.suppress(PlaywrightTimeoutError):
                        await page.get_by_text(re.compile(r"changes saved", re.IGNORECASE)).first.wait_for(timeout=20_000)
                listed, problems = None, ["not read yet"]
                deadline = time.monotonic() + 45
                while problems and time.monotonic() < deadline:
                    await page.wait_for_timeout(3000)
                    found = await self._read_videos(page, [video_id])
                    listed = found[0] if found else None
                    problems = mismatches(request, listed)
                if problems:
                    raise StudioStepError("verify edit", "; ".join(problems), await self._evidence(page, "verify edit"))
                return {"video_id": video_id, "video": listed, "warnings": warnings}
            finally:
                await self._close_page(page)

    async def delete(self, channel_id: str, video_id: str) -> dict[str, Any]:
        """Delete a video, Short or draft forever, from the Content page, and prove it is gone."""
        async with self._slots:
            page = await self._page()
            try:
                await self._open_channel(page, channel_id)
                found = await self._read_videos(page, [video_id])
                if not found or not found[0].get("video_id"):
                    return {"video_id": video_id, "deleted": True, "already_gone": True}
                video = found[0]
                # Shorts live on their own tab of the Content page.
                tab = "/videos/short" if video.get("is_short") else "/videos/upload"
                await page.goto(f"{studio.STUDIO}/channel/{channel_id}{tab}", wait_until="domcontentloaded")
                # A draft's row has no link carrying its id - only its
                # thumbnail does - so match on either.
                row = page.locator("ytcp-video-row").filter(
                    has=page.locator(f'[href*="{video_id}"], img[src*="/vi/{video_id}/"]')
                ).first

                async def find_row() -> None:
                    try:
                        await row.wait_for(state="attached", timeout=20_000)
                    except PlaywrightTimeoutError:
                        search = page.get_by_role("textbox", name="Filter").first
                        await self._click(search)
                        await page.keyboard.type(video.get("title") or video_id, delay=20)
                        await page.keyboard.press("Enter")
                        await row.wait_for(state="attached", timeout=20_000)
                    await self._scroll(row)
                    await self._hover(page, row)

                await self._step(page, "find video", find_row)

                async def open_menu() -> None:
                    # The row's own "Select" box, then the selection toolbar's
                    # "More actions" -> "Delete forever": every control visible,
                    # no hover. The row's Options menu exists only under a real
                    # pointer, which Firefox does not reliably deliver here.
                    # A delete runs on in the background ("Deleting videos. While
                    # you wait, you can leave this screen.") and its banner takes
                    # the selection toolbar's place until it is done.
                    busy = page.get_by_text(re.compile(r"deleting videos", re.IGNORECASE)).filter(visible=True)
                    with contextlib.suppress(PlaywrightTimeoutError):
                        await busy.first.wait_for(state="hidden", timeout=180_000)
                    box = row.get_by_role("checkbox", name=re.compile(r"^select ", re.IGNORECASE)).first
                    more = page.get_by_role("button", name=re.compile(r"^more actions", re.IGNORECASE)).filter(visible=True)

                    async def selected() -> bool:
                        # The toolbar appearing is the proof; the box's own
                        # state lags, and re-toggling on it unticked the row.
                        return await more.count() > 0

                    if not await selected():
                        await self._choose_item(page, box, selected, key="Space")
                    item = page.locator("tp-yt-paper-item:visible, [role=menuitem]:visible, [role=option]:visible").filter(
                        has_text=re.compile("delete forever", re.IGNORECASE)
                    ).first

                    async def listed() -> bool:
                        return await item.count() > 0

                    await self._choose_item(page, more.first, listed)
                    confirmation = page.get_by_role("dialog").filter(has_text=re.compile("delete", re.IGNORECASE)).filter(visible=True)

                    async def opened() -> bool:
                        return await confirmation.count() > 0

                    await self._choose_item(page, item, opened)

                await self._step(page, "delete menu", open_menu)

                async def confirm() -> None:
                    dialog = page.get_by_role("dialog").filter(has_text=re.compile("delete", re.IGNORECASE)).filter(visible=True).last
                    await dialog.wait_for(state="visible", timeout=15_000)
                    for consent in await dialog.get_by_role("checkbox").all():
                        await self._set_checked(consent, True)
                    # "Delete draft video" for a draft, "Delete video" or
                    # "Delete forever" for a published one (seen 2026-10-08).
                    button = dialog.get_by_role("button", name=re.compile(r"^delete( draft)?( videos?| forever)?$", re.IGNORECASE)).first
                    deadline = time.monotonic() + 10
                    while await button.is_disabled() and time.monotonic() < deadline:
                        await page.wait_for_timeout(500)

                    async def closed() -> bool:
                        return not await dialog.is_visible()

                    await self._choose_item(page, button, closed)

                await self._step(page, "confirm delete", confirm)
                deadline = time.monotonic() + 60
                while time.monotonic() < deadline:
                    await page.wait_for_timeout(3000)
                    found = await self._read_videos(page, [video_id])
                    if not found or not found[0].get("video_id") or found[0].get("status") == "deleted":
                        return {"video_id": video_id, "deleted": True, "already_gone": False}
                raise StudioStepError("verify delete", "Studio still lists the video a minute later", await self._evidence(page, "verify delete"))
            finally:
                await self._close_page(page)

    # -- Test & compare, and comment actions ------------------------------
    #
    # Reply and Heart drive the channel-wide Comments Inbox and are proven
    # live (2026-10-09, AnimeTwizzer). Test & compare and Pin are not: Test &
    # compare has no eligible video on any account reachable here (YouTube's
    # own rule — no Shorts, no made-for-kids, no private video — and every
    # account used by this lab is Shorts-only today); Pin has no equivalent in
    # the Comments Inbox and needs the per-video comments screen, which
    # answered "No comments found" on every video tried, kids-content or not.

    async def create_test(self, channel_id: str, video_id: str, variants: list[dict[str, Any]]) -> dict[str, Any]:
        """Start a title/thumbnail "Test & compare" run on one video."""
        raise NotBuiltYetError(f"Test & compare for {video_id} on {channel_id} needs a live discovery pass first")

    async def test_status(self, channel_id: str, video_id: str, test_id: str) -> dict[str, Any]:
        """Progress and, once decided, the winning variant of a running test."""
        raise NotBuiltYetError(f"Reading test {test_id} on {video_id} needs a live discovery pass first")

    async def _locate_comment(self, page: Page, channel_id: str, comment_id: str) -> tuple[int, dict[str, Any]]:
        """`comment_id`'s row index in the channel's Comments Inbox, and the record
        `comment/get_comments` reported for it — the same order that JSON lists
        comments in is the order the DOM renders them in, which is what lets a
        role-based locator's `.nth(index)` reach the right row without a selector
        tied to the comment's own id (the DOM carries no such id — discovered
        live, 2026-10-09). `_verify_comment_row` checks that assumption before any
        write acts on it; positional trust alone is not enough for a real write."""
        captured = await self._capture(page, [f"{studio.STUDIO}/channel/{channel_id}/comments/inbox"], settle_ms=8000)
        comments = comments_from(captured)
        for index, comment in enumerate(comments):
            if comment.get("id") == comment_id:
                return index, comment
        raise StudioStepError(
            "locate comment",
            f"Comment {comment_id} is not in the inbox's current filter — it may be a reply rather than a top-level "
            "comment, or outside what the default filter (Unresponded; Videos, Shorts, posts) shows.",
            await self._evidence(page, "locate comment"),
        )

    async def _comment_is_listed(self, page: Page, channel_id: str, comment_id: str) -> bool:
        """Whether `comment_id` is still in a fresh read of the inbox's default
        ("Unresponded") filter — used after a write to confirm what actually
        happened, by the comment's own identity rather than its last-known
        position."""
        captured = await self._capture(page, [f"{studio.STUDIO}/channel/{channel_id}/comments/inbox"], settle_ms=8000)
        return any(comment.get("id") == comment_id for comment in comments_from(captured))

    async def reply_comment(self, channel_id: str, video_id: str, comment_id: str, text: str) -> dict[str, Any]:
        """Post a reply to one comment, found in the channel's Comments Inbox.

        `video_id` is not used to locate the row — the inbox is channel-wide and
        reports no video per comment — it is kept so the route matches the others.

        The index that locates the row is an inference (same list, same order
        as `comment/get_comments` reports it) rather than a selector tied to
        the comment's own id — the DOM carries no such id. A reply posts
        visible text under the channel's name, so a wrong-target write here
        is worse than failing loudly: after posting, this confirms `comment_id`
        specifically — not whichever row the click happened to land on — has
        left the inbox's default "Unresponded" filter, which is what a
        creator's own reply does to a comment (observed live, 2026-10-09; a
        reply count was tried first and dropped — Studio did not report one
        on any comment here, replied-to or not). If the comment is still
        listed as unresponded, the reply did not land where it was meant to,
        and that is reported as a failure rather than quietly returned as
        success.
        """
        async with self._slots:
            page = await self._page()
            try:
                await self._open_channel(page, channel_id)
                index, _ = await self._locate_comment(page, channel_id, comment_id)
                await page_actions.click(page.get_by_role("button", name="Reply", exact=True).nth(index))
                box = page.get_by_role("textbox", name="Add a reply...")
                await box.wait_for(state="visible", timeout=10_000)
                await box.fill(text)
                # The compose box's own "Cancel" is unique while open; its submit
                # button (also labelled "Reply") is the very next button after it —
                # discovered live, there is nothing else to key the submit on.
                cancel = page.get_by_role("button", name="Cancel", exact=True)
                submit = cancel.locator("xpath=following::button[1]")
                await page_actions.click(submit)
                await page.wait_for_timeout(1500)
                if await cancel.count() > 0:
                    raise StudioStepError("post reply", "The reply box is still open — Studio may have refused it.", await self._evidence(page, "post reply"))
                if await self._comment_is_listed(page, channel_id, comment_id):
                    raise StudioStepError(
                        "verify reply",
                        f"Comment {comment_id} is still in the inbox's \"Unresponded\" filter after posting — a creator reply removes it from there, so this did not land where it was meant to. Not reporting this as success.",
                        await self._evidence(page, "verify reply"),
                    )
                return {"comment_id": comment_id, "replied": True}
            finally:
                await self._close_page(page)

    async def pin_comment(self, channel_id: str, video_id: str, comment_id: str) -> dict[str, Any]:
        """Pin one comment to the top of a video's comments.

        The channel-wide Comments Inbox's Action menu has no Pin option at all
        (confirmed live, 2026-10-09: Find similar comments, Remove, Report,
        moderator roles, Hide from channel — nothing else) — Pin only exists on
        the per-video comments screen, and every video tried there answered
        "No comments found" even for ones the inbox lists real comments on. Needs
        a video whose own /video/{id}/comments screen actually populates before
        this can be finished; raising rather than guessing at a screen never seen
        with data on it.
        """
        raise NotBuiltYetError(
            f"Pinning comment {comment_id} needs the per-video comments screen for {video_id}, which answered "
            '"No comments found" on every video tried live — see client.py\'s pin_comment docstring.'
        )

    async def heart_comment(self, channel_id: str, video_id: str, comment_id: str) -> dict[str, Any]:
        """Heart one comment as the creator, found in the channel's Comments Inbox.

        Lighter verification than `reply_comment`'s: hearting adds no visible
        text and is reversible with another click, and nothing in the real
        captured data gave a hearted/not-hearted state to check `comment_id`
        against afterward (unlike leaving "Unresponded", which only a reply
        does). This confirms the comment is still listed at all — a sanity
        check, not a guarantee the click landed on this exact row.
        """
        async with self._slots:
            page = await self._page()
            try:
                await self._open_channel(page, channel_id)
                index, _ = await self._locate_comment(page, channel_id, comment_id)
                heart = page.get_by_role("button", name="Heart", exact=True).nth(index)
                await page_actions.click(heart)
                await page.wait_for_timeout(1000)
                if not await self._comment_is_listed(page, channel_id, comment_id):
                    raise StudioStepError(
                        "verify heart",
                        f"Comment {comment_id} is no longer visible in the inbox after hearting it — something unexpected happened.",
                        await self._evidence(page, "verify heart"),
                    )
                return {"comment_id": comment_id, "hearted": True}
            finally:
                await self._close_page(page)


def comments_from(captured: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every comment a captured Studio screen carried: who, what, when, likes."""
    comments: dict[str, dict[str, Any]] = {}

    def text(node: Any) -> str | None:
        return studio.text_of(node)

    def visit(node: Any) -> None:
        if isinstance(node, dict):
            content = node.get("content") or node.get("contentText")
            comment_id = node.get("commentId")
            if comment_id and content is not None:
                comments.setdefault(
                    str(comment_id),
                    {
                        "id": str(comment_id),
                        "video_id": node.get("videoId"),
                        "text": text(content),
                        "author": text(node.get("authorText") or node.get("displayName") or (node.get("author") or {}).get("displayName")),
                        "likes": node.get("likeCount") or (node.get("voteCount") and text(node.get("voteCount"))),
                        "published": text(node.get("publishedTimeText")) or node.get("createdTimeSeconds"),
                        "replies": node.get("replyCount"),
                    },
                )
            for value in node.values():
                visit(value)
        elif isinstance(node, list):
            for value in node:
                visit(value)

    for entry in captured:
        visit(entry.get("body"))
    return list(comments.values())


def mismatches(request: dict[str, Any], video: dict[str, Any] | None) -> list[str]:
    """What Studio reads back differently from what was asked."""
    if video is None:
        return ["Studio did not list the video yet; its settings could not be read back"]
    problems = []
    if request.get("title") is not None and (video.get("title") or "").strip() != request["title"].strip():
        problems.append(f"title reads back as {video.get('title')!r}")
    if request.get("description") is not None and (video.get("description") or "").strip() != request["description"].strip():
        problems.append("description reads back differently")
    if request.get("made_for_kids") is not None and video.get("made_for_kids") not in (None, request["made_for_kids"]):
        problems.append(f"made for kids reads back as {video.get('made_for_kids')}")
    wanted = request.get("visibility")
    if not request.get("draft") and wanted in ("public", "unlisted", "private") and video.get("privacy") not in (None, wanted):
        problems.append(f"visibility reads back as {video.get('privacy')}")
    return problems


ENUM_SCAN_JS = r"""
async (anchors) => {
  const listed = [
    ...performance.getEntriesByType('resource').map((e) => e.name),
    ...[...document.querySelectorAll('script[src]')].map((s) => s.src),
    ...[...document.querySelectorAll('link[rel=preload], link[rel=modulepreload]')].map((l) => l.href),
  ];
  const urls = [...new Set(listed.filter((u) => /\.js(\?|$)|\/js\//.test(u)))];
  const found = new Set();
  for (const url of urls) {
    let text = '';
    try { text = await (await fetch(url)).text(); } catch (e) { continue; }
    for (const anchor of anchors) {
      let at = text.indexOf(anchor);
      while (at !== -1) {
        const window = text.slice(Math.max(0, at - 20000), at + 20000);
        for (const m of window.matchAll(/["']([A-Z][A-Z0-9_]{3,60})["']/g)) found.add(m[1]);
        at = text.indexOf(anchor, at + anchor.length);
      }
    }
  }
  return { scripts: urls.length, urls: urls.slice(0, 40), names: [...found].sort() };
}
"""
