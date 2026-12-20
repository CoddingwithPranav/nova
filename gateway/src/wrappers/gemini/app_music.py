"""Music through the Gemini app itself: Tools -> Create music, in a browser.

The web client (`gemini_webapi`) posts to the legacy `StreamGenerate` endpoint
and asks for music in words, hoping the model calls its tool. The Gemini app
stopped using that endpoint - it speaks to `geminiweb-pa.../processSession`
with a per-request attestation token and picks the tool explicitly - and the
legacy path's music answers degraded into errors and false limits. Measured
on nova, 2026-10-19, one account, one minute apart: the legacy request said
"I have reached my current music generation limit", and the app made the
track in 95 s. Locally the app made four tracks in four tries.

So a track is made the way a person makes one: open the app, choose Create
music, type the description, wait for the player, and download the audio the
page plays - through the browser context, which carries the account's session.
"""

from __future__ import annotations

import asyncio
import contextlib
import re
import time
from pathlib import Path
from typing import Any

from core.nova_browser import Error as PlaywrightError
from core.nova_browser import Page
from core.nova_browser import TimeoutError as PlaywrightTimeoutError

from core import page_actions
from core.accounts import GOOGLE_DOMAINS, GOOGLE_SSO_COOKIES, Account, has_session
from core.accounts import cookies_for as read_cookies
from core.browser_client import ManagedBrowser
from core.errors import PoolBusyError
from core.errors import SignedOutError as CoreSignedOutError
from core.lease import acquire
from core.nova_browser.launcher import open_context

APP = "https://gemini.google.com/app"
SIGNED_OUT_HOSTS = ("accounts.google.com",)
#: What the app says when the account has used its music for now - a refusal
#: of the account, not of the prompt: the next account may still make it.
LIMIT = re.compile(r"(music generation )?limit|usage limit|limit resets", re.IGNORECASE)
#: How long one account's app gets to draw a track. A track takes ~95 s; a
#: page still without one at the full 1800 s watchdog held its account while
#: the lab had given up at ~950 s and retried into "busy", and the one-at-a-time
#: music lane starved for hours (nova, 2026-10-20). Past this the next account
#: is asked, inside the lab's own wait.
APP_TRACK_WAIT_SECONDS = 600.0
#: A track takes ~95 s; past this with no player, the conversation is reloaded
#: every `RELOAD_EVERY_SECONDS` to read what the server already has.
RELOAD_AFTER_SECONDS = 90.0
RELOAD_EVERY_SECONDS = 45.0
#: Re-reads in a row that find no conversation before the account is given up on.
MISSING_LIMIT = 3
CONVERSATION = re.compile(r"/app/[0-9a-f]{8,}")
#: The prompt editor (Quill) and its Send button.
EDITOR = 'div.ql-editor[role="textbox"], rich-textarea [role="textbox"]'
SEND_BUTTON = 'button[aria-label="Send message"], button.send-button'
#: How long a sent description has to start a conversation before Send is clicked.
SUBMIT_CONFIRM_SECONDS = 10.0
#: Every conversation link in the sidebar.
CHATS_JS = """() => [...document.querySelectorAll('a[href^="/app/"]')].map(a => a.getAttribute('href').split('?')[0])"""
AUDIO_EXTENSIONS = {"audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/mp4": ".m4a", "audio/wav": ".wav", "video/mp4": ".mp4"}


class AppUnavailableError(RuntimeError):
    """The Gemini app browser could not serve this request right now."""


class AppSignedOutError(CoreSignedOutError, AppUnavailableError):
    """The profile's Google session is gone; a person has to sign in."""


class AppBusyError(PoolBusyError):
    """This account's app browser is making another track: ask the next account.

    Waiting here was the bug: the lab sent every track to the account that
    last made one, they queued on its single slot, the lab gave up on each
    after sixteen minutes and asked again - fourteen requests deep on one
    account while the rest sat idle (nova, 2026-10-19). A 503 "busy" sends the
    lab's account walk on at once.
    """

    def __init__(self, account_id: str) -> None:
        super().__init__(f"The Gemini app on {account_id} is making another track.", retry_after=30.0)


class AppStepError(RuntimeError):
    """A step of the app's page would not go (evidence saved): this account, this time."""


