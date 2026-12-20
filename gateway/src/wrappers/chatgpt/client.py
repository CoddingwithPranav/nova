"""Drive chatgpt.com in a persistent Playwright profile.

ChatGPT gates its private API behind Cloudflare and its "Sentinel" anti-bot
system, so this wrapper uses the consumer web app itself: a real browser
satisfies both natively, and chat, image generation and web search are all
reachable through the composer. Modelled on the Playwright AI Mode client this
repo ran before that wrapper moved to a browser extension (see git history), which
already proved this pattern here.
"""

import asyncio
import base64
import re
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse, urlunparse

from core.accounts import Account, has_session
from core.accounts import cookies_for as read_cookies
from core.browser_client import ManagedBrowser
from core.errors import SignedOutError as CoreSignedOutError
from core.firefox import load_cookies
from core.lease import acquire
from core.nova_browser import (
    Error as PlaywrightError,
)
from core.nova_browser import (
    Page,
)
from core.nova_browser import (
    TimeoutError as PlaywrightTimeoutError,
)
from core.nova_browser.launcher import open_context

CHATGPT_URL = "https://chatgpt.com/"
COOKIE_DOMAIN = "chatgpt.com"
# The cookie that proves a login. Recent ChatGPT stores the NextAuth session
# token chunked, so `.0` is the first piece rather than a bare name.
LOGIN_COOKIE = "__Secure-next-auth.session-token.0"
# Only session identity is copied. `cf_clearance`/`__cf_bm` are bound to the
# originating browser's user agent and IP, so importing them into a different
# browser invalidates the clearance instead of reusing it; the automated browser
# earns its own by loading the page.
SESSION_COOKIES = (
    "__Secure-next-auth.session-token.0",
    "__Secure-next-auth.session-token.1",
    "__Secure-next-auth.session-token",
    "__Secure-oai-is",
    "oai-did",
)

# Selectors, verified against the live app. Kept together so a UI change is a
# one-line fix rather than a hunt through the module.
# ChatGPT's home page (2026-10-31) opens on a plain "Ask ChatGPT" textarea
# (#pending-home-input) that becomes the ProseMirror editor once text goes in;
# a chat page has the editor (#prompt-textarea, or the labelled one) from the
# start. One element matches at any moment, and a locator re-resolves per call.
# After a reply the page holds a second, hidden editor; only the visible one is
# the composer (found through the Nova dev tool, 2026-10-31).
COMPOSER = (
    '#prompt-textarea:visible, [contenteditable="true"][aria-label="Ask ChatGPT"]:visible, '
    '#pending-home-input:visible'
)
SEND_BUTTON = '[data-testid="send-button"], button[type="submit"][aria-label="Send"]'
STOP_BUTTON = '[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="Stop generating"]'
# One element per message, yours and ChatGPT's. The 2026-10-31 redesign dropped
# `conversation-turn-*` and `data-message-author-role`; a message is now a
# `data-content-search-unit-key` ("…:user" / "…:assistant") and its text a
# `data-markdown-text-style="assistant-message"` (read live through the Nova
# dev tool). Either layout matches; only one is on a page at a time.
# One element per message. `data-content-search-unit-key` is on text messages
# only - an image reply has none, so its turn was never counted and every image
# "never showed a reply" - and the user's message carries both, so it counted
# twice (2026-10-31).
TURN = '[data-testid^="conversation-turn-"], [data-chatgpt-search-message-ids]'
ASSISTANT_TEXT = '[data-message-author-role="assistant"], [data-markdown-text-style="assistant-message"]'
# The redesign marks a finished exchange on its wrapper, outside the message.
TURN_STATE_COMPLETE_JS = (
    "(el) => el.closest('[data-talvt-turn-state]')?.getAttribute('data-talvt-turn-state') === 'complete'"
)
# Turn-action controls only render once a turn is finished. Image turns carry no
# `data-message-author-role`, so completion is detected from these instead.
TURN_COMPLETE = (
    '[data-testid="copy-turn-action-button"], '
    '[data-testid="image-gen-overlay-actions"], '
    '[data-testid="good-image-turn-action-button"]'
)
GENERATED_IMAGE = 'img[alt^="Generated image"]'
# A blob: or data: image's bytes, read inside the page, as base64.
IMAGE_BYTES_JS = """async (el) => {
  const blob = await (await fetch(el.currentSrc || el.src)).blob();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}"""
