"""Drive chat.qwen.ai in a persistent Playwright profile.

Qwen's JSON API refuses writes to an automated client - `POST /api/v2/chats/new`
answers with an Alibaba WAF HTML challenge rather than JSON, and calling the same
endpoint from inside a real page hung indefinitely - so the wrapper uses the
consumer web app itself. Modelled on `wrappers.chatgpt.client`.
"""

import asyncio
import base64
import binascii
import json
import uuid
from contextlib import suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from core.nova_browser import (
    Error as PlaywrightError,
)
from core.nova_browser import (
    Page,
)
from core.nova_browser import (
    TimeoutError as PlaywrightTimeoutError,
)

from core.browser_client import ManagedBrowser
from core.errors import SignedOutError as CoreSignedOutError
from core.firefox.profiles import logger
from core.nova_browser.launcher import open_context

from .session import QwenSession, load_qwen_session

QWEN_URL = "https://chat.qwen.ai/"

# Selectors read off the live DOM rather than guessed.
COMPOSER = "textarea.message-input-textarea"
NEW_CHAT = '[aria-label="New Chat"]'
#: How long a warm page gets to switch to a new chat before it is reloaded.
WARM_SWITCH_MS = 10_000
SEND_BUTTON = '[aria-label="Send"]'
MODE_TRIGGER = '[aria-label="Select Mode"]'
# Qwen keeps its upload input hidden and opens it from the attach menu;
# set_input_files drives it directly without touching the menu.
FILE_INPUT = 'input[type="file"]'
MODE_ITEM = ".mode-select-dropdown-item-name"
ASSISTANT_MESSAGE = ".qwen-chat-message-assistant"
# Rendered in a turn's footer only after the reply completes.
TURN_COMPLETE = '[aria-label="Good Response"], [aria-label="Copy"]'
USER_MESSAGE = ".qwen-chat-message-user"
LOGIN_MARKERS = ('button:has-text("Log in")', 'button:has-text("Sign in")')

# Labels in the composer's mode dropdown.
MODE_LABELS = {"video": "Create Video", "image": "Create Image"}
SEARCH_PROMPT = (
    "Search the web and answer using current sources, citing the pages you used. "
    "Question: {prompt}"
)
# Used when the composer's mode dropdown cannot be driven.
TOOL_PROMPTS = {
    "video": (
        "Generate a video using your video generation tool. Return the generated "
        "video itself, not a description or storyboard. Video description: {prompt}"
    ),
    "image": (
        "Generate an image using your image generation tool. Return the generated "
        "image itself, not a description. Image description: {prompt}"
    ),
}


class BrowserUnavailableError(RuntimeError):
    pass


class SignedOutError(CoreSignedOutError, BrowserUnavailableError):
    """Qwen loaded signed out: only signing in again in Firefox fixes it.

    `CoreSignedOutError` first, so the 401 handler wins the MRO lookup.
    """