class AppMusicRefused(RuntimeError):
    """The app answered in words instead of a track (a limit, or a refusal)."""

    def __init__(self, text: str) -> None:
        super().__init__(text)
        self.text = text
        self.limit = bool(LIMIT.search(text))


class GeminiAppClient(ManagedBrowser):
    """One account's Gemini app, in a headless Firefox, for the tools the web client cannot reach."""

    nova_wrapper = "gemini-music"

    display_name = "Gemini app"
    provider = "gemini-app"
    unavailable_error = AppUnavailableError
    signed_out_error = AppSignedOutError

    def __init__(self, *, account: Account, output_dir: Path, headless: bool = True, timeout: float = 60) -> None:
        self.account = account
        # Beside the account's small Gemini cache, never the Firefox source
        # profile the person signs in to: a launch there would lock it.
        self.profile_dir = account.profile_dir / "app-browser"
        self.output_dir = output_dir.resolve()
        self.headless = headless
        self.timeout_ms = int(timeout * 1000)
        self._setup_lifecycle(max_concurrent=1, deep_probe_interval=3600)

    @property
    def id(self) -> str:
        return self.account.id

    async def _launch(self) -> None:
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        self._lease = await asyncio.to_thread(
            acquire, self.profile_dir, account_id=self.id, provider="Gemini app", setting="GEMINI_COOKIE_PATH"
        )
        context = await open_context(
            self, "gemini-music", self.profile_dir,
            headless=self.headless,
            viewport={"width": 1400, "height": 1000},
        )
        self._adopt_context(context)
        context.set_default_timeout(self.timeout_ms)
        cookies = await asyncio.to_thread(read_cookies, self.account.cookie_file, GOOGLE_DOMAINS)
        if not has_session(cookies, GOOGLE_SSO_COOKIES):
            raise AppSignedOutError(f"Profile {self.id} holds no Google session; sign in to Google in it again.")
        await context.add_cookies(cookies)  # type: ignore[arg-type]

    async def _goto_home(self, page: Page) -> None:
        await page.goto(APP, wait_until="domcontentloaded")
        if any(host in page.url for host in SIGNED_OUT_HOSTS):
            raise AppSignedOutError(f"Gemini sent profile {self.id} to Google sign-in.")

    def _session_fingerprint(self) -> str | None:
        cookies = read_cookies(self.account.cookie_file, GOOGLE_DOMAINS)
        return "|".join(sorted(f"{c['name']}={c['value']}" for c in cookies if c["name"] in GOOGLE_SSO_COOKIES)) or None

    @staticmethod
    def _startup_guidance(exc: Exception) -> str:
        return f"Could not start the Gemini app browser: {exc}"

    async def make_music(self, prompt: str, *, timeout: float = 900) -> dict[str, Any]:
        """Create music from `prompt`; returns {"path", "text", "mime"} or raises `AppMusicRefused`."""
        if self._slots.locked():
            raise AppBusyError(self.id)
        async with self._slots:
            page = await self._new_page()
            try:
                return await self._make(page, prompt, timeout)
            except (AppMusicRefused, AppUnavailableError):
                raise
            except (PlaywrightError, PlaywrightTimeoutError) as exc:
                # A step the page would not take - an overlay over Tools, a
                # control that moved. Kept as evidence and said as this
                # account's failure, so the lab asks the next one.
                evidence = await self._evidence(page, "music", str(exc))
                raise AppStepError(f"{(str(exc).splitlines() or [type(exc).__name__])[0][:200]} ({', '.join(evidence)})") from exc
            finally:
                with contextlib.suppress(PlaywrightError):
                    await page.close()

    async def _make(self, page: Page, prompt: str, timeout: float) -> dict[str, Any]:
        await self._goto_home(page)
        tools = page.get_by_role("button", name="Tools").first
        try:
            await tools.wait_for(state="visible", timeout=60_000)
        except PlaywrightTimeoutError as exc:
            raise AppUnavailableError("The Gemini app never drew its Tools menu.") from exc
        # A signed-out page has a Tools menu too - every tool greyed
        # under "Sign in to try tools" - so "Sign in" is the test.
        if await self._signed_out(page):
            raise AppSignedOutError(f"Gemini shows profile {self.id} as signed out.")
        music = page.get_by_role("menuitemcheckbox", name=re.compile(r"create music", re.IGNORECASE)).or_(
            page.get_by_text("Create music", exact=False)
        ).first
        offered: list[str] = []
        for _ in range(2):
            await self._click(page, tools)
            try:
                await music.wait_for(state="visible", timeout=15_000)
                break
            except PlaywrightTimeoutError:
                offered = await page.get_by_role("menuitemcheckbox").all_inner_texts()
                if offered:
                    # Signed in, menu open, no Create music: this account is
                    # not offered music right now - the next one may be.
                    raise AppMusicRefused(
                        f"The Gemini app does not offer Create music on this account (tools: {', '.join(offered)})."
                    ) from None
                # An empty menu is a page not ready yet (a cold start on one
                # core, 2026-10-31), not a refusal: close it and open it again.
                await page.keyboard.press("Escape")
                await page.wait_for_timeout(2000)
        else:
            raise AppStepError("The Gemini app's Tools menu opened empty twice.")
        await self._click(page, music)
        box = page.locator(EDITOR).first
        await self._type(page, box, prompt)
        self._known_chats = await self._chats(page)
        await self._submit(page, box)
        return await self._collect(page, timeout)

    @staticmethod
    async def _chats(page: Page) -> list[str]:
        """The conversations the sidebar lists, newest first."""
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            found = await page.evaluate(CHATS_JS)
            return [str(href) for href in found or []]
        return []

    async def _reread(self, page: Page) -> bool:
        """Read the conversation afresh: the live page had stopped hearing it.

        False when Gemini has no conversation to show: a request whose music
        failed on Google's side is kept empty, and loading it lands on the
        home page (2026-10-31).
        """
        with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
            if CONVERSATION.search(page.url):
                await page.reload(wait_until="load", timeout=60_000)
            else:
                # Still on the home page: the app never moved to the new chat.
                # The sidebar, freshly loaded, lists it.
                await page.goto(APP, wait_until="load", timeout=60_000)
                # The sidebar draws its links a few seconds after the load.
                await page.wait_for_function(f"() => ({CHATS_JS})().length > 0", timeout=20_000)
                known = set(getattr(self, "_known_chats", []))
                new = [href for href in await self._chats(page) if href not in known]
                if not new:
                    return False
                await page.goto(f"https://gemini.google.com{new[0]}", wait_until="load", timeout=60_000)
            await page.wait_for_timeout(5000)
        return bool(CONVERSATION.search(page.url))

    async def _type(self, page: Page, box: Any, prompt: str) -> None:
        """Type the description and see that the editor holds it."""
        probe = prompt.strip().split("\n")[0][:40]
        for _ in range(3):
            await self._click(page, box)
            # Enter sends; a line break inside the description is Shift+Enter.
            for index, line in enumerate(prompt.split("\n")):
                if index:
                    await page.keyboard.press("Shift+Enter")
                if line:
                    await page.keyboard.insert_text(line)
            # Quill takes the text on its own tick: an Enter sent in the same
            # instant reached an empty editor and sent nothing (2026-10-31).
            await page.wait_for_timeout(500)
            if probe in (await box.inner_text()):
                return
            await box.evaluate("(el) => { el.innerHTML = ''; }")
        raise AppStepError("The Gemini app's editor would not take the description.")

    async def _submit(self, page: Page, box: Any) -> None:
        """Send, then see the conversation begin - Enter, then the Send button."""
        await page.keyboard.press("Enter")
        for attempt in range(2):
            deadline = time.monotonic() + SUBMIT_CONFIRM_SECONDS
            while time.monotonic() < deadline:
                await page.wait_for_timeout(1000)
                if CONVERSATION.search(page.url) or not (await box.inner_text()).strip():
                    return
            if attempt == 0:
                send = page.locator(SEND_BUTTON).first
                with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                    await send.click(timeout=5_000)
        raise AppStepError("The Gemini app did not send the description.")

    async def _click(self, page: Page, locator: Any) -> None:
        """Click; if something lies over it (a promo, a tip), Escape once and click again."""
        try:
            await locator.click(timeout=20_000)
        except PlaywrightTimeoutError:
            await page.keyboard.press("Escape")
            await page.wait_for_timeout(800)
            await locator.click(timeout=20_000)

    async def _evidence(self, page: Page, step: str, detail: str | None = None) -> list[str]:
        with contextlib.suppress(Exception):
            return await page_actions.evidence(page, self.output_dir / "debug", f"gemini-app-{self.id}", step, detail)
        return []

    @staticmethod
    async def _signed_out(page: Page) -> bool:
        sign_in = page.get_by_role("button", name="Sign in", exact=True).or_(page.get_by_role("link", name="Sign in", exact=True))
        return bool(await sign_in.count())

    async def _collect(self, page: Page, timeout: float) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        player = page.locator("audio, video")
        reply = page.locator("message-content")
        settled_text, settled_since = "", time.monotonic()
        started, reloaded, missing = time.monotonic(), time.monotonic(), 0
        while time.monotonic() < deadline:
            await page.wait_for_timeout(3000)
            # The live page does not always hear that the track is done: under
            # Nova Browser it showed "Generating your track" past 600 s while
            # the same conversation, reloaded, had the player (2026-10-31). A
            # reload of the conversation reads what the server has.
            now = time.monotonic()
            if (
                now - started > RELOAD_AFTER_SECONDS
                and now - reloaded > RELOAD_EVERY_SECONDS
                and not await player.count()
                and not (await reply.count() and settled_text)
            ):
                reloaded = now
                missing = 0 if await self._reread(page) else missing + 1
                if missing >= MISSING_LIMIT:
                    evidence = await self._evidence(page, "no conversation", "Gemini kept no conversation")
                    raise AppUnavailableError(
                        f"Gemini kept no conversation for the track after {int(now - started)} s - "
                        f"its music failed on this account ({', '.join(evidence) or 'no screenshot'})."
                    )
            if await player.count():
                src = None
                for _ in range(20):  # the player is drawn before its source is set
                    src = await player.first.get_attribute("src")
                    if src:
                        break
                    await page.wait_for_timeout(1000)
                text = (await reply.last.inner_text()) if await reply.count() else ""
                track = await self._download_track(page, text)
                if track is not None:
                    return track
                if not src:
                    raise AppUnavailableError("The Gemini app drew a player with no source.")
                # The player plays the visualiser video; its audio is the track.
                return await self._download(src, text)
            text = (await reply.last.inner_text()).strip() if await reply.count() else ""
            if text != settled_text:
                settled_text, settled_since = text, time.monotonic()
            # Words that have stopped changing for a while, and no player: the answer.
            elif text and time.monotonic() - settled_since > 45:
                raise AppMusicRefused(text)
        evidence = await self._evidence(page, "no track", f"no player after {int(timeout)} s")
        raise AppUnavailableError(f"No track from the Gemini app in {int(timeout)} s ({', '.join(evidence) or 'no screenshot'}).")

    async def _download_track(self, page: Page, text: str) -> dict[str, Any] | None:
        """The card's own "Download track", preferring audio when it offers a choice."""
        button = page.get_by_role("button", name=re.compile(r"^download track$", re.IGNORECASE)).last
        if not await button.count():
            return None
        try:
            async with page.expect_download(timeout=60_000) as caught:
                await button.click()
                await page.wait_for_timeout(1500)
                audio = page.get_by_role("menuitem", name=re.compile(r"audio|mp3", re.IGNORECASE))
                if await audio.count():
                    await audio.first.click()
            download = await caught.value
        except (PlaywrightTimeoutError, PlaywrightError):
            with contextlib.suppress(PlaywrightError):
                await page.keyboard.press("Escape")
            return None
        name = download.suggested_filename or "track.mp3"
        extension = Path(name).suffix.lower() or ".mp3"
        target = self.output_dir / f"{time.strftime('%Y%m%d%H%M%S')}_{self.id[-12:]}_app_music{extension}"
        await download.save_as(str(target))
        mime = {".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".mp4": "video/mp4"}.get(extension, "audio/mpeg")
        return {"path": target, "text": text.strip(), "mime": mime, "bytes": target.stat().st_size}

    async def _download(self, src: str, text: str) -> dict[str, Any]:
        response = await self.context.request.get(src, timeout=300_000)
        if not response.ok:
            raise AppUnavailableError(f"The track's download answered {response.status}.")
        body = await response.body()
        mime = (response.headers.get("content-type") or "audio/mpeg").split(";")[0].strip()
        extension = AUDIO_EXTENSIONS.get(mime, ".mp3")
        target = self.output_dir / f"{time.strftime('%Y%m%d%H%M%S')}_{self.id[-12:]}_app_music{extension}"
        target.write_bytes(body)
        return {"path": target, "text": text.strip(), "mime": mime, "bytes": len(body)}
