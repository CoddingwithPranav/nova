"""Drive ads.tiktok.com/creative/creativestudio in a persistent Playwright profile.

TikTok Ads Manager is a business platform, not a public API: Symphony Creative
Studio's Text to Video, Image to Video and Showcase Products tools are reached
by driving the real composer, the same reasoning as `wrappers.chatgpt.client`
and `wrappers.qwen.client`. Account handling is modelled on
`wrappers.chatgpt.client`: given an `Account` this binds to that profile's own
`cookie_file` and `profile_dir` rather than re-scanning every imported Firefox
profile for the first ads-manager login it finds — the bug that made every
imported TikTok Ads session collapse onto whichever one profile happened to be
discovered first, however many were signed in.

Every selector below was read off the live, signed-in page (never guessed) -
this app's composer is TikTok's own "Ks" design system, a build whose custom
element *tag names* are per-build-hashed (`ks-button-1-1-1z`, not
`ks-button`) and whose own class names are similarly hashed except for a
literal `KsButton`/`KsText`/etc. suffix the build keeps stable. Tag- and
hashed-class selectors are therefore useless here and would silently break
on the next TikTok deploy. Three things stay stable instead, in priority
order:

1. `data-chatbox-part` / `data-e2e` attributes — deliberate structural and
   QA markers the build does not hash (`data-chatbox-part="footer"`,
   `data-e2e="unifiedChatboxModeSwitcher"`).
2. Icon component tag names, which (unlike `ks-button`/`ks-dropdown-menu`)
   carry no build-hash suffix because they are named after what they draw:
   `ks-icon-arrow-up-small`, `ks-icon-upload`, `ks-icon-chevron-down`.
3. A third-party library's own class name where nothing else exists
   (`.tiptap.ProseMirror` for the composer; driver.js's own
   `.driver-popover-close-btn` for the tour popover).

Two first-load overlays must be cleared before the composer is reachable at
all, discovered live:
1. An "AI disclaimer" modal (`[class*=disclaimer]`) whose Accept button is
   scroll-gated - the terms text must be scrolled to the bottom before the
   button has any effect, even though nothing marks it `disabled` in the DOM.
2. A one-time driver.js product-tour popover, dismissed via its own
   `.driver-popover-close-btn`.

**The generation mode is a footer dropdown, not the page's top Video/Image
tabs.** Those tabs pick between TikTok's video and image *tools* entirely;
the actual Text-to-video / Reference-to-video choice lives in the footer,
inside `[data-e2e="unifiedChatboxModeSwitcher"]` - confirmed from a real DOM
capture of the composer with text already typed into it. The submit control
is `ks-icon-arrow-up-small` inside `[data-chatbox-part="footer"]`, likewise
confirmed from that capture - it carries no text or aria-label, which is why
a plain text/aria sweep of the page missed it entirely.

**Still unconfirmed:** the exact option label for Showcase Products (it may
be a distinct page under the sidebar's "Products" entry rather than a mode
of this composer at all), and the full set of values the duration/model
dropdowns offer beyond the one each showed by default.
"""

import asyncio
import base64
import time
import uuid
from contextlib import suppress
from pathlib import Path
from typing import Any, Literal

from core.nova_browser import (
    Error as PlaywrightError,
)
from core.nova_browser import (
    Locator,
    Page,
)
from core.nova_browser import (
    TimeoutError as PlaywrightTimeoutError,
)

from core.accounts import Account, cookies_for, has_session
from core.browser_client import ManagedBrowser
from core.errors import SignedOutError as CoreSignedOutError
from core.firefox import discover_firefox_profiles
from core.firefox.profiles import logger
from core.lease import acquire
from core.nova_browser.launcher import open_context

CREATE_URL = "https://ads.tiktok.com/creative/creativestudio/create"
INSPIRATION_URL = "https://ads.tiktok.com/creative/creativestudio/inspiration?tab=templates"
COOKIE_DOMAINS = ("tiktok.com", "ads.tiktok.com")
# The ads-specific session cookies found on a real signed-in profile
# (verified by inspecting cookie *names*, never values, in the user's own
# Firefox profile - see the plan this wrapper came from). Any one proves a
# login; TikTok sets several depending on how the session was established.
LOGIN_COOKIES = ("sessionid_ads", "sid_guard_ads", "sid_tt_ads")