class QwenClient(ManagedBrowser):

    nova_wrapper = "qwen"
    display_name = "Qwen"
    provider = "qwen-web"
    unavailable_error = BrowserUnavailableError
    signed_out_error = SignedOutError
    # One Firefox session, so one account - but the pool still wants a name.
    id = "default"
    account = None

    def __init__(
        self,
        *,
        profile_dir: Path,
        output_dir: Path,
        headless: bool = True,
        locale: str = "en-US",
        timeout: float = 300,
        video_timeout: float = 900,
        max_concurrent: int = 1,
        deep_probe_interval: float = 600,
    ) -> None:
        self.profile_dir = profile_dir
        self.output_dir = output_dir.resolve()
        self.headless = headless
        self.locale = locale
        self.timeout_ms = int(timeout * 1000)
        self.video_timeout_ms = int(video_timeout * 1000)
        self.authentication = "persistent-browser-profile"
        self._setup_lifecycle(
            max_concurrent=max_concurrent, deep_probe_interval=deep_probe_interval
        )

    # -- lifecycle ---------------------------------------------------------

    async def _launch(self) -> None:
        """Start the browser and prove the session. Runs under the start lock."""
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        self.output_dir.mkdir(parents=True, exist_ok=True)
        session = await asyncio.to_thread(load_qwen_session)
        if session is None:
            raise SignedOutError(
                "No signed-in Qwen session was found in Firefox. Sign in at "
                "https://chat.qwen.ai in Firefox, or set FIREFOX_PROFILE_DIR "
                "to the profile that holds the session."
            )
        context = await open_context(
            self, "qwen", self.profile_dir,
            headless=self.headless,
            locale=self.locale,
            viewport={"width": 1500, "height": 1000},
        )
        self._adopt_context(context)
        context.set_default_timeout(self.timeout_ms)
        await self._install_session(session)
        await self._probe()
        self.authentication = session.source

    def _session_fingerprint(self) -> str | None:
        """The bearer token Firefox holds now, to spot a fresh sign-in."""
        session = load_qwen_session()
        return session.token if session is not None else None

    def state(self) -> dict[str, Any]:
        """Status without starting a browser, for the pool."""
        started = self.alive() and self.start_error is None
        return {
            "account": self.id,
            "email": None,
            "label": "firefox",
            "started": started,
            "ready": started or self.start_error is None,
            "signed_out": self.signed_out,
            "authentication": self.authentication,
            "profile": None,
            "detail": self.start_error,
        }

    @staticmethod
    def _startup_guidance(exc: Exception) -> str:
        message = str(exc)
        lowered = message.lower()
        if "already running" in lowered or ("profile" in lowered and "lock" in lowered):
            return (
                "The Qwen browser profile is locked by another process. Another copy "
                "of this gateway is probably already running against the same "
                "QWEN_PROFILE_DIR - stop it, or point this one at a different "
                "profile directory."
            )
        return f"Could not start the Qwen browser: {message}"

    async def _install_session(self, session: QwenSession) -> None:
        if self.context is None:
            raise BrowserUnavailableError("Qwen browser is not running")
        await self.context.add_cookies(session.cookies)
        # Qwen's app reads its bearer token from localStorage, so cookies alone
        # leave it signed out. Seed the token before the first navigation.
        token = json.dumps(session.token)
        await self.context.add_init_script(
            f"try{{localStorage.setItem('token', {token});}}catch(e){{}}"
        )

    async def _probe(self) -> None:
        # The raw context: this runs inside the start lock (see ChatGPT's).
        page = await self.context.new_page()
        try:
            await self._goto_home(page)
        finally:
            await self._close_page(page)

    async def _goto_home(self, page: Page) -> None:
        try:
            # Qwen's bundle is heavy; `commit` avoids waiting on trackers that
            # never settle, and the composer is the real readiness signal.
            await page.goto(QWEN_URL, wait_until="commit", timeout=self.timeout_ms)
            await page.wait_for_selector(COMPOSER, timeout=self.timeout_ms)
        except PlaywrightTimeoutError as exc:
            if "login" in urlparse(page.url).path:
                raise SignedOutError(
                    "Qwen redirected to sign-in. The stored session has expired: sign "
                    "in again at https://chat.qwen.ai in Firefox; the wrapper picks "
                    "it up on its own."
                ) from exc
            raise BrowserUnavailableError(
                f"The Qwen composer ({COMPOSER}) never appeared. Set QWEN_HEADLESS=false "
                "once to see what the page is showing."
            ) from exc
        if await self._shows_signed_out(page, LOGIN_MARKERS):
            raise SignedOutError(
                "Qwen loaded signed out. Sign in at https://chat.qwen.ai in "
                "Firefox; the wrapper picks it up on its own."
            )

    async def _new_chat(self, page: Page) -> None:
        """Qwen's own "New Chat" in the sidebar: an in-app switch, not a reload."""
        await page.locator(NEW_CHAT).first.click(timeout=WARM_SWITCH_MS)
        await page.wait_for_function(
            "() => !location.pathname.startsWith('/c/')", timeout=WARM_SWITCH_MS
        )
        await page.locator(COMPOSER).first.wait_for(timeout=WARM_SWITCH_MS)

    async def ask(
        self,
        message: str,
        *,
        mode: str = "chat",
        image: Path | None = None,
    ) -> dict[str, Any]:
        """One request, one chat, closed when the reply is read.

        There is no conversation registry any more: the whole context arrives in
        `message` (see `core.prompts.flatten`), so a chat has nothing to be kept
        open for - and that was the only reason the open-chat cap existed.
        """
        async with self._slots:
            # A warm page from the last request, switched to a new chat in the
            # app: a cold load of Qwen's bundle cost 14-27 CPU-seconds.
            page = await self._warm_home()
            kept = False
            try:
                result = await self._send(page, message, mode=mode, image=image)
                kept = self._park(page)
            except PlaywrightError as exc:
                raise self._translate(exc) from exc
            finally:
                if not kept:
                    await self._close_page(page)
        self.start_error = None
        self.signed_out = False
        return result

    async def _select_mode(self, page: Page, mode: str) -> bool:
        """Pick a composer mode ("Create Video" / "Create Image").

        Returns False when the dropdown cannot be driven, so the caller can fall
        back to asking for the tool in words.
        """
        label = MODE_LABELS[mode]
        try:
            trigger = page.locator(MODE_TRIGGER).first
            await trigger.wait_for(state="visible", timeout=min(self.timeout_ms, 60_000))
            # The trigger renders before the app wires its dropdown up; clicking
            # too early opens nothing at all.
            await asyncio.sleep(3)
            await trigger.click()
            item = page.get_by_text(label, exact=True).first
            await item.wait_for(state="visible", timeout=min(self.timeout_ms, 20_000))
            await item.click()
            await asyncio.sleep(1)
            return True
        except (PlaywrightTimeoutError, PlaywrightError):
            logger.debug(f"Qwen mode {label!r} could not be selected; asking in words.")
            with suppress(PlaywrightError):
                await page.keyboard.press("Escape")
            return False

    async def _send(
        self,
        page: Page,
        message: str,
        *,
        mode: str = "chat",
        image: Path | None = None,
    ) -> dict[str, Any]:
        """Send one turn in the given mode and return its text and assets."""
        prompt = message
        if mode in MODE_LABELS:
            if not await self._select_mode(page, mode):
                prompt = TOOL_PROMPTS[mode].format(prompt=message)
        elif mode == "search":
            prompt = SEARCH_PROMPT.format(prompt=message)

        if image is not None:
            await self._attach_image(page, image)

        before = await page.locator(ASSISTANT_MESSAGE).count()
        try:
            box = page.locator(COMPOSER).first
            await box.click()
            # Typed as real key events: Qwen's composer is framework-controlled and
            # ignores a value set outright, leaving its send button disabled.
            await box.type(prompt, delay=15)
            send = page.locator(SEND_BUTTON).first
            await send.wait_for(state="visible", timeout=min(self.timeout_ms, 60_000))
            # Qwen arms its send handler a moment after the last keystroke; a click
            # sent before that is accepted visually but never submits the turn.
            for _ in range(20):
                if await send.is_enabled():
                    break
                await asyncio.sleep(0.5)
            await asyncio.sleep(1.5)
            await send.click()
        except PlaywrightTimeoutError as exc:
            raise BrowserUnavailableError(
                "The Qwen composer did not accept the prompt. The page may have "
                f"navigated away or the {COMPOSER} selector changed."
            ) from exc

        await self._wait_for_reply(page, before, mode=mode)
        return await self._read_last_reply(page, mode=mode)

    async def _attach_image(self, page: Page, image: Path) -> None:
        """Attach a source image for image-to-video."""
        try:
            # The input is hidden behind the attach menu, but Playwright can set
            # files on it directly, which avoids driving that menu at all.
            await page.locator(FILE_INPUT).first.set_input_files(
                str(image), timeout=min(self.timeout_ms, 60_000)
            )
            # Qwen uploads the file before it will accept a prompt.
            await asyncio.sleep(5)
        except (PlaywrightTimeoutError, PlaywrightError) as exc:
            raise BrowserUnavailableError(
                f"Could not attach the source image to Qwen ({FILE_INPUT}). The "
                "composer's upload control may have changed."
            ) from exc

    async def generate_video(
        self, prompt: str, image: Path | None = None
    ) -> dict[str, Any]:
        """One-shot video generation, used by the async job registry."""
        return await self.ask(prompt, mode="video", image=image)

    async def _wait_for_reply(self, page: Page, before: int, *, mode: str) -> None:
        timeout = self.video_timeout_ms if mode == "video" else self.timeout_ms
        deadline = asyncio.get_running_loop().time() + timeout / 1000
        try:
            await page.wait_for_function(
                "([sel, n]) => document.querySelectorAll(sel).length > n",
                arg=[ASSISTANT_MESSAGE, before],
                timeout=min(timeout, 120_000),
            )
        except PlaywrightTimeoutError as exc:
            raise BrowserUnavailableError(
                "Qwen never started a reply. The session may have expired or the "
                "account hit its quota."
            ) from exc

        media = "video" if mode == "video" else ("img" if mode == "image" else None)
        while asyncio.get_running_loop().time() < deadline:
            turn = page.locator(ASSISTANT_MESSAGE).last
            # Qwen renders its per-turn actions ("Copy", "Good Response") only once
            # the reply is finished, which is a far more reliable signal than
            # watching the text settle: its own status lines ("Thinking completed",
            # "Searching the web") sit unchanged for seconds mid-generation.
            # A media turn keeps showing its spinner after the text is done, so
            # wait for the real asset too before reading the turn.
            if await turn.locator(TURN_COMPLETE).count() and (
                not media or await self._generated_sources(turn, media)
            ):
                return
            await asyncio.sleep(1.5)
        raise TimeoutError(
            "Qwen did not finish in time. Raise QWEN_REQUEST_TIMEOUT "
            "(or QWEN_VIDEO_TIMEOUT for video) if the account is simply slow."
        )

    async def _read_last_reply(self, page: Page, *, mode: str) -> dict[str, Any]:
        turn = page.locator(ASSISTANT_MESSAGE).last
        text = _strip_thinking(await turn.inner_text())

        links: list[dict[str, str]] = []
        anchors = turn.locator('a[href^="http"]')
        for index in range(await anchors.count()):
            anchor = anchors.nth(index)
            href = await anchor.get_attribute("href")
            if href and all(href != link["href"] for link in links):
                links.append({"text": (await anchor.inner_text()).strip(), "href": href})

        images = await self._save_media(page, turn, "img")
        videos = await self._save_media(page, turn, "video")
        return {
            "url": page.url,
            "text": text,
            "links": links,
            "images": images,
            "videos": videos,
        }

    @staticmethod
    async def _generated_sources(turn: Any, tag: str) -> list[str]:
        """Media sources in a turn that are generated output, not UI chrome."""
        nodes = turn.locator(tag)
        sources: list[str] = []
        for index in range(await nodes.count()):
            node = nodes.nth(index)
            src = await node.get_attribute("src")
            if not src:
                source = node.locator("source").first
                src = await source.get_attribute("src") if await source.count() else None
            if _is_generated_media(src) and src not in sources:
                sources.append(src)
        return sources

    async def _save_media(
        self, page: Page, turn: Any, tag: str
    ) -> list[dict[str, str | None]]:
        """Save a turn's generated media through the page's authenticated session."""
        saved: list[dict[str, str | None]] = []
        for src in await self._generated_sources(turn, tag):
            if src.startswith("data:"):
                _, _, encoded = src.partition(",")
                try:
                    data = base64.b64decode(encoded, validate=True)
                except (binascii.Error, ValueError):
                    continue
            elif src.startswith("http"):
                response = await page.request.get(src, timeout=self.video_timeout_ms)
                if not response.ok:
                    continue
                data = await response.body()
            else:
                continue

            extension = _media_extension(data)
            if extension is None:
                # An inline icon or tracking pixel rather than generated media.
                continue
            name = f"{uuid.uuid4().hex}{extension}"
            (self.output_dir / name).write_bytes(data)
            saved.append({"url": f"/files/{name}", "revised_prompt": None})
        return saved