# Error text ChatGPT shows outside the turn (rate limits, "Something went wrong").
ERROR_BANNER_JS = """() => {
  const hits = [];
  const pattern = /went wrong|too many|limit|error|try again|unusual|network/i;
  for (const el of document.querySelectorAll('[role="alert"], [class*="error"], [class*="toast"], .text-token-text-error')) {
    const text = (el.innerText || '').trim();
    if (text && pattern.test(text)) hits.push(text);
  }
  return hits.slice(0, 3).join(' | ');
}"""
# How long a started reply may render nothing at all before it counts as stuck.
WARM_SWITCH_MS = 10_000
SUBMIT_CONFIRM_MS = 15_000
STALL_SECONDS = 45
# The screen-reader heading every assistant turn carries, before any reply text.
TURN_HEADING = "ChatGPT said:"
LOGIN_MARKERS = ('button:has-text("Log in")', 'button:has-text("Sign up")')
# Cloudflare's interstitial: the Turnstile widget, or the "Just a moment"
# page it sits on. Seen on a fresh datacentre IP before any clearance exists.
CHALLENGE_MARKERS = ("#challenge-running", "#challenge-stage", "#cf-chl-widget", 'iframe[src*="challenges.cloudflare.com"]')
# A challenge a browser passes on its own is over in a few seconds; one still
# showing after this needs a person (Fix challenge). Waiting the whole request
# timeout for the composer behind it held each account for the pool's 120 s
# start limit, one account after another (nova, 2026-10-31).
CHALLENGE_GRACE = 20.0
COMPOSER_POLL_MS = 2_000

IMAGE_PROMPT = (
    "Generate an image using your image generation tool. Return the generated "
    "image itself, not a description, prompt suggestions, or a web image. "
    "Image description: {prompt}"
)
# Image + prompt -> image. The attached picture is the source; the tool call is
# still asked for by name, or ChatGPT answers with a description of the edit.
IMAGE_EDIT_PROMPT = (
    "Edit the attached image using your image generation tool, and return the "
    "edited image itself, not a description. Requested edit: {prompt}"
)
# The composer's own file input - hidden, and generic on purpose: a testid
# would be guessed, this is how every attach control in the app is wired.
FILE_INPUT = 'input[type="file"]'
SEARCH_PROMPT = (
    "Search the web and answer using current sources, citing the pages you used. "
    "Question: {prompt}"
)


def clean_link(href: str | None) -> str | None:
    """Unwrap ChatGPT's outbound redirector and drop its tracking parameter.

    Citations come back as `https://<redirector>/?url=<real url>&utm_source=chatgpt.com`,
    which is useless to an API caller, so the real target is recovered.
    """
    if not href:
        return None
    for _ in range(3):  # redirectors are occasionally nested
        query = parse_qs(urlparse(href).query)
        target = (query.get("url") or [None])[0]
        if not target or not target.startswith(("http://", "https://")):
            break
        href = target

    parts = urlparse(href)
    kept = {
        key: values
        for key, values in parse_qs(parts.query).items()
        if key != "utm_source"
    }
    return urlunparse(parts._replace(query=urlencode(kept, doseq=True)))


def _reply_text(turn_text: str) -> str:
    """A turn's visible text without its "ChatGPT said:" heading."""
    text = (turn_text or "").strip()
    text = text.removeprefix(TURN_HEADING)
    return text.strip()


class BrowserUnavailableError(RuntimeError):
    pass


class StalledReplyError(BrowserUnavailableError):
    """ChatGPT accepted the prompt but never wrote a single character.

    Measured live, twice over: with several generations at once - on one account,
    and on free accounts even one each - some replies never start. The turn reads
    only "ChatGPT said:"; sometimes the stop button is up, sometimes the page
    shows nothing but the pending dot (screenshot). The others answer in ten
    seconds, and the same prompt answers normally a moment later. `transient`
    tells the pool this is worth one more try, even on the same account.
    """

    transient = True


class SignedOutError(CoreSignedOutError, BrowserUnavailableError):
    """ChatGPT loaded signed out: only signing in again in Firefox fixes it.

    `CoreSignedOutError` comes first so the 401 handler wins the MRO lookup over
    the 503 one for `BrowserUnavailableError`.
    """