# The composer, verified live. A Tiptap/ProseMirror contenteditable div - the
# only *unhashed* class name in the whole panel, because it belongs to the
# third-party editor library, not TikTok's own build.
COMPOSER = ".tiptap.ProseMirror"
# The real generation-mode dropdown, confirmed from a live DOM capture - NOT
# the page's top Video/Image tabs (see module docstring). Its trigger is the
# first `ks-button`-ish descendant; its options render into the document body
# once opened and are matched by exact text.
MODE_SWITCHER = '[data-e2e="unifiedChatboxModeSwitcher"]'
# The dropdown actually offers three options, confirmed live: "Text to
# video", "Image to video" ("your image will be the first frame" - the
# precise single-image match, unverified here) and "Reference to video"
# ("upload multiple images... incorporate their products, characters and
# scenes" - broader, and the one proven live end-to-end for a single image).
# "Reference to video" is used because it is the one actually verified
# working, not because it is the more precise semantic match.
MODE_OPTION_LABELS = {
    "text_to_video": "Text to video",
    "image_to_video": "Reference to video",
}
# The submit control, confirmed from a live DOM capture: an icon-only button
# with no text or aria-label, which is exactly why a text/aria sweep of the
# page missed it. `ks-icon-arrow-up-small` carries no build-hash suffix.
CHATBOX_FOOTER = '[data-chatbox-part="footer"]'
SUBMIT_ICON = "ks-icon-arrow-up-small"
UPLOAD_BUTTON = '[aria-label="Upload"]'
# First-load overlays, verified live (see module docstring).
DISCLAIMER_SELECTOR = "[class*=disclaimer]"
TOUR_CLOSE_SELECTOR = ".driver-popover-close-btn"

AdMode = Literal["text_to_video", "image_to_video", "showcase_product"]

# What /create renders in place when the session has ended - no redirect to a
# login URL, so the URL check alone missed it (nova, 2026-10-17).
SIGNED_OUT_MARKERS = (
    "Log in with your TikTok for Business account",
    "Create original TikTok content in minutes",
)


def looks_signed_out(page_text: str) -> bool:
    """Whether the page is TikTok's signed-out Creative Studio landing page."""
    return any(marker in page_text for marker in SIGNED_OUT_MARKERS)


async def has_ads_session(context: Any, now: float | None = None) -> bool:
    """Whether the browser holds an unexpired TikTok Ads login cookie.

    Playwright reports a session cookie's `expires` as -1; that counts as live.
    """
    now = time.time() if now is None else now
    for cookie in await context.cookies("https://ads.tiktok.com"):
        if cookie.get("name") in LOGIN_COOKIES:
            expires = float(cookie.get("expires", -1))
            if expires < 0 or expires > now:
                return True
    return False


class BrowserUnavailableError(RuntimeError):
    pass


class SignedOutError(CoreSignedOutError, BrowserUnavailableError):
    """No TikTok Ads session was found, or it loaded signed out."""