# Qwen renders its own UI chrome as <img> elements inside a turn - most
# importantly `image-generating-ico`, the spinner shown *while* an image is still
# rendering. Treating that as the finished asset ends the wait immediately and
# yields an empty result, so UI art is filtered out everywhere media is counted.
UI_ASSET_MARKERS = (
    "assets.alicdn.com/g/qwenweb",
    "/static/images/",
    "image-generating",
    "-ico",
)


def _is_generated_media(src: str | None) -> bool:
    """True when a media src is generated output rather than Qwen's own UI art."""
    if not src:
        return False
    if not src.startswith(("http", "data:", "blob:")):
        return False
    lowered = src.lower()
    return not any(marker in lowered for marker in UI_ASSET_MARKERS)


# Qwen renders its reasoning above the answer and labels the boundary.
THINKING_MARKERS = ("Thinking completed", "Thought for")
# Qwen prints its reasoning above the answer and labels the boundary.
THINKING_MARKERS = ("Thinking completed", "Thought for")


def _strip_thinking(text: str) -> str:
    """Drop Qwen's reasoning preamble, keeping the answer itself."""
    cleaned = (text or "").strip()
    for marker in THINKING_MARKERS:
        index = cleaned.rfind(marker)
        if index != -1:
            _, _, after = cleaned[index:].partition("\n")
            if after.strip():
                return after.strip()
    return cleaned


def _media_extension(data: bytes) -> str | None:
    """Identify media from its magic bytes.

    The served content type is not trustworthy here - other providers in this
    project label JPEG payloads as PNG - so the bytes decide the extension.
    """
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"GIF8"):
        return ".gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if data[4:8] == b"ftyp":
        return ".mp4"
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return ".webm"
    return None