class ChatGptClient(ManagedBrowser):

    nova_wrapper = "chatgpt"
    display_name = "ChatGPT"
    provider = "chatgpt-web"
    unavailable_error = BrowserUnavailableError
    signed_out_error = SignedOutError

    def __init__(
        self,
        *,
        output_dir: Path,
        account: "Account | None" = None,
        profile_dir: Path | None = None,
        headless: bool = True,
        locale: str = "en-US",
        timeout: float = 300,
        image_timeout: float = 600,
        max_concurrent: int = 1,
        deep_probe_interval: float = 600,
    ) -> None:
        # An account brings its own Playwright profile; without one this behaves
        # exactly as the single-account wrapper always did.
        self.account = account
        self.profile_dir = (
            account.profile_dir if account is not None else profile_dir
        )
        if self.profile_dir is None:
            raise ValueError("A ChatGpt client needs an account or a profile_dir.")
        self.output_dir = output_dir.resolve()
        self.headless = headless
        self.locale = locale
        self.timeout_ms = int(timeout * 1000)
        self.image_timeout_ms = int(image_timeout * 1000)
        self.authentication = "persistent-browser-profile"
        self._setup_lifecycle(
            max_concurrent=max_concurrent, deep_probe_interval=deep_probe_interval
        )

    @property
    def id(self) -> str:
        """The pool's key for this client."""
        return self.account.id if self.account else "default"

    # -- lifecycle ---------------------------------------------------------

    async def _launch(self) -> None:
        """Start the browser and prove the session. Runs under the start lock."""
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        # Before launching, not after: two contexts on one profile die on a
        # browser lock, and the lease says which account is stuck.
        self._lease = await asyncio.to_thread(
            acquire,
            self.profile_dir,
            account_id=self.id,
            provider="ChatGPT",
            setting="CHATGPT_PROFILE_DIR",
        )
        self.output_dir.mkdir(parents=True, exist_ok=True)
        context = await open_context(
            self, "chatgpt", self.profile_dir,
            headless=self.headless,
            locale=self.locale,
            viewport={"width": 1400, "height": 1000},
        )
        self._adopt_context(context)
        context.set_default_timeout(self.timeout_ms)
        await self._install_session()
        await self._probe()

    def _session_fingerprint(self) -> str | None:
        """The session cookies Firefox holds now, to spot a fresh sign-in."""
        if self.account is not None:
            cookies = read_cookies(self.account.cookie_file, (COOKIE_DOMAIN,))
            values = {str(c["name"]): str(c["value"]) for c in cookies}
        else:
            found = load_cookies(COOKIE_DOMAIN, LOGIN_COOKIE)
            values = dict(found.values) if found is not None else {}
        picked = [values.get(name, "") for name in SESSION_COOKIES]
        return "|".join(picked) if any(picked) else None

    @staticmethod
    def _startup_guidance(exc: Exception) -> str:
        message = str(exc)
        lowered = message.lower()
        if "already running" in lowered or "profile" in lowered and "lock" in lowered:
            return (
                "The ChatGPT browser profile is locked by another process. Another copy "
                "of this gateway is probably already running against the same "
                "CHATGPT_PROFILE_DIR - stop it, or point this one at a different "
                "profile directory."
            )
        return f"Could not start the ChatGPT browser: {message}"

    async def _install_session(self) -> None:
        if self.context is None:
            raise BrowserUnavailableError("ChatGPT browser is not running")
        if self.account is not None:
            # This account's own profile, and only it: falling back to another
            # would sign the browser in as a different ChatGPT user.
            cookies = await asyncio.to_thread(
                read_cookies, self.account.cookie_file, (COOKIE_DOMAIN,)
            )
            found = (
                SimpleNamespace(
                    values={str(c["name"]): str(c["value"]) for c in cookies},
                    source=self.account.source,
                )
                if has_session(cookies, (LOGIN_COOKIE,))
                else None
            )
        else:
            found = await asyncio.to_thread(load_cookies, COOKIE_DOMAIN, LOGIN_COOKIE)
        if found is None:
            raise SignedOutError(
                "No signed-in ChatGPT session was found in Firefox. Sign in at "
                "https://chatgpt.com in Firefox, or set FIREFOX_PROFILE_DIR to the "
                "profile that holds the session."
            )
        await self.context.add_cookies(
            [
                {
                    "name": name,
                    "value": value,
                    "domain": ".chatgpt.com",
                    "path": "/",
                    "secure": True,
                    "sameSite": "Lax",
                }
                for name, value in found.values.items()
                if name in SESSION_COOKIES
            ]
        )
        self.authentication = found.source

    async def _probe(self) -> None:
        # The raw context, not `_new_page`: this runs inside the start lock,
        # which `_new_page`'s recovery would try to take again.
        page = await self.context.new_page()
        try:
            await self._goto_home(page)
        finally:
            await self._close_page(page)

    async def _goto_home(self, page: Page) -> None:
        try:
            await page.goto(CHATGPT_URL, wait_until="domcontentloaded")
            await self._await_composer(page)
        except PlaywrightTimeoutError as exc:
            if "/auth/" in urlparse(page.url).path:
                raise SignedOutError(
                    "ChatGPT redirected to sign-in. The Firefox session has expired: "
                    "sign in again at https://chatgpt.com in Firefox; the wrapper picks it up on its own."
                ) from exc
            # No composer. Say which of the two pages it is instead - they
            # need different people: a login page needs the account's owner
            # (Sign in), a Cloudflare page needs a click in this very browser
            # (Fix challenge). Blaming Cloudflare for both sent the operator
            # to clear a challenge that had already been cleared.
            if await self._shows_signed_out(page, LOGIN_MARKERS, settle=0.5):
                raise SignedOutError(
                    "ChatGPT loaded its login page: this account's session has expired. "
                    "Sign in again (Settings → Gateway → Sign in on this account)."
                ) from exc
            if await self._shows_challenge(page):
                raise BrowserUnavailableError(
                    "Cloudflare is challenging this browser profile. Clear it in this "
                    "profile - Settings → Gateway → Fix challenge - then retry."
                ) from exc
            raise BrowserUnavailableError(
                "The ChatGPT composer never appeared, and the page showed neither a "
                "login form nor a Cloudflare challenge. Open the profile (Settings → "
                "Gateway → Fix challenge) to see what it is showing."
            ) from exc
        if await self._shows_signed_out(page, LOGIN_MARKERS):
            raise SignedOutError(
                "ChatGPT loaded signed out. Sign in at https://chatgpt.com in "
                "Firefox; the wrapper picks it up on its own."
            )

    async def _await_composer(self, page: Page) -> None:
        """The composer, or an early answer: a challenge that will not pass, a sign-in redirect.

        Waits in slices so a Cloudflare page that has not cleared itself in
        `CHALLENGE_GRACE` ends the start at once, with what it needs, instead
        of running out the request timeout. A sign-in redirect is handed to the
        caller's own classification straight away.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.timeout_ms / 1000
        challenged: float | None = None
        while True:
            try:
                await page.wait_for_selector(COMPOSER, timeout=COMPOSER_POLL_MS)
                return
            except PlaywrightTimeoutError:
                pass
            now = loop.time()
            if "/auth/" in urlparse(page.url).path:
                raise PlaywrightTimeoutError("ChatGPT redirected to sign-in")
            if await self._shows_challenge(page):
                challenged = challenged if challenged is not None else now
                if now - challenged >= CHALLENGE_GRACE:
                    raise BrowserUnavailableError(
                        "Cloudflare is challenging this browser profile and it did not clear "
                        f"in {CHALLENGE_GRACE:.0f}s. Clear it in this profile - Settings → Gateway → "
                        "Fix challenge - then retry."
                    )
            else:
                challenged = None
            if now >= deadline:
                raise PlaywrightTimeoutError(f"The ChatGPT composer did not appear within {self.timeout_ms / 1000:.0f}s")

    @staticmethod
    async def _shows_challenge(page: Page) -> bool:
        for marker in CHALLENGE_MARKERS:
            try:
                if await page.locator(marker).count() > 0:
                    return True
            except PlaywrightError:
                continue
        try:
            return "just a moment" in (await page.title()).lower()
        except PlaywrightError:
            return False

    # -- state -------------------------------------------------------------

    def state(self) -> dict[str, Any]:
        """This account's status without starting a browser, for the pool."""
        started = self.alive() and self.start_error is None
        return {
            "account": self.id,
            "email": self.account.email if self.account else None,
            "label": self.account.label if self.account else "firefox",
            "started": started,
            "ready": started or self.start_error is None,
            "signed_out": self.signed_out,
            "authentication": self.authentication,
            "profile": str(self.account.cookie_file.parent) if self.account else None,
            "detail": self.start_error,
        }

    async def models(self) -> list[dict[str, Any]]:
        """Read the account's real model list through the page's own session."""
        page = await self._open_home()
        try:
            response = await page.request.get(
                "https://chatgpt.com/backend-api/models", timeout=self.timeout_ms
            )
            if not response.ok:
                raise BrowserUnavailableError(
                    f"ChatGPT returned HTTP {response.status} for the model list."
                )
            payload = await response.json()
        except PlaywrightError as exc:
            raise self._translate(exc) from exc
        finally:
            await self._close_page(page)
        return [
            {
                "id": model.get("slug"),
                "object": "model",
                "owned_by": "openai",
                "title": model.get("title"),
                "description": model.get("description"),
            }
            for model in payload.get("models", [])
            if model.get("slug")
        ]

    async def ask(
        self,
        message: str,
        *,
        web_search: bool = False,
        image: bool = False,
        attachment: Path | None = None,
    ) -> dict[str, Any]:
        """One request, one chat, closed when the reply is read.

        There is no conversation registry any more. The whole context arrives in
        `message` (see `core.prompts.flatten`), so a chat has nothing to be kept
        open for - and keeping them open was the only reason the open-chat cap
        and its eviction existed.
        """
        async with self._slots:
            page = await self._warm_home()
            kept = False
            try:
                result = await self._send(
                    page, message, web_search=web_search, image=image, attachment=attachment
                )
                kept = self._park(page)
            except PlaywrightError as exc:
                raise self._translate(exc) from exc
            finally:
                if not kept:
                    await self._close_page(page)
        # A reply is the best proof there is that the session works.
        self.start_error = None
        self.signed_out = False
        return result

    # -- warm pages (core.browser_client) ----------------------------------------

    async def _new_chat(self, page: Any) -> None:
        """ChatGPT's own "New chat": an in-app switch on a warm page, not a reload."""
        await page.get_by_role("button", name="New chat").first.click(timeout=WARM_SWITCH_MS)
        await page.locator(COMPOSER).first.wait_for(timeout=WARM_SWITCH_MS)

    # -- generation --------------------------------------------------------

    async def _send(
        self,
        page: Page,
        message: str,
        *,
        web_search: bool = False,
        image: bool = False,
        attachment: Path | None = None,
    ) -> dict[str, Any]:
        """Send one turn and return its text, links and any generated images.

        The composer's tool menu renders in a portal that is unreliable to drive,
        and ChatGPT strips the `?hints=` deep link, so tools are requested in
        natural language - the same approach `wrappers.gemini` uses for its
        image and music tools. The account's `image_gen_tool_enabled` and
        `search_tool` flags are what actually make them fire.
        """
        prompt = message
        if image and attachment is not None:
            prompt = IMAGE_EDIT_PROMPT.format(prompt=message)
        elif image:
            prompt = IMAGE_PROMPT.format(prompt=message)
        elif web_search:
            prompt = SEARCH_PROMPT.format(prompt=message)

        before = await page.locator(TURN).count()
        try:
            box = page.locator(COMPOSER)
            await box.click()
            if attachment is not None:
                # Through the composer's file input, then wait for the upload:
                # ChatGPT disables Send while a file is still going up, and a
                # turn sent early goes without the picture.
                await page.locator(FILE_INPUT).first.set_input_files(str(attachment))
                await page.wait_for_selector(
                    f"{SEND_BUTTON}:not([disabled])", timeout=min(self.timeout_ms, 120_000)
                )
            await self._type_prompt(page, prompt)
            # Its own bound, not the reply's: a send button that has not appeared
            # a minute after typing never will, and waiting the full request
            # timeout here (found live) made a fallback account wait 5 minutes.
            await page.wait_for_selector(SEND_BUTTON, timeout=min(self.timeout_ms, 60_000))
            await self._submit(page, before)
        except PlaywrightTimeoutError as exc:
            raise BrowserUnavailableError(
                "The ChatGPT composer did not accept the prompt. The page may have "
                f"navigated away or the {COMPOSER} selector changed."
            ) from exc

        await self._wait_for_turn(page, before, image_timeout=image)
        return await self._read_last_turn(page)

    async def _type_prompt(self, page: Page, prompt: str) -> None:
        """Type the prompt and make sure it is in the composer that is showing.

        ChatGPT's home page swaps its plain textarea for the real editor as text
        goes in. On one slow core the swap could land after the typing and the
        prompt was lost, so the visible composer is read back and typed into
        again if it does not hold the start of the prompt (2026-10-31).
        """
        probe = " ".join(prompt.split())[:40]
        for _ in range(3):
            box = page.locator(COMPOSER).first
            await box.fill(prompt)
            await asyncio.sleep(0.3)
            held = await page.locator(COMPOSER).first.evaluate(
                "(el) => (el.value ?? el.innerText ?? '').replace(/\\s+/g, ' ').trim()"
            )
            if probe and probe in str(held or ""):
                return
        raise BrowserUnavailableError("The ChatGPT composer would not hold the prompt.")

    async def _submit(self, page: Page, before: int) -> None:
        """Send the prompt and confirm it left: the Send button, then Enter once.

        Pressing Enter alone lost cold-page messages on one core - nothing was
        sent and the wait for a reply ran its two minutes (2026-10-31).
        """
        send = page.locator(f"{SEND_BUTTON}:visible").first
        for attempt in ("click", "enter"):
            if attempt == "click":
                await send.click(timeout=SUBMIT_CONFIRM_MS)
            else:
                await page.locator(COMPOSER).first.press("Enter")
            deadline = asyncio.get_running_loop().time() + SUBMIT_CONFIRM_MS / 1000
            while asyncio.get_running_loop().time() < deadline:
                if await page.locator(TURN).count() > before or "/c/" in page.url:
                    return
                await asyncio.sleep(0.5)
        raise BrowserUnavailableError("ChatGPT did not take the prompt: Send and Enter both left it in the composer.")

    async def _wait_for_turn(self, page: Page, before: int, *, image_timeout: bool) -> None:
        timeout = self.image_timeout_ms if image_timeout else self.timeout_ms
        deadline = asyncio.get_running_loop().time() + timeout / 1000
        # A submitted prompt adds the user turn and the reply turn, so the reply is
        # only present once the count has grown by two. Waiting for a single new
        # turn would match the user's own echo, whose action buttons make it look
        # finished, and the reply would be read back empty.
        try:
            await page.wait_for_function(
                "([sel, n]) => document.querySelectorAll(sel).length >= n",
                arg=[TURN, before + 2],
                timeout=min(timeout, 120_000),
            )
        except PlaywrightTimeoutError as exc:
            raise BrowserUnavailableError(
                "ChatGPT never showed a reply to the submitted message. The session "
                "may have expired or the account hit a rate limit."
            ) from exc

        loop = asyncio.get_running_loop()
        started = loop.time()
        progressed = False
        seen: dict[str, Any] = {}
        while loop.time() < deadline:
            streaming = await page.locator(STOP_BUTTON).count()
            last = page.locator(TURN).last
            complete = await last.locator(TURN_COMPLETE).count() or bool(await last.evaluate(TURN_STATE_COMPLETE_JS))
            # Only an assistant turn carries reply text or a generated image; this
            # keeps a finished-looking user turn from ending the wait early.
            answered = await last.locator(f"{ASSISTANT_TEXT}, {GENERATED_IMAGE}").count()
            if not streaming and complete and answered:
                return
            seen = {"streaming": streaming, "complete": complete, "answered": answered}
            if not image_timeout and not progressed:
                # Anything at all - a word, a "Thinking" line - is progress. Only
                # a reply that has rendered nothing for STALL_SECONDS is stuck,
                # whether or not the stop button is up: the screenshot of one
                # showed only ChatGPT's pending dot, no stop button, for minutes.
                # Image turns are exempt; they are silent for minutes by design.
                progressed = bool(_reply_text(await last.inner_text()))
                if not progressed and loop.time() - started > STALL_SECONDS:
                    raise StalledReplyError(
                        f"ChatGPT stalled: the reply started but nothing was written "
                        f"for {STALL_SECONDS}s. Abandoned so it can be retried."
                    )
            await asyncio.sleep(1.5)
        raise TimeoutError(
            "ChatGPT did not finish the reply in time. Raise CHATGPT_REQUEST_TIMEOUT "
            "(or CHATGPT_IMAGE_TIMEOUT for images) if the account is simply slow. "
            + await self._describe(page, seen)
        )

    async def _describe(self, page: Page, seen: dict[str, Any]) -> str:
        """What the page showed when the wait gave up - the clue a bare timeout hides.

        Also saves a screenshot (AGENTS.md lesson 25: look before theorising),
        under the output directory's `debug/`, and names it in the message.
        """
        try:
            text = _reply_text(await page.locator(TURN).last.inner_text())
            visibility = await page.evaluate(
                "() => document.visibilityState + (document.hasFocus() ? ', focused' : '')"
            )
            banner = await page.evaluate(ERROR_BANNER_JS)
        except PlaywrightError:
            return "(The page could not be read.)"
        shot = ""
        try:
            debug = self.output_dir / "debug"
            debug.mkdir(parents=True, exist_ok=True)
            target = debug / f"chatgpt-timeout-{self.id}-{uuid.uuid4().hex[:8]}.png"
            await page.screenshot(path=str(target))
            shot = f" Screenshot: {target}."
        except (PlaywrightError, OSError):
            pass
        return (
            f"Seen at the deadline: still writing={bool(seen.get('streaming'))}, "
            f"completion controls={bool(seen.get('complete'))}, "
            f"reply element={bool(seen.get('answered'))}, page {visibility}, "
            f"reply so far: {text[:120]!r}"
            + (f", page says: {banner[:200]!r}" if banner else "")
            + "."
            + shot
        )

    async def _read_last_turn(self, page: Page) -> dict[str, Any]:
        turn = page.locator(TURN).last
        text_node = turn.locator(ASSISTANT_TEXT)
        text = (await text_node.inner_text()).strip() if await text_node.count() else ""

        links: list[dict[str, str]] = []
        anchors = turn.locator('a[href^="http"]')
        for index in range(await anchors.count()):
            anchor = anchors.nth(index)
            href = clean_link(await anchor.get_attribute("href"))
            if href and all(href != link["href"] for link in links):
                links.append({"text": (await anchor.inner_text()).strip(), "href": href})

        images = await self._save_images(page, turn)
        if not text and images:
            text = images[0]["revised_prompt"] or "Image generated."
        return {
            "url": page.url,
            "text": text,
            "links": links,
            "images": images,
        }

    async def _save_images(self, page: Page, turn: Any) -> list[dict[str, str | None]]:
        """Download generated images through the page's authenticated session."""
        nodes = turn.locator(GENERATED_IMAGE)
        saved: list[dict[str, str | None]] = []
        seen: set[str] = set()
        for index in range(await nodes.count()):
            node = nodes.nth(index)
            # The resolved address: the attribute became relative (2026-10-31),
            # and a relative URL is nothing the session's HTTP client can fetch.
            src = await node.evaluate("(el) => el.currentSrc || el.src")
            # The same image is rendered by several <img> elements in one turn.
            if not src or src in seen:
                continue
            seen.add(src)
            if src.startswith(("blob:", "data:")):
                # Only the page can read its own blob: the bytes come out as base64.
                encoded = await node.evaluate(IMAGE_BYTES_JS)
                if not encoded:
                    raise BrowserUnavailableError("The generated image could not be read from the page.")
                body = base64.b64decode(encoded)
            else:
                response = await page.request.get(src, timeout=self.image_timeout_ms)
                if not response.ok:
                    raise BrowserUnavailableError(
                        f"Downloading the generated image failed with HTTP {response.status}."
                    )
                body = await response.body()
            name = f"{uuid.uuid4().hex}.png"
            (self.output_dir / name).write_bytes(body)
            alt = await node.get_attribute("alt") or ""
            saved.append(
                {
                    "url": f"/files/{name}",
                    "revised_prompt": re.sub(r"^Generated image\s*\d*:?", "", alt).strip() or None,
                }
            )
        return saved