class TikTokAdsClient(ManagedBrowser):

    nova_wrapper = "tiktok-ads"
    display_name = "TikTok Ads Creative Studio"
    provider = "tiktok-ads"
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
        video_timeout: float = 900,
        max_concurrent: int = 1,
        deep_probe_interval: float = 600,
    ) -> None:
        # An account brings its own Playwright profile and its own cookie
        # file; without one this behaves exactly as the single-account
        # wrapper always did (the pre-pool default).
        self.account = account
        self.profile_dir = account.profile_dir if account is not None else profile_dir
        if self.profile_dir is None:
            raise ValueError("A TikTok Ads client needs an account or a profile_dir.")
        self.output_dir = output_dir.resolve()
        self.headless = headless
        self.locale = locale
        self.timeout_ms = int(timeout * 1000)
        self.video_timeout_ms = int(video_timeout * 1000)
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
            provider="TikTok Ads",
            setting="TIKTOK_ADS_PROFILE_DIR",
        )
        self.output_dir.mkdir(parents=True, exist_ok=True)
        # An account's own profile, and only it: falling back to the first
        # ads-manager login found anywhere would sign the browser in as a
        # different TikTok account than the one this pool slot represents.
        cookie_file = self.account.cookie_file if self.account is not None else (
            await asyncio.to_thread(self._find_signed_in_profile)
        )
        if cookie_file is None:
            raise SignedOutError(
                "No Firefox profile on this machine is signed in to TikTok Ads "
                "Manager. Export it with the gateway's exporter.py (extend its "
                "PROVIDER_HOSTS / LOGIN marker for tiktok-ads first), or set "
                "FIREFOX_PROFILE_DIR to the profile that holds the session."
            )
        cookies = cookies_for(cookie_file, COOKIE_DOMAINS)
        # Before launching: a browser start is ~40 s, and walking a roster of
        # expired sessions that way outlasted the lab's 60 s submit, which it
        # read as the gateway being down (nova, 2026-10-17). `cookies_for`
        # returns only unexpired cookies.
        if not has_session(cookies, LOGIN_COOKIES):
            raise SignedOutError(
                f"TikTok Ads session in {cookie_file.parent.name} has expired. Sign in "
                "to TikTok for Business again in Settings → Gateway; the wrapper "
                "picks it up on its own."
            )
        context = await open_context(
            self, "tiktok-ads", self.profile_dir,
            headless=self.headless,
            locale=self.locale,
            viewport={"width": 1500, "height": 1000},
        )
        self._adopt_context(context)
        context.set_default_timeout(self.timeout_ms)
        await context.add_cookies(cookies)
        await self._probe()
        self.authentication = f"firefox:{cookie_file.parent}"

    @staticmethod
    def _find_signed_in_profile() -> Path | None:
        for cookie_file in discover_firefox_profiles(include_unlisted=True):
            cookies = cookies_for(cookie_file, COOKIE_DOMAINS)
            if has_session(cookies, LOGIN_COOKIES):
                return cookie_file
        return None

    def _session_fingerprint(self) -> str | None:
        """The session cookies Firefox holds now, to spot a fresh sign-in."""
        cookie_file = self.account.cookie_file if self.account is not None else self._find_signed_in_profile()
        if cookie_file is None:
            return None
        cookies = cookies_for(cookie_file, COOKIE_DOMAINS)
        session = next(
            (c["value"] for c in cookies if c["name"] in LOGIN_COOKIES), None
        )
        return str(session) if session else None

    def _jar_signed_in(self) -> bool | None:
        """Whether the profile's jar holds an unexpired ads login - None when unknown.

        Read from the cookie file, never a browser, and cached for a minute:
        a never-started profile used to read `ready` whatever its session,
        so twenty expired ones showed as signed in (operator, 2026-10-17).
        """
        cookie_file = self.account.cookie_file if self.account is not None else None
        if cookie_file is None:
            return None
        now = time.monotonic()
        cached = getattr(self, "_jar_read", None)
        if cached is not None and now - cached[0] < 60:
            return cached[1]
        try:
            signed_in = has_session(cookies_for(cookie_file, COOKIE_DOMAINS), LOGIN_COOKIES)
        except Exception:  # noqa: BLE001 - an unreadable jar is unknown, not signed out
            return None
        self._jar_read = (now, signed_in)
        return signed_in

    def state(self) -> dict[str, Any]:
        started = self.alive() and self.start_error is None
        jar = None if started else self._jar_signed_in()
        expired = jar is False
        return {
            "account": self.id,
            "email": getattr(self.account, "email", None),
            "label": getattr(self.account, "label", None) or "firefox",
            "started": started,
            "ready": started or (self.start_error is None and not expired),
            "signed_out": self.signed_out or expired,
            "authentication": self.authentication,
            "profile": str(self.account.cookie_file.parent) if self.account else None,
            "detail": self.start_error
            or ("No unexpired TikTok Ads login in this profile - sign in again." if expired else None),
        }

    @staticmethod
    def _startup_guidance(exc: Exception) -> str:
        message = str(exc)
        lowered = message.lower()
        if "already running" in lowered or ("profile" in lowered and "lock" in lowered):
            return (
                "The TikTok Ads browser profile is locked by another process. "
                "Another copy of this gateway is probably already running against "
                "the same TIKTOK_ADS_PROFILE_DIR - stop it, or point this one at a "
                "different profile directory."
            )
        return f"Could not start the TikTok Ads browser: {message}"

    async def _probe(self) -> None:
        page = await self.context.new_page()
        try:
            await self._goto_home(page)
        finally:
            await self._close_page(page)

    async def _goto_home(self, page: Page) -> None:
        """Load the composer and clear both first-load overlays.

        `networkidle` never fires on this page (background polling never
        stops), so readiness is `domcontentloaded` plus a short settle, the
        same reasoning as Qwen's heavy bundle.
        """
        if not await has_ads_session(page.context):
            raise SignedOutError(
                "TikTok Ads has no live session in this profile (no unexpired "
                "sessionid_ads cookie). Sign in to TikTok for Business again in "
                "Settings → Gateway; the wrapper picks it up on its own."
            )
        try:
            await page.goto(CREATE_URL, wait_until="commit", timeout=self.timeout_ms)
            await page.wait_for_load_state("domcontentloaded", timeout=self.timeout_ms)
        except PlaywrightTimeoutError as exc:
            raise BrowserUnavailableError(
                f"{CREATE_URL} never loaded. Set TIKTOK_ADS_HEADLESS=false once to "
                "see what the page is showing."
            ) from exc
        if "login" in page.url or "passport" in page.url:
            raise SignedOutError(
                "TikTok Ads redirected to sign-in. The stored session has expired: "
                "sign in again in Firefox; the wrapper picks it up on its own."
            )
        await asyncio.sleep(4)  # the overlays render asynchronously after load
        await self._dismiss_disclaimer(page)
        await self._dismiss_tour(page)
        try:
            await page.wait_for_selector(COMPOSER, timeout=min(self.timeout_ms, 30_000))
        except PlaywrightTimeoutError as exc:
            text = ""
            with suppress(PlaywrightError, PlaywrightTimeoutError):
                text = await page.evaluate("document.body.innerText")
            if looks_signed_out(text):
                # The session ended without a redirect: /create renders the
                # marketing page in place (nova, 2026-10-17, every account).
                raise SignedOutError(
                    "TikTok Ads shows its signed-out landing page (\"Log in with "
                    "your TikTok for Business account\"). Sign in again in "
                    "Settings → Gateway; the wrapper picks it up on its own."
                ) from exc
            raise BrowserUnavailableError(
                f"The composer ({COMPOSER}) never appeared after clearing both "
                "overlays. TikTok may have changed the page; set "
                "TIKTOK_ADS_HEADLESS=false once to see what it is showing."
            ) from exc

    async def _dismiss_disclaimer(self, page: Page) -> None:
        """Clear the AI-disclaimer modal, if shown.

        Its Accept button does nothing until the terms text is scrolled to
        the bottom - nothing in the DOM marks it disabled, this was found by
        trial. Matched by exact text, since the modal has no stable selector
        of its own (see module docstring); the text "Accept" also appears
        twice as plain body copy, so only the `ks-button*`-tagged match is
        the real control.
        """
        modal = page.locator(DISCLAIMER_SELECTOR).first
        if await modal.count() == 0:
            return
        await page.evaluate(
            """(sel) => {
                const modal = document.querySelector(sel);
                if (!modal) return;
                modal.querySelectorAll('*').forEach((el) => {
                    if (el.scrollHeight > el.clientHeight + 5 && el.clientHeight > 20) {
                        el.scrollTop = el.scrollHeight;
                    }
                });
            }""",
            DISCLAIMER_SELECTOR,
        )
        await asyncio.sleep(1)
        box = await page.evaluate(
            """() => {
                const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                let n;
                while ((n = walker.nextNode())) {
                    if (n.nodeValue.trim() !== 'Accept') continue;
                    const el = n.parentElement;
                    if (!el.tagName.toLowerCase().startsWith('ks-button')) continue;
                    const r = el.getBoundingClientRect();
                    return {x: r.x, y: r.y, w: r.width, h: r.height};
                }
                return null;
            }"""
        )
        if box is None:
            logger.warning("TikTok Ads: disclaimer modal shown but its Accept button was not found.")
            return
        await page.mouse.move(box["x"] + box["w"] / 2, box["y"] + box["h"] / 2)
        await page.mouse.down()
        await page.mouse.up()
        await asyncio.sleep(1)

    async def _dismiss_tour(self, page: Page) -> None:
        """Close the one-time driver.js product-tour popover, if shown.

        `.driver-popover-close-btn` is driver.js's own class, unhashed
        because the library is third-party - stable across TikTok's builds
        unlike everything in its own "Ks" design system.
        """
        closed = await page.evaluate(
            f"""() => {{
                const btn = document.querySelector('{TOUR_CLOSE_SELECTOR}');
                if (btn) {{ btn.click(); return true; }}
                return false;
            }}"""
        )
        if closed:
            await asyncio.sleep(1)

    # -- generation ----------------------------------------------------------
    # Proven live, end to end, 2026-10-10: a real Text to Video submission
    # (prompt "discovery: tracking navigation after submit", 5s, Video 1.5
    # Pro) rendered a real clip, downloaded and played back as a valid MP4.
    # The flow confirmed:
    #
    # 1. Submitting on /create navigates away within ~2s to a per-type
    #    results page - NOT the same page, and NOT a `<video>` appearing
    #    inline. The destination for Text to Video was
    #    `.../image-to-video?subApp=CreativeStudio/MiniApp/TextToVideo`; this
    #    is read from `page.url` after navigation rather than hardcoded, since
    #    the exact path/subApp per mode is otherwise unconfirmed.
    # 2. That page lists recent jobs as cards, each showing the exact prompt
    #    text, a model name, and either a percentage ("37% - Check back in
    #    5-10 minutes") or, once done, the rendered clip's duration and a
    #    playable `<video src>`. Progress only updates on reload - polling
    #    is a page *reload*, not a wait on the open page.
    # 3. The finished `<video src>` is TikTok's own CDN, and downloading it
    #    needs an explicit `Referer: https://ads.tiktok.com/` header -
    #    without it the CDN answers 403. `page.request.get` (not an in-page
    #    `fetch`, which the CDN's CORS policy refuses outright) with that
    #    header works.

    async def generate_video(
        self,
        prompt: str,
        *,
        mode: AdMode = "text_to_video",
        image: Path | None = None,
        template: str | None = None,
        duration: int | None = None,
    ) -> dict[str, Any]:
        """Generate one ad video via Text to Video or Image to Video and
        return `{text, videos: [{url, revised_prompt}], images}`, the same
        asset shape `wrappers.qwen.client` and `wrappers.gemini` already use
        so `storeGatewayAsset` on the TS side needs no new case.

        `showcase_product` is NOT implemented. Checked live and not found:
        the mode dropdown offers exactly three options (Text to video, Image
        to video, Reference to video - none of them Showcase Products), the
        Image tab, the "Trends"/inspiration page, and the sidebar's
        "Products" entry (a product-info catalog, not a generation tool).
        Public docs describe it as avatar-based (upload a product photo,
        pick a digital avatar, the avatar holds/tries on/showcases it) - a
        materially different flow from either mode here, not a variant of
        one. It may be region- or account-tier-gated. Raising rather than
        silently driving Reference-to-video and mislabeling the result.
        """
        if mode == "showcase_product":
            raise NotImplementedError(
                "Showcase Products was not found anywhere in this account's "
                "Creative Studio (checked the mode dropdown, the Image tab, "
                "Trends, and the Products catalog) - see this method's "
                "docstring. It may need a different account/region, or an "
                "entry point not yet found."
            )
        async with self._slots:
            page = await self._open_home()
            try:
                await self._select_mode(page, mode)
                if image is not None:
                    await self._attach_image(page, image)
                composer = page.locator(COMPOSER).first
                await self._type_prompt(page, composer, prompt)
                create_url = page.url
                await self._submit(page)
                await self._wait_for_navigation(page, create_url)
                return await self._poll_job(page, prompt)
            except PlaywrightTimeoutError as exc:
                raise BrowserUnavailableError(
                    f"The TikTok Ads composer did not behave as expected ({exc})."
                ) from exc
            finally:
                await self._close_page(page)

    async def _type_prompt(self, page: Page, composer: Locator, prompt: str) -> None:
        """Type `prompt` into the composer correctly.

        The composer's ProseMirror editor has a reproducible bug: the first
        character typed into an empty document is sometimes asynchronously
        relocated to the very *end* of the content once typing continues -
        confirmed live and repeatably ("verify..." -> "erify...v") - but
        NOT deterministically: the same code, run again, sometimes leaves it
        in place at the front instead (confirmed live - see the two
        real submissions this was found across). A real submission with
        either corruption still rendered successfully (TikTok is not strict
        about it), but the prompt is wrong, which matters for what actually
        gets generated.

        Fix: type a throwaway leading character, check which end it landed
        on, and delete it from there - rather than assuming one outcome.
        Confirmed live across 10 consecutive prompts (including
        single-character ones) with zero mismatches. `Control+Home`/
        `Control+End`, not plain `Home`/`End` - the cursor after typing
        does not reliably sit exactly at either true boundary.
        """
        sacrificial = "."
        # The AI-disclaimer modal mounts lazily and can still be absent at
        # the fixed 4s wait in `_goto_home` - dismissing again here catches
        # it before it intercepts this click. A no-op when nothing is shown
        # (`_dismiss_disclaimer`'s own `count() == 0` check).
        await self._dismiss_disclaimer(page)
        await composer.click(timeout=min(self.timeout_ms, 10_000))
        await page.keyboard.press("Control+A")
        await page.keyboard.press("Delete")
        await asyncio.sleep(0.3)
        await composer.type(sacrificial + prompt, delay=10)
        await asyncio.sleep(1)
        text = (await composer.inner_text()).strip()
        if text.endswith(sacrificial) and not text.startswith(sacrificial):
            await page.keyboard.press("Control+End")
            await asyncio.sleep(0.2)
            await page.keyboard.press("Backspace")
        elif text.startswith(sacrificial):
            await page.keyboard.press("Control+Home")
            await asyncio.sleep(0.2)
            await page.keyboard.press("Delete")
        else:
            logger.warning(f"TikTok Ads: unexpected composer text after typing: {text!r}")
        await asyncio.sleep(0.5)

    async def _wait_for_navigation(self, page: Page, create_url: str) -> None:
        """Wait for the post-submit navigation to the per-type results page,
        confirmed to happen within ~2s live. If nothing navigates, the
        submit click did not register - fail now rather than poll a page
        with no job on it for the full video timeout."""
        deadline = asyncio.get_running_loop().time() + 20
        while asyncio.get_running_loop().time() < deadline:
            if page.url != create_url:
                return
            await asyncio.sleep(1)
        raise BrowserUnavailableError(
            "Submitting did not navigate away from the composer within 20s - "
            f"the submit click on {SUBMIT_ICON} likely did not register."
        )

    async def _poll_job(self, page: Page, prompt: str) -> dict[str, Any]:
        """Poll the results page (a page *reload*, not a wait on the open
        page - progress only updates on reload, confirmed live) for the job
        card whose text contains `prompt` verbatim, until it shows a
        `<video src>`."""
        deadline = asyncio.get_running_loop().time() + self.video_timeout_ms / 1000
        marker = prompt.strip()
        while asyncio.get_running_loop().time() < deadline:
            await page.reload(wait_until="domcontentloaded", timeout=min(self.timeout_ms, 60_000))
            await asyncio.sleep(3)
            card = await self._find_job_card(page, marker)
            if card and card.get("videoSrc"):
                saved = await self._save_video(page, card["videoSrc"])
                return {"text": None, "videos": [saved] if saved else [], "images": []}
            await asyncio.sleep(15)
        raise TimeoutError(
            f"TikTok Ads did not finish rendering {marker!r} within "
            "TIKTOK_ADS_VIDEO_TIMEOUT. Its own UI estimates 5-10 minutes; "
            "raise the timeout if the account is simply slower than that."
        )

    @staticmethod
    async def _find_job_card(page: Page, marker: str) -> dict[str, Any] | None:
        """Find the job card matching `marker` (the exact submitted prompt,
        which TikTok echoes verbatim in the card) and read its video source,
        if rendering has finished.

        An unconditional ancestor walk (any fixed depth) is wrong: confirmed
        live, walking a fixed number of levels up from the prompt text
        escapes the individual card into the shared job-list container once
        there are enough older cards, and then returns a *different*,
        already-completed job's video for a card that is genuinely still at
        8% - a real correctness bug, not just a timing one. Every card ends
        with exactly one of two literal phrases ("Ads Manager" once
        finished, "Check back in 5-10 minutes." while rendering); the walk
        stops at the smallest ancestor containing exactly one such phrase,
        which is the card boundary, rather than guessing a depth.
        """
        return await page.evaluate(
            """(marker) => {
                const endMarkers = /Ads Manager|Check back in \\d+.\\d+ minutes\\./g;
                const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                let n;
                while ((n = walker.nextNode())) {
                    if (n.nodeValue.trim() !== marker) continue;
                    let card = n.parentElement;
                    let bounded = card;
                    for (let i = 0; i < 12 && card; i++) {
                        const matches = (card.innerText.match(endMarkers) || []).length;
                        if (matches > 1) break;
                        bounded = card;
                        if (matches === 1) break;
                        card = card.parentElement;
                    }
                    const video = bounded.querySelector('video');
                    return { videoSrc: video ? (video.src || video.currentSrc) : null };
                }
                return null;
            }""",
            marker,
        )

    async def _select_mode(self, page: Page, mode: AdMode) -> None:
        """Open the footer's mode dropdown (`unifiedChatboxModeSwitcher`) and
        pick the option matching `mode`. A no-op if the trigger or the option
        is not found, rather than failing the whole generation over a
        dropdown whose option set may differ from what was observed."""
        trigger = page.locator(MODE_SWITCHER).locator("button, [class*=KsButton], [class*=Button]").first
        if await trigger.count() == 0:
            logger.warning("TikTok Ads: mode switcher trigger not found; leaving the composer on its current mode.")
            return
        try:
            await trigger.click(timeout=min(self.timeout_ms, 10_000))
        except (PlaywrightTimeoutError, PlaywrightError):
            return
        label = MODE_OPTION_LABELS[mode]
        option = page.get_by_text(label, exact=True).first
        try:
            await option.wait_for(state="visible", timeout=min(self.timeout_ms, 10_000))
            await option.click()
        except (PlaywrightTimeoutError, PlaywrightError):
            logger.warning(f"TikTok Ads: mode option {label!r} not found in the dropdown; leaving it as opened.")
            with suppress(PlaywrightError):
                await page.keyboard.press("Escape")
        await asyncio.sleep(0.5)

    async def _submit(self, page: Page) -> None:
        """Click the footer's icon-only submit control
        (`ks-icon-arrow-up-small` inside `[data-chatbox-part="footer"]`,
        confirmed from a real DOM capture). Falls back to Enter in the
        composer if a future build removes the icon, rather than hanging."""
        icon = page.locator(f"{CHATBOX_FOOTER} {SUBMIT_ICON}").first
        if await icon.count():
            await icon.click(timeout=min(self.timeout_ms, 10_000))
            return
        logger.warning("TikTok Ads: submit icon not found; falling back to Enter in the composer.")
        await page.locator(COMPOSER).first.press("Enter")

    async def _attach_image(self, page: Page, image: Path) -> None:
        """Upload a source image through the composer's own Upload control.

        `aria-label="Upload"` opens a two-item dropdown ("Upload image" /
        "Select from asset library") rather than a native file chooser
        directly - confirmed live. "Upload image" must be clicked first.
        """
        upload = page.locator(UPLOAD_BUTTON).first
        try:
            await upload.click(timeout=min(self.timeout_ms, 10_000))
            option = page.get_by_text("Upload image", exact=True).first
            await option.wait_for(state="visible", timeout=min(self.timeout_ms, 10_000))
            async with page.expect_file_chooser(timeout=min(self.timeout_ms, 20_000)) as chooser_info:
                await option.click()
            chooser = await chooser_info.value
            await chooser.set_files(str(image))
        except PlaywrightTimeoutError as exc:
            raise BrowserUnavailableError(
                f"Could not attach the source image through {UPLOAD_BUTTON} - "
                "its dropdown or file chooser may have changed. Set "
                "TIKTOK_ADS_HEADLESS=false once to see what it does."
            ) from exc
        await asyncio.sleep(3)

    async def _save_video(self, page: Page, src: str) -> dict[str, str | None] | None:
        if src.startswith("blob:"):
            # A blob URL only exists inside the page's own JS context -
            # fetch its bytes from there rather than through page.request,
            # which cannot resolve it.
            data_b64 = await page.evaluate(
                """async (url) => {
                    const response = await fetch(url);
                    const buffer = await response.arrayBuffer();
                    return btoa(String.fromCharCode(...new Uint8Array(buffer)));
                }""",
                src,
            )
            data = base64.b64decode(data_b64)
        elif src.startswith("http"):
            # TikTok's ad-creative CDN answers 403 without this - confirmed
            # live. An in-page `fetch` refuses the same URL outright under
            # the CDN's CORS policy, which is why this goes through
            # `page.request` instead.
            response = await page.request.get(
                src, timeout=self.video_timeout_ms, headers={"Referer": "https://ads.tiktok.com/"}
            )
            if not response.ok:
                return None
            data = await response.body()
        else:
            return None
        name = f"{uuid.uuid4().hex}.mp4"
        (self.output_dir / name).write_bytes(data)
        return {"url": f"/files/{name}", "revised_prompt": None}

    async def capture_inspiration(self, index: int = 0) -> dict[str, Any]:
        """Open the inspiration/templates tab itself and capture the
        template card at `index` (0-based, document order: left to right,
        top to bottom in the "Ready-to-use templates" grid) - metadata only,
        never the whole tab. Backs `POST /v1/inspiration/capture`.

        Position, not identity: confirmed live, a grid card carries no name
        or id anywhere in its DOM (checked `title`/`aria-label`/every
        attribute up its ancestor chain) - the real name only appears once a
        card is opened. The operator browsing the "Browse Inspiration" noVNC
        session and this method's own browser are two separate processes
        (`DisplayManager` always launches a bare stock-Firefox subprocess,
        never Playwright) with no shared handle, so reading "whatever the
        operator is looking at" is not possible without a `DisplayManager`
        change affecting every other provider's sign-in flow too - out of
        scope here. The operator instead counts the card's position while
        browsing and passes it as `index`; since both processes load the
        same account's same page, the ordering is the same.

        Confirmed live: clicking a template card opens a "Template insights"
        panel with four labelled fields - Industry, Use cases, Description,
        Prompt (TikTok's own ready-made prompt text for that template,
        richer than the plan's original "category/hook/pacing" guess) - plus
        the example clip, already a real, playable `<video src>` right there
        in the open card (no further navigation needed to reach it).

        Returns `{category, note, clip}` matching `InspirationCapture` on
        the TS side: `note` folds every field read into one string (so the
        route's `category`/`note` shape needs no change for the extra
        fields this found), `category` is Industry, `clip` is the example
        video's URL only when one was actually found.
        """
        async with self._slots:
            page = await self._open_home_at(INSPIRATION_URL)
            try:
                cards = page.get_by_text("Create your own", exact=True)
                count = await cards.count()
                if index < 0 or index >= count:
                    raise BrowserUnavailableError(
                        f"Card index {index} is out of range - the grid currently shows {count} template(s)."
                    )
                await cards.nth(index).click(timeout=min(self.timeout_ms, 20_000), force=True)
                await asyncio.sleep(2)
                return await self._read_template_panel(page)
            finally:
                await self._close_page(page)

    async def _open_home_at(self, url: str) -> Page:
        """Like `_open_home`, but a fresh page on `url` rather than the
        composer - used by `capture_inspiration`, which has nothing to do
        with the composer at all."""
        page = await self._new_page()
        try:
            await page.goto(url, wait_until="commit", timeout=self.timeout_ms)
            await page.wait_for_load_state("domcontentloaded", timeout=self.timeout_ms)
            await asyncio.sleep(4)
            await self._dismiss_disclaimer(page)
            await self._dismiss_tour(page)
            return page
        except Exception:
            await self._close_page(page)
            raise

    async def _read_template_panel(self, page: Page) -> dict[str, Any]:
        fields = await page.evaluate(
            """() => {
                function valueAfterLabel(label) {
                    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                    let n;
                    while ((n = walker.nextNode())) {
                        if (n.nodeValue.trim() !== label) continue;
                        let node = n;
                        for (let i = 0; i < 40; i++) {
                            node = node.nextSibling || (node.parentElement && node.parentElement.nextSibling);
                            if (!node) break;
                            const text = (node.textContent || '').trim();
                            if (text && text !== label) return text;
                        }
                    }
                    return null;
                }
                const panel = Array.from(document.querySelectorAll('*')).find(
                    (el) => (el.innerText || '').includes('Template insights')
                );
                if (!panel) return null;
                // "includes" above matches a large ancestor - confirmed live,
                // it can contain a dozen unrelated grid-thumbnail videos. The
                // example clip is found by climbing from the exact "Prompt"
                // label instead, to the smallest ancestor holding exactly
                // one video - confirmed live as the panel's own two-column
                // (player + details) container, never the grid behind it.
                let video = null;
                const walker2 = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                let p;
                while ((p = walker2.nextNode())) {
                    if (p.nodeValue.trim() !== 'Prompt') continue;
                    let el = p.parentElement;
                    for (let i = 0; i < 10 && el; i++) {
                        const videos = el.querySelectorAll('video');
                        if (videos.length >= 1) { video = videos[0]; break; }
                        el = el.parentElement;
                    }
                    break;
                }
                return {
                    industry: valueAfterLabel('Industry'),
                    useCases: valueAfterLabel('Use cases'),
                    description: valueAfterLabel('Description'),
                    prompt: valueAfterLabel('Prompt'),
                    videoSrc: video ? (video.src || video.currentSrc) : null,
                };
            }"""
        )
        if fields is None:
            raise BrowserUnavailableError(
                "No 'Template insights' panel is open on this page - click a "
                "template card first."
            )
        note_parts = [
            part
            for part in (
                f"Use cases: {fields['useCases']}" if fields.get("useCases") else None,
                fields.get("description"),
                f"Prompt: {fields['prompt']}" if fields.get("prompt") else None,
            )
            if part
        ]
        clip = None
        if fields.get("videoSrc"):
            clip = await self._save_video(page, fields["videoSrc"])
        return {
            "category": fields.get("industry"),
            "note": "\n".join(note_parts) or None,
            "clip": clip,
        }

