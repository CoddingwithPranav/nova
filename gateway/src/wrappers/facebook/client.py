"""Drive Meta Business Suite in a persistent Playwright profile.

The lab's OAuth publisher (`tools/meta`) is the other door; Meta restricted
that app for burst posting in 2026-09. This one is the door a person uses:
Business Suite, signed in with the Facebook session a Firefox profile holds -
the same profile a Google account already lives in, since the operator signs
Facebook in there. Every Page the person manages is chosen by its id in the
URL (`asset_id=`), never by switching profiles.

Reads come from the GraphQL answers Business Suite's own screens fetch
(`graph.py`); actions go through its UI with `core.page_actions`, and every
write is read back before it is reported.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import re
import time
import unicodedata
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, ClassVar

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

from . import graph

COOKIE_DOMAINS = ("facebook.com",)
LOGIN_COOKIES = ("c_user", "xs")
HOME = f"{graph.BUSINESS}/latest/home"
CHECKPOINT = re.compile(r"/checkpoint/|/login|two_step_verification", re.IGNORECASE)
CHALLENGE = re.compile(r"confirm (it'?s|that it'?s) you|we suspended|your account has been locked|security check", re.IGNORECASE)


def caption_matches(written: str, expected: str, *, length: int = 40) -> bool:
    """Whether the editor holds the caption's opening, ignoring whitespace.

    Lexical drops a space typed right after a Devanagari conjunct ("जब आलू"
    read back "जबआलू" on nova, 2026-10-18) and a reel failed for it; the
    words are what the check is for, so spacing and Unicode form are not
    compared.
    """

    def squash(value: str) -> str:
        return "".join(unicodedata.normalize("NFC", value).split())

    want = squash(expected)[:length]
    return squash(written)[: len(want)] == want



def selector_safe(text: str) -> str:
    """`re.escape`, plus the "/" Playwright's selector syntax ends a pattern on."""
    return re.escape(text).replace("/", r"\/")

class BrowserUnavailableError(RuntimeError):
    """The Business Suite browser cannot serve this request right now (503)."""


class SignedOutError(CoreSignedOutError, BrowserUnavailableError):
    """The Facebook session in this profile is gone; a person has to sign in (401)."""


class SuiteStepError(RuntimeError):
    """A step of a Business Suite flow failed; `step` names it and `debug` the evidence."""

    code = "upload_rejected"

    def __init__(self, step: str, message: str, debug: list[str] | None = None) -> None:
        super().__init__(f"{step}: {message}")
        self.step = step
        self.debug = debug or []


class WrongPageError(SuiteStepError):
    code = "wrong_channel"


class NotBuiltYetError(RuntimeError):
    """A route exists so the lab's side can be built and tested, but driving
    this particular Business Suite screen has not had its live discovery pass
    yet (501) — see docs/browser-publishing.md and the YouTube wrapper's
    `NotBuiltYetError` for the same reasoning. Raised rather than guessed at:
    a selector written against documentation instead of a captured page is
    how a redesign of the Suite goes unnoticed until it silently clicks the
    wrong thing.
    """


Progress = Callable[[str], Awaitable[None] | None]


class FacebookSuiteClient(ManagedBrowser):

    nova_wrapper = "facebook"
    display_name = "Meta Business Suite"
    # Posts go out through this browser: its launch is next in line (core/idle.py).
    launch_priority = 0
    provider = "facebook-suite"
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
            raise ValueError("A Business Suite client needs an account or a profile_dir.")
        self.output_dir = output_dir.resolve()
        self.headless = headless
        self.locale = locale
        self.timeout_ms = int(timeout * 1000)
        self.upload_timeout = upload_timeout
        self.authentication = "persistent-browser-profile"
        self._setup_lifecycle(max_concurrent=1, deep_probe_interval=deep_probe_interval)

    @property
    def id(self) -> str:
        return self.account.id if self.account else "default"

    # -- lifecycle ---------------------------------------------------------

    async def _launch(self) -> None:
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        self._lease = await asyncio.to_thread(
            acquire, self.profile_dir, account_id=self.id, provider="Business Suite", setting="FACEBOOK_PROFILE_DIR"
        )
        self.output_dir.mkdir(parents=True, exist_ok=True)
        context = await open_context(
            self, "facebook", self.profile_dir,
            headless=self.headless,
            locale=self.locale,
            viewport={"width": 1440, "height": 960},
        )
        self._adopt_context(context)
        context.set_default_timeout(self.timeout_ms)
        await self._install_session()
        page = await self.context.new_page()
        try:
            await self._goto_home(page)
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
            return "The Business Suite browser profile is locked by another process (another gateway on the same FACEBOOK_PROFILE_DIR?)."
        return f"Could not start the Business Suite browser: {exc}"

    async def _install_session(self) -> None:
        if self.account is None:
            raise SignedOutError("No Firefox profile is signed in to Facebook. Sign in to Facebook in a profile, then import it.")
        cookies = await asyncio.to_thread(read_cookies, self.account.cookie_file, COOKIE_DOMAINS)
        names = {cookie["name"] for cookie in cookies}
        if not all(has_session(cookies, (name,)) for name in LOGIN_COOKIES) or not names:
            raise SignedOutError(
                f"Profile {self.account.id} holds no Facebook session (session missing). Sign in to Facebook in it again."
            )
        await self.context.add_cookies(cookies)  # type: ignore[arg-type]
        self.authentication = self.account.source

    async def _goto_home(self, page: Page) -> None:
        try:
            await self._goto(page, HOME)
        except PlaywrightTimeoutError as exc:
            raise BrowserUnavailableError(f"Business Suite did not open: {str(exc).splitlines()[0]}") from exc
        await self._refuse_unusable(page)

    async def _refuse_unusable(self, page: Page) -> None:
        if CHECKPOINT.search(page.url) or "facebook.com/login" in page.url:
            raise SignedOutError(f"Facebook sent profile {self.id} to {page.url}: the session is not authenticated. Sign in again.")
        with contextlib.suppress(PlaywrightError):
            body = await page.locator("body").inner_text(timeout=3000)
            if CHALLENGE.search(body[:4000]):
                raise SignedOutError(f"Facebook asks a person to verify profile {self.id} (session unavailable until someone does).")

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

    async def _page(self) -> Page:
        page = await self._new_page()
        page.set_default_timeout(self.timeout_ms)
        # Facebook's "Push notifications request" alertdialog arrives whenever
        # it likes and makes every control behind it inert; closing it at the
        # start of each step missed the one that came up mid-step and the bio
        # click waited out its timeout (VeggieTale, 2026-10-18). Playwright
        # runs this handler before any action whenever the dialog is showing.
        alert = page.get_by_role("alertdialog", name=re.compile(r"notification", re.IGNORECASE))

        async def dismiss(dialog: Any) -> None:
            with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                await dialog.get_by_role("button", name=re.compile(r"^(close|not now|block|ok)$", re.IGNORECASE)).first.click(timeout=5_000)

        with contextlib.suppress(PlaywrightError, AttributeError):
            await page.add_locator_handler(alert, dismiss)
        return page

    @staticmethod
    async def _goto(page: Page, url: str, *, attempts: int = 3) -> None:
        """`page.goto`, waiting out Facebook's own script navigations.

        Business Suite and Page profiles redirect by script after the first
        response; a goto that lands while one is in flight is cancelled with
        NS_BINDING_ABORTED. It failed a Reel at its first step (2026-10-19)
        and Page edits before that, so every navigation here lets the page
        settle and asks again.
        """
        for attempt in range(attempts):
            try:
                await page.goto(url, wait_until="domcontentloaded")
                return
            except PlaywrightError as exc:
                if "NS_BINDING_ABORTED" not in str(exc) or attempt == attempts - 1:
                    raise
                with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                    await page.wait_for_load_state("load", timeout=20_000)
                await page.wait_for_timeout(3000)

    async def _evidence(self, page: Page, step: str, detail: str | None = None) -> list[str]:
        return await page_actions.evidence(page, self.output_dir / "debug", f"facebook-{self.id}", step, detail)

    async def _step(self, page: Page, step: str, action: Callable[[], Awaitable[Any]]) -> Any:
        try:
            return await action()
        except (SignedOutError, SuiteStepError):
            raise
        except (PlaywrightError, PlaywrightTimeoutError, TimeoutError, AssertionError, ValueError) as exc:
            await self._refuse_unusable(page)
            raise SuiteStepError(step, (str(exc).splitlines() or [type(exc).__name__])[0][:300], await self._evidence(page, step, str(exc))) from exc

    async def _soft(self, page: Page, step: str, action: Callable[[], Awaitable[Any]], warnings: list[str]) -> None:
        try:
            await action()
        except Exception as exc:  # noqa: BLE001 - reported, never fatal
            evidence = await self._evidence(page, step, str(exc))
            warnings.append(f"{step}: {(str(exc).splitlines() or [type(exc).__name__])[0][:200]}" + (f" ({evidence[0]})" if evidence else ""))

    async def _capture(self, page: Page, urls: list[str], *, settle_ms: int = 3000, act: Callable[[], Awaitable[Any]] | None = None) -> list[dict[str, Any]]:
        """Open screens (and optionally act on the last) keeping every GraphQL answer they load."""
        captured: list[dict[str, Any]] = []
        pending: list[asyncio.Task[None]] = []

        async def keep(response: Any) -> None:
            if "/api/graphql" not in response.url:
                return
            with contextlib.suppress(Exception):
                text = await response.text()
                captured.append(
                    {
                        "friendly_name": response.request.headers.get("x-fb-friendly-name"),
                        "screen": page.url,
                        "body": text,
                    }
                )

        def on_response(response: Any) -> None:
            pending.append(asyncio.ensure_future(keep(response)))

        page.on("response", on_response)
        try:
            for url in urls:
                await self._goto(page, url)
                await self._refuse_unusable(page)
                with contextlib.suppress(PlaywrightTimeoutError):
                    await page.wait_for_load_state("networkidle", timeout=15_000)
                await page.wait_for_timeout(settle_ms)
            if act is not None:
                await act()
                await page.wait_for_timeout(settle_ms)
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
        finally:
            page.remove_listener("response", on_response)
        return captured

    def _save_raw(self, kind: str, key: str, captured: list[dict[str, Any]]) -> str:
        folder = self.output_dir / "analytics"
        folder.mkdir(parents=True, exist_ok=True)
        name = f"facebook-{kind}-{key}-{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}.json"
        (folder / name).write_text(json.dumps(captured, ensure_ascii=False))
        return f"/files/analytics/{name}"

    # -- reads -------------------------------------------------------------

    async def pages(self) -> dict[str, Any]:
        """The signed-in person and every Page they manage."""
        async with self._slots:
            page = await self._page()
            try:

                async def open_selector() -> None:
                    # The Page list loads when the scope selector opens.
                    selector = page.get_by_role("button", name=re.compile(r"select (a )?business|switch|account", re.IGNORECASE))
                    with contextlib.suppress(PlaywrightError, TimeoutError):
                        if await selector.count():
                            await page_actions.click(selector.first)

                captured = await self._capture(page, [HOME], act=open_selector)
            finally:
                await self._close_page(page)
        bodies = [entry["body"] for entry in captured]
        return {"person": graph.person_from(bodies), "pages": graph.pages_from(bodies)}

    # -- writes --------------------------------------------------------

    async def create_page(self, name: str, category: str | None) -> dict[str, Any]:
        """Create a new Page in this account and read its id back.

        Not reached from Business Suite at all: `/latest/home`'s asset
        switcher only lists existing Pages ("3 business assets", pick one),
        with no "create" entry, and Settings → Profiles is the same read-only
        list. The live control is Facebook's own classic
        `facebook.com/pages/creation/` form — Page name, an optional category
        (an autocomplete; typed text alone is not accepted, so a matching
        suggestion is picked) and an optional bio. The form never reports the
        new Page's id itself, so it is found by diffing `pages()` before and
        after.
        """
        async with self._slots:
            page = await self._page()
            try:
                before = {entry["page_id"] for entry in (await self._pages_on(page))["pages"] if entry.get("page_id")}
                await self._step(
                    page, "page creation form", lambda: self._goto(page, "https://www.facebook.com/pages/creation/")
                )
                await self._refuse_unusable(page)
                name_box = page.get_by_role("textbox", name="Page name (required)").filter(visible=True).first
                await self._step(page, "page name", lambda: page_actions.replace_text(page, name_box, name))
                warnings: list[str] = []
                if category:
                    await self._soft(page, "category", lambda: self._pick_category(page, category), warnings)
                create_button = page.get_by_role("button", name=re.compile(r"^create page$", re.IGNORECASE)).filter(visible=True).first
                await self._step(page, "create page", lambda: self._press_enabled(page, create_button))
                # Facebook lists a new Page well after the form submits — on
                # nova BuildBig and LittHam were reported missing at 4 s and
                # listed a minute later — so read the list until it appears.
                created = None
                deadline = time.monotonic() + 60
                while created is None and time.monotonic() < deadline:
                    await page.wait_for_timeout(5000)
                    after = (await self._pages_on(page))["pages"]
                    created = next((entry for entry in after if entry.get("page_id") and entry["page_id"] not in before), None)
                if created is None:
                    raise SuiteStepError("create page", "Facebook never listed a new Page after creation", await self._evidence(page, "create page"))
                return {"page_id": created["page_id"], "name": created.get("name") or name, "warnings": warnings}
            finally:
                await self._close_page(page)

    async def update_page_profile(self, page_id: str, bio: str | None, files: dict[str, Path]) -> dict[str, Any]:
        """Set a Page's bio, profile picture and cover photo.

        Business Suite has no editor for these (its home offers only "Add
        cover photo"); the Page's own profile does, once the person acts *as*
        the Page. Facebook's "Switch Now" is nothing but an `i_user` cookie
        holding the Page's profile id (mapped live, 2026-10-18), so the switch
        is that cookie, set for this job and cleared afterwards — the person's
        other jobs in this browser never see it. The controls are the profile's
        own: "Add bio" opens "Enter bio text" and "Save profile bio";
        "Profile picture actions" → "Choose profile picture" → upload;
        "Add cover photo"/"Edit cover photo" → "Upload photo". Each picture is
        confirmed with the dialog's Save, and the job fails on the step that
        did not happen, with a screenshot.
        """
        async with self._slots:
            page = await self._page()
            switched = False
            done: list[str] = []
            try:
                await self._step(page, "page profile", lambda: self._goto(page, f"https://www.facebook.com/profile.php?id={page_id}"))
                await self._refuse_unusable(page)
                # The Page id redirects to the Page's *profile* id by script; a
                # second goto fired while that redirect was still running was
                # cancelled (NS_BINDING_ABORTED) on three Pages out of four.
                # Let it land first, then read the id it landed on.
                with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                    await page.wait_for_load_state("load", timeout=30_000)
                await page.wait_for_timeout(3000)
                match = re.search(r"[?&]id=(\d+)", page.url) or re.search(r"facebook\.com/(\d+)", page.url)
                profile_id = match.group(1) if match else page_id
                await self.context.add_cookies(
                    [{"name": "i_user", "value": profile_id, "domain": ".facebook.com", "path": "/", "secure": True, "httpOnly": False, "sameSite": "None"}]
                )
                switched = True

                async def open_as_page() -> None:
                    for attempt in range(2):
                        try:
                            await self._goto(page, f"https://www.facebook.com/profile.php?id={profile_id}")
                            return
                        except PlaywrightError as exc:
                            if "NS_BINDING_ABORTED" not in str(exc) or attempt:
                                raise
                            await page.wait_for_timeout(5000)

                await self._step(page, "act as the page", open_as_page)
                picture_menu = page.get_by_role("button", name="Profile picture actions").filter(visible=True).first
                # A Page that has never had a picture offers "Add profile
                # picture" instead of the actions menu (BuildBig, 2026-10-18).
                add_picture = page.get_by_role("button", name=re.compile(r"^add profile picture", re.IGNORECASE)).filter(visible=True).first
                cover_button = page.get_by_role("button", name=re.compile(r"^(add|edit) cover photo$", re.IGNORECASE)).filter(visible=True).first

                async def as_page() -> None:
                    deadline = time.monotonic() + 90
                    while time.monotonic() < deadline:
                        await self._close_notices(page)
                        # The first visit as a new Page opens "Welcome to your
                        # new Page!", whose Use Page stays disabled while it
                        # loads — clicked then, nothing happened and the dialog
                        # sat over every control.
                        welcome = page.get_by_role("button", name=re.compile(r"^use page$", re.IGNORECASE)).filter(visible=True)
                        if await welcome.count():
                            enabled = False
                            with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                                # Short: behind an overlay the check waited the
                                # page's whole 60 s timeout (LittHam).
                                enabled = await welcome.first.is_enabled(timeout=2_000)
                            if enabled:
                                await page_actions.click(welcome.first)
                            await page.wait_for_timeout(1500)
                            continue
                        if await picture_menu.count() or await add_picture.count() or await cover_button.count():
                            return
                        await page.wait_for_timeout(1000)
                    raise AssertionError("the Page's profile never offered its edit controls — the switch to the Page did not take")

                await self._step(page, "act as the page", as_page)

                if bio is not None:
                    async def write_bio() -> None:
                        await self._close_notices(page)  # the notifications alert can arrive at any moment
                        # An established Page's Intro has "Add bio"/"Edit bio"; a brand-new
                        # one offers only the setup list's link "Add a bio — Let people
                        # know who you are…" (VeggieTale, 2026-10-18).
                        opener = page.get_by_role("button", name=re.compile(r"^(add|edit) bio$", re.IGNORECASE)).filter(visible=True)
                        if not await opener.count():
                            opener = page.get_by_role("link", name=re.compile(r"^add a bio", re.IGNORECASE)).or_(
                                page.get_by_role("button", name=re.compile(r"^add a bio", re.IGNORECASE))
                            ).filter(visible=True)
                        await page_actions.click(opener.first)
                        box = page.get_by_role("textbox", name="Enter bio text").filter(visible=True).first
                        try:
                            await box.wait_for(state="visible", timeout=10_000)
                        except PlaywrightTimeoutError:
                            # "Add a bio" can land on About -> Intro instead, where the
                            # empty bio is a placeholder button ("About you") in the
                            # Bio region that opens the same editor (VeggieTale,
                            # 2026-10-19).
                            region = page.get_by_role("region", name="Bio")
                            await page_actions.click(region.get_by_role("button").filter(visible=True).first)
                            # Its editor is labelled "Introduce yourself"; whatever the
                            # label, it is the text box inside the Bio region.
                            box = region.get_by_role("textbox").filter(visible=True).first
                            await box.wait_for(state="visible", timeout=20_000)
                        await page_actions.replace_text(page, box, bio)
                        save = page.get_by_role("button", name=re.compile(r"^save( profile bio)?$", re.IGNORECASE)).filter(visible=True).first
                        await self._press_enabled(page, save)
                        await box.wait_for(state="hidden", timeout=30_000)

                    await self._step(page, "bio", write_bio)
                    done.append("bio")

                if files.get("picture"):
                    async def set_picture() -> None:
                        await self._close_notices(page)
                        if await picture_menu.count():
                            await page_actions.click(picture_menu)
                            await page_actions.click(page.get_by_role("menuitem", name="Choose profile picture").filter(visible=True).first)
                        else:
                            await page_actions.click(add_picture)
                        upload = page.get_by_role("button", name=re.compile(r"^upload (photo|image)", re.IGNORECASE)).filter(visible=True).first
                        await upload.wait_for(state="visible", timeout=30_000)
                        async with page.expect_file_chooser(timeout=20_000) as chooser:
                            await page_actions.click(upload)
                        await (await chooser.value).set_files(str(files["picture"]))
                        await self._save_dialog(page)

                    await self._step(page, "profile picture", set_picture)
                    done.append("picture")

                if files.get("cover"):
                    async def set_cover() -> None:
                        await self._close_notices(page)
                        await page_actions.click(cover_button)
                        async with page.expect_file_chooser(timeout=20_000) as chooser:
                            await page_actions.click(page.get_by_role("menuitem", name="Upload photo").filter(visible=True).first)
                        await (await chooser.value).set_files(str(files["cover"]))
                        await self._save_dialog(page)

                    await self._step(page, "cover photo", set_cover)
                    done.append("cover")
                return {"page_id": page_id, "profile_id": profile_id, "updated": done}
            finally:
                if switched:
                    with contextlib.suppress(Exception):
                        await self.context.clear_cookies(name="i_user")
                await self._close_page(page)

    async def _save_dialog(self, page: Page, *, timeout: float = 90.0) -> None:
        """Press the Save an image upload ends on (the crop or reposition step), once it is enabled, and wait for it to go."""
        save = page.get_by_role("button", name=re.compile(r"^save( changes)?$", re.IGNORECASE)).filter(visible=True)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if await save.count() and await save.last.is_enabled():
                await page_actions.click(save.last)
                break
            await page.wait_for_timeout(1000)
        else:
            raise AssertionError("the upload never offered an enabled Save")
        gone = time.monotonic() + 60
        while time.monotonic() < gone:
            if not await save.count():
                return
            await page.wait_for_timeout(1000)
        raise AssertionError("Save was pressed but the dialog stayed open")

    async def _pick_category(self, page: Page, category: str) -> None:
        """Type into the category autocomplete and pick the matching suggestion.

        The field refuses plain typed text on its own — only a suggestion
        picked from its own dropdown sticks.
        """
        box = page.get_by_role("combobox", name="Category (required)").filter(visible=True).first
        await page_actions.click(box)
        await page.keyboard.type(category, delay=40)
        # The default suggestion list already holds common categories before
        # anything is typed, so the first match could be clicked while the list
        # was being redrawn for the typed text, and nothing was chosen: Create
        # Page stayed disabled (Rainy Lane Lofi, 2026-10-18). Let the list
        # settle, click the exact suggestion, and fall back to the keyboard.
        await page.wait_for_timeout(1500)
        # Playwright sends a pattern as `/source/flags` inside its selector, so
        # a bare "/" ends it: "Musician/band" was an InvalidSelectorError and
        # both music Pages failed to create (2026-10-18). `re.escape` leaves
        # "/" alone; escape it for the selector.
        option = page.get_by_role("option", name=re.compile(rf"^{selector_safe(category)}$", re.IGNORECASE)).filter(visible=True).first
        await option.wait_for(state="visible", timeout=8000)
        await page_actions.click(option)
        await page.wait_for_timeout(1000)
        if await box.get_attribute("aria-expanded") == "true":
            await page_actions.click(box)
            await page.keyboard.press("ArrowDown")
            await page.keyboard.press("Enter")
            await page.wait_for_timeout(1000)

    async def _press_enabled(self, page: Page, button: Any) -> None:
        """Click a button once it stops being disabled (the name/category fields enable it)."""
        deadline = time.monotonic() + 30
        while await button.is_disabled():
            if time.monotonic() > deadline:
                raise ValueError("the Create Page button stayed disabled")
            await page.wait_for_timeout(500)
        await page_actions.click(button)

    async def _pages_on(self, page: Page) -> dict[str, Any]:
        """Like `pages()`, but reusing an already-open page rather than opening a new one."""

        async def open_selector() -> None:
            selector = page.get_by_role("button", name=re.compile(r"select (a )?business|switch|account", re.IGNORECASE))
            with contextlib.suppress(PlaywrightError, TimeoutError):
                if await selector.count():
                    await page_actions.click(selector.first)

        captured = await self._capture(page, [HOME], act=open_selector)
        bodies = [entry["body"] for entry in captured]
        return {"person": graph.person_from(bodies), "pages": graph.pages_from(bodies)}

    async def discover(self, page_id: str, screen: str) -> dict[str, Any]:
        """Discovery only: a Business Suite screen's accessibility tree and its GraphQL names."""
        if not graph.PAGE_ID.match(page_id):
            raise WrongPageError("page", f"{page_id!r} is not a Page id")
        async with self._slots:
            page = await self._page()
            try:
                url = f"{graph.BUSINESS}/latest/{screen}{'&' if '?' in screen else '?'}asset_id={page_id}"
                captured = await self._capture(page, [url], settle_ms=6000)
                tree = await page.locator("body").aria_snapshot(timeout=15_000)
                await self._evidence(page, f"discover {screen[:40]}")
                return {
                    "url": page.url,
                    "aria": tree[:80_000],
                    "graphql": sorted({str(entry["friendly_name"]) for entry in captured}),
                    "raw_file": self._save_raw("discover", page_id, captured),
                }
            finally:
                await self._close_page(page)

    # -- filled in from discovery -------------------------------------------

    async def _posts(self, page: Page, page_id: str, state: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """One Content tab, opened by its own address, and the rows its query loads."""
        path = {"published": "published_posts/", "scheduled": "scheduled_posts", "drafts": "draft_posts"}[state]
        captured = await self._capture(page, [f"{graph.BUSINESS}/latest/posts/{path}?asset_id={page_id}"], settle_ms=3500)
        table = [entry for entry in captured if "Table" in str(entry["friendly_name"])]
        found = graph.posts_from([entry["body"] for entry in table])
        wanted = {"published": ("published",), "scheduled": ("scheduled",), "drafts": ("draft", "drafted")}[state]
        return [post for post in found if (post.get("stage") or "published") in wanted], captured

    async def posts(self, page_id: str, *, state: str = "published", limit: int = 25) -> list[dict[str, Any]]:
        """The Page's posts on one Content tab, newest first, with their metrics."""
        if not graph.PAGE_ID.match(page_id):
            raise WrongPageError("page", f"{page_id!r} is not a Page id")
        async with self._slots:
            page = await self._page()
            try:
                found, _ = await self._posts(page, page_id, state)
            finally:
                await self._close_page(page)
        found.sort(key=lambda post: post.get("created_at") or 0, reverse=True)
        return found[:limit]

    async def insights(self, page_id: str, *, days: int = 28) -> dict[str, Any]:
        """Every number Business Suite's Insights screens load for a Page, kept whole."""
        async with self._slots:
            page = await self._page()
            try:
                screens = [
                    f"{graph.BUSINESS}/latest/insights/results?asset_id={page_id}",
                    f"{graph.BUSINESS}/latest/insights/audience?asset_id={page_id}",
                    f"{graph.BUSINESS}/latest/insights/content?asset_id={page_id}",
                ]
                captured = await self._capture(page, screens, settle_ms=5000)
                published, more = await self._posts(page, page_id, "published")
            finally:
                await self._close_page(page)
        everything = captured + more
        bodies = [entry["body"] for entry in everything]
        totals = graph.numbers_in(
            bodies,
            ("page_follows", "followers_count", "fan_count", "reach", "views", "viewers", "net_follows", "interactions", "content_interactions", "link_clicks"),
        )
        # What the Results screen shows. Business Suite stopped loading these
        # numbers through any query the capture keeps (2026-10-18: every
        # Page's totals came back empty while the screen read "Views 2.7K"),
        # so they are read off the screen itself once its charts have drawn.
        totals = {**totals, **{key: value for key, value in (await self._results_on_screen(page_id)).items() if value is not None}}
        return {
            "page_id": page_id,
            "days": days,
            "totals": totals,
            "posts": published,
            "queries": sorted({str(entry["friendly_name"]) for entry in everything}),
            "raw_file": self._save_raw("insights", page_id, everything),
        }

    RESULTS: ClassVar[dict[str, str]] = {
        "views": "Views",
        "viewers": "Viewers",
        "content_interactions": "Content interactions",
        "link_clicks": "Link clicks",
        "visits": "Visits",
        "follows": "Follows",
    }

    async def _results_on_screen(self, page_id: str) -> dict[str, float | None]:
        """Insights → Results as the operator sees it: each metric's last-28-days value, plus the follower count on Home."""
        found: dict[str, float | None] = {}
        async with self._slots:
            page = await self._page()
            try:
                await self._goto(page, f"{graph.BUSINESS}/latest/insights/results?asset_id={page_id}")
                await self._refuse_unusable(page)
                lines: list[str] = []
                deadline = time.monotonic() + 60
                while time.monotonic() < deadline:
                    await page.wait_for_timeout(3000)
                    with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                        lines = [line.strip() for line in (await page.locator("body").inner_text(timeout=10_000)).splitlines() if line.strip()]
                    if lines.count("Export") >= 3:
                        break
                for key, label in self.RESULTS.items():
                    found[key] = results_value(lines, label)
                await self._goto(page, f"{graph.BUSINESS}/latest/home?asset_id={page_id}")
                followers = page.get_by_role("button", name=re.compile(r"^facebook followers", re.IGNORECASE)).first
                with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                    await followers.wait_for(state="visible", timeout=45_000)
                    found["followers"] = compact_number(((await followers.get_attribute("aria-label")) or (await followers.inner_text())).split()[-1])
            finally:
                await self._close_page(page)
        return found

    async def post_reel(
        self, request: dict[str, Any], video: Path, thumbnail: Path | None, progress: Progress, *, rehearse: bool = False
    ) -> dict[str, Any]:
        """Post a Reel through Business Suite's composer: Create -> Edit -> Share.

        `rehearse` walks every step and records each one's controls, then
        cancels: nothing is posted. It is how the Share step was mapped.
        """
        page_id = request["page_id"]
        async with self._slots:
            page = await self._page()
            warnings: list[str] = []
            seen: dict[str, str] = {}
            try:
                await progress("opening the composer")
                await self._goto(page, f"{graph.BUSINESS}/latest/reels_composer?asset_id={page_id}")
                await self._refuse_unusable(page)
                target = page.get_by_role("combobox", name=re.compile(r"^post to", re.IGNORECASE)).first

                async def confirm_page() -> None:
                    await target.wait_for(state="visible", timeout=60_000)

                await self._step(page, "open composer", confirm_page)
                await self._close_notices(page)

                async def add_video() -> None:
                    # The composer draws its Add Video slowly on nova; 20 s ran out
                    # before the file chooser opened (CrystalCut, 2026-10-18).
                    # "Add Video" became "Add video" (2026-10-19): CrystalCut, PawPop
                    # and SnackGroove's Reels all waited out the minute for a label
                    # that had changed case. So the control is found by what it does,
                    # not by its exact words: the add/upload video button in any case,
                    # else any button about video, else the composer's own file input,
                    # which takes the file whatever the button says.
                    button = page.get_by_role("button", name=re.compile(r"^(add|upload) videos?$", re.IGNORECASE)).or_(
                        page.get_by_role("button", name=re.compile(r"\bvideo\b", re.IGNORECASE))
                    ).first
                    try:
                        await button.wait_for(state="visible", timeout=60_000)
                    except PlaywrightTimeoutError:
                        field = page.locator('input[type="file"][accept*="video"]').or_(page.locator('input[type="file"]')).first
                        if not await field.count():
                            raise
                        await field.set_input_files(str(video))
                        return
                    async with page.expect_file_chooser(timeout=60_000) as chooser:
                        await page_actions.click(button)
                    await (await chooser.value).set_files(str(video))

                await progress("sending the file")
                await self._step(page, "add video", add_video)
                # The Reels composer has had no title box since 2026-10 (OddlyReal's
                # evidence, 2026-10-20: Description only); every post waited out the
                # page timeout looking for one and filed a warning. Filled only when
                # the composer offers it.
                title_box = page.get_by_role("textbox", name=re.compile(r"^(reel )?title", re.IGNORECASE)).first
                if request.get("title") and await title_box.count():
                    await self._soft(page, "title", lambda: page_actions.replace_text(page, title_box, request["title"]), warnings)
                if request.get("description"):
                    # "Write into the dialogue box…" became "Write in the dialogue box to
                    # include text with your post" (2026-10-19) and CrystalCut's Reel
                    # timed out on the old words. Found by what it is: the composer's
                    # text box about the dialogue box, the description or the post's text.
                    box = page.get_by_role(
                        "textbox", name=re.compile(r"dialogue box|description|text with your post|write something", re.IGNORECASE)
                    ).first
                    await self._step(page, "description", lambda: self._type_caption(page, box, request["description"]))
                for number, step in enumerate(("edit", "share"), start=1):
                    next_button = page.get_by_role("button", name="Next", exact=True).filter(visible=True).last

                    # A Next that registered late had already moved a Reel on to the
                    # Share page, and pressing for a Next that no longer existed timed
                    # out (LittleFeast, 2026-10-19). The Share page is the one with
                    # "Scheduling options"; reaching it early is not pressed for.
                    # (The progress row is not used for Edit: "Create completed" may
                    # show on the first page once the file is up.)
                    reached = page.get_by_role("heading", name="Scheduling options").filter(visible=True) if step == "share" else None

                    async def press_next(button: Any = next_button, reached: Any = reached) -> None:
                        if reached is not None and await reached.count():
                            return
                        deadline = asyncio.get_running_loop().time() + self.upload_timeout
                        while await button.is_disabled():
                            if reached is not None and await reached.count():
                                return
                            if asyncio.get_running_loop().time() > deadline:
                                raise ValueError("Next stayed disabled: the video never finished uploading")
                            await page.wait_for_timeout(2000)
                        await self._close_notices(page)
                        await page_actions.click(button)
                        await page.wait_for_timeout(2500)
                        if reached is None:
                            return
                        # The click must have landed: SnackGroove's second Next went
                        # into an "Earn with reels that use licensed music" card and the
                        # Reel stayed on Edit, then waited for a Share button that never
                        # came (2026-10-19). Confirm the Share page; else clear the
                        # notices and press again.
                        for _ in range(3):
                            for _ in range(10):
                                if await reached.count():
                                    return
                                await page.wait_for_timeout(1000)
                            await self._close_notices(page)
                            with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                                if await button.count() and not await button.is_disabled(timeout=5_000):
                                    await page_actions.click(button)
                        raise ValueError("Next did not move the Reel on to its Share page")

                    await progress(f"step {number + 1}: {step}")
                    if rehearse:
                        seen[f"before {step}"] = (await page.locator("body").aria_snapshot(timeout=15_000))[:40_000]
                    await self._step(page, f"next to {step}", press_next)
                    if step == "share":
                        break
                if rehearse:
                    seen["share"] = (await page.locator("body").aria_snapshot(timeout=15_000))[:40_000]
                    with contextlib.suppress(PlaywrightError, TimeoutError):
                        await page_actions.click(page.get_by_role("button", name="Expand advanced settings").first)
                        await page.wait_for_timeout(1500)
                        seen["advanced"] = (await page.locator("body").aria_snapshot(timeout=15_000))[:40_000]
                    with contextlib.suppress(PlaywrightError, TimeoutError):
                        await page_actions.click(page.get_by_role("button", name="Schedule", exact=True).first)
                        await page.wait_for_timeout(1500)
                        seen["schedule"] = (await page.locator("body").aria_snapshot(timeout=15_000))[:40_000]
                    await self._evidence(page, "rehearsal share step")
                    return {"rehearsed": True, "steps": seen, "warnings": warnings}
                await progress("choosing how it is shared")
                await self._share_options(page, request, warnings)
                started = int(datetime.now(UTC).timestamp()) - 120
                final = "Save" if request.get("draft") else "Schedule" if request.get("schedule_at") else "Share"
                button = page.get_by_role("button", name=re.compile(rf"^{final}$", re.IGNORECASE)).filter(visible=True).last

                async def submit() -> None:
                    deadline = asyncio.get_running_loop().time() + 300
                    while await button.is_disabled():
                        if asyncio.get_running_loop().time() > deadline:
                            raise ValueError(f"{final} stayed disabled (copyright check or upload still running)")
                        await page.wait_for_timeout(2000)

                    # Done is Business Suite's own word: a "Reel scheduled" /
                    # "shared" / "saved" dialog over the composer. Checking
                    # for the composer to close instead read a success as
                    # nothing happening, and the next way of pressing the
                    # button scheduled the reel a second time.
                    confirmation = page.get_by_role("dialog", name=re.compile(r"reel|post|draft|scheduled|shared|saved", re.IGNORECASE)).filter(
                        has_text=re.compile(r"scheduled|shared|published|saved|draft", re.IGNORECASE)
                    )

                    async def done() -> bool:
                        return await confirmation.count() > 0 or "reels_composer" not in page.url

                    await page_actions.choose_item(page, button, done)
                    with contextlib.suppress(PlaywrightError, TimeoutError):
                        await page_actions.click(confirmation.get_by_role("button", name="Done", exact=True).first)

                await progress("sharing" if final == "Share" else final.lower())
                await self._step(page, final.lower(), submit)
                await progress("checking what Business Suite recorded")
                state = "drafts" if request.get("draft") else "scheduled" if request.get("schedule_at") else "published"
                post = await self._find_new(page, page_id, state, request, started)
                if post is None:
                    raise SuiteStepError(
                        "verify", f"Business Suite does not list the reel under {state} yet", await self._evidence(page, "verify reel")
                    )
                return {"post_id": post["post_id"], "post": post, "state": state, "warnings": warnings}
            finally:
                await self._close_page(page)

    async def _share_options(self, page: Page, request: dict[str, Any], warnings: list[str]) -> None:
        """The Share step: when, and every option the composer offers (mapped 2026-10-08)."""
        if request.get("draft"):
            await self._step(page, "save as draft", lambda: page_actions.click(page.get_by_role("button", name=re.compile(r"^save as draft$", re.IGNORECASE)).first))
        elif request.get("schedule_at"):
            await self._step(page, "schedule", lambda: self._schedule(page, request["schedule_at"]))
        remix = {
            "allow": r"^remixing and original audio use",
            "audio_only": r"^use of original audio only",
            "off": r"^don.t allow",
        }.get(request.get("remix") or "")
        if remix:
            await self._soft(page, "remixing", lambda: page.get_by_role("radio", name=re.compile(remix, re.IGNORECASE)).first.check(force=True), warnings)
        if request.get("audience"):
            label = r"^public" if request["audience"] == "public" else r"^restricted"
            await self._soft(page, "audience", lambda: page.get_by_role("radio", name=re.compile(label, re.IGNORECASE)).first.check(force=True), warnings)
        switches = {
            "share_to_story": "Share to Facebook Story",
            "allow_other_pages": "Allow other Pages to post",
            "tracking": "Tracking",
            "add_poll": "Add a poll",
        }
        checkboxes = {"captions": r"^closed captions", "embeddable": r"^allow embedding"}
        if any(request.get(key) is not None for key in ("allow_other_pages", "tracking", "embeddable")):
            with contextlib.suppress(PlaywrightError, TimeoutError):
                expand = page.get_by_role("button", name="Expand advanced settings")
                if await expand.count():
                    await page_actions.click(expand.first)
                    await page.wait_for_timeout(800)
        for key, name in switches.items():
            if request.get(key) is not None:
                control = page.get_by_role("switch", name=name, exact=True).first
                await self._soft(page, key.replace("_", " "), lambda control=control, want=request[key]: page_actions.set_checked(control, want), warnings)
        for key, name in checkboxes.items():
            if request.get(key) is not None:
                control = page.get_by_role("checkbox", name=re.compile(name, re.IGNORECASE)).first
                await self._soft(page, key, lambda control=control, want=request[key]: page_actions.set_checked(control, want), warnings)
        if request.get("ai_label"):
            warnings.append(
                "ai label: Business Suite's Reels composer has no AI-info control (2026-10-08); "
                "Meta labels AI content from its own detection"
            )

    async def _schedule(self, page: Page, when: str) -> None:
        moment = datetime.fromisoformat(when).astimezone()
        await page_actions.click(page.get_by_role("button", name="Schedule", exact=True).first)
        await page.wait_for_timeout(800)
        date_box = page.get_by_role("textbox", name=re.compile(r"date picker", re.IGNORECASE)).first
        await page_actions.click(date_box)
        await page.keyboard.press("Control+A")
        await page.keyboard.type(moment.strftime("%m/%d/%Y"), delay=40)
        await page.keyboard.press("Enter")
        hour = moment.strftime("%I").lstrip("0") or "12"
        for name, value in (("hours", hour), ("minutes", moment.strftime("%M")), ("meridiem", moment.strftime("%p"))):
            spin = page.get_by_role("spinbutton", name=name, exact=True).first
            await page_actions.click(spin)
            await page.keyboard.type(value, delay=60)
        await page.wait_for_timeout(500)

    async def _find_new(
        self, page: Page, page_id: str, state: str, request: dict[str, Any], since: int
    ) -> dict[str, Any] | None:
        """The reel just made, as the Content tab lists it - by caption, made after `since`."""
        # Compared on words only: Business Suite lists the caption with its
        # emoji, line breaks and spacing reworked, and an exact substring
        # check missed a reel that had posted (LittleFeast, 2026-10-18).
        def words(text: str) -> str:
            return " ".join(re.findall(r"[\w#']+", text.lower()))

        wanted = words(request.get("description") or request.get("title") or "")[:60]
        fresh: list[dict[str, Any]] = []
        # A reel can take minutes to be listed as published on a slow host;
        # about five minutes of looking, not one.
        for _ in range(18):
            found, _captured = await self._posts(page, page_id, state)
            fresh = [post for post in found if (post.get("created_at") or 0) >= since or post.get("scheduled")]
            match = next((post for post in fresh if wanted and wanted in words(post.get("description") or "")), None)
            if match is None and fresh and not wanted:
                match = max(fresh, key=lambda post: post.get("created_at") or 0)
            if match is not None:
                return match
            await page.wait_for_timeout(15_000)
        # One new reel on the Page since this job began is this one, whatever
        # Business Suite did to its caption.
        if len(fresh) == 1:
            return fresh[0]
        return None

    @staticmethod
    async def _type_caption(page: Page, box: Any, text: str) -> None:
        """Type the caption key by key: the description box is a Lexical editor,
        which ignored the pasted insert and posted the reel with no caption."""
        await page_actions.click(box)
        await box.evaluate("(el) => el.focus()")
        await page.keyboard.press("Control+A")
        await page.keyboard.press("Delete")
        for line_number, line in enumerate(text.split("\n")):
            if line_number:
                await page.keyboard.press("Shift+Enter")
            if line:
                await page.keyboard.type(line, delay=8)
        await page.wait_for_timeout(500)
        # A hashtag or mention opens a suggestion list; leave it closed.
        await page.keyboard.press("Escape")
        written = await box.inner_text()
        if not caption_matches(written, text):
            # Key-by-key typing of a combining script (Devanagari) can lose
            # characters in Lexical; one insertText event per line carries the
            # line whole. Tried only after typing, which Lexical never ignores.
            await page.keyboard.press("Control+A")
            await page.keyboard.press("Delete")
            for line_number, line in enumerate(text.split("\n")):
                if line_number:
                    await page.keyboard.press("Shift+Enter")
                if line:
                    await page.keyboard.insert_text(line)
            await page.wait_for_timeout(500)
            await page.keyboard.press("Escape")
            written = await box.inner_text()
        if not caption_matches(written, text):
            raise ValueError(f"the caption reads {' '.join(written.split())[:60]!r}, not what was typed")

    async def _close_notices(self, page: Page) -> None:
        """Dismiss Business Suite's one-time notices: promo dialogs ("The Posts &
        stories tab is now called Content"), terms updates and tips. Only inside
        a dialog or a notice card, never a page control that happens to say Close."""
        names = re.compile(r"^(dismiss|not now|got it|close|ok)$", re.IGNORECASE)
        with contextlib.suppress(PlaywrightError, TimeoutError):
            dialogs = page.get_by_role("dialog").filter(visible=True).filter(
                has_not=page.get_by_role("heading", name=re.compile(r"^(post details|create reel)$", re.IGNORECASE))
            )
            for index in reversed(range(await dialogs.count())):
                button = dialogs.nth(index).get_by_role("button", name=names).first
                if await button.count():
                    await page_actions.click(button)
                    await page.wait_for_timeout(400)
        with contextlib.suppress(PlaywrightError, TimeoutError):
            # Facebook's own "Push notifications request" is an alertdialog
            # over the whole page: every control behind it is inert, so a new
            # Page's welcome dialog sat unclickable beneath it (BuildBig,
            # 2026-10-18).
            alerts = page.get_by_role("alertdialog", name=re.compile(r"notification", re.IGNORECASE)).filter(visible=True)
            for index in reversed(range(await alerts.count())):
                button = alerts.nth(index).get_by_role("button", name=names).first
                if await button.count():
                    await page_actions.click(button)
                    await page.wait_for_timeout(400)
        with contextlib.suppress(PlaywrightError, TimeoutError):
            # Notice cards inside the composer carry their own Close.
            cards = page.get_by_role("button", name="Close", exact=True).filter(visible=True)
            if "reels_composer" in page.url:
                for index in reversed(range(await cards.count())):
                    await page_actions.click(cards.nth(index))
                    await page.wait_for_timeout(300)

    async def delete_post(self, page_id: str, post_id: str) -> dict[str, Any]:
        """Delete a post, scheduled post or draft from the Content screen, and prove it is gone."""
        async with self._slots:
            page = await self._page()
            try:
                post: dict[str, Any] | None = None
                for state in ("published", "scheduled", "drafts"):
                    found, _ = await self._posts(page, page_id, state)
                    post = next((item for item in found if item["post_id"] == post_id), None)
                    if post is not None:
                        break
                else:
                    return {"post_id": post_id, "deleted": True, "already_gone": True}
                # Published rows name their box by id; scheduled and draft rows
                # by caption, which may be empty - so the title or caption shown
                # in the row is the other way to find it.
                label = (post.get("title") or post.get("description") or "").strip().split("\n")[0][:40]
                row = page.get_by_role("row").filter(has=page.get_by_role("checkbox", name=f"Select item with id {post_id}"))
                if not await row.count() and label:
                    row = page.get_by_role("row").filter(has_text=label)

                async def open_menu() -> None:
                    await self._close_notices(page)
                    await row.first.wait_for(state="visible", timeout=20_000)
                    item = page.get_by_role("menuitem", name=re.compile(r"^delete", re.IGNORECASE)).filter(visible=True)
                    dialog = page.get_by_role("dialog").filter(visible=True).filter(has_text=re.compile("delete", re.IGNORECASE))

                    async def listed() -> bool:
                        return await item.count() > 0

                    async def asked() -> bool:
                        return await dialog.count() > 0

                    # A draft's row pairs "Edit post" with a dropdown holding
                    # Delete; a published or scheduled row's dropdown is Boost's,
                    # and its Delete lives under Post details -> Actions.
                    if await row.first.get_by_role("button", name="Edit post", exact=True).count():
                        # A draft: select its row, then the selection's Delete.
                        select = row.first.get_by_role("button", name=re.compile(r"^select item", re.IGNORECASE)).first
                        bulk = page.get_by_role("button", name=re.compile(r"^delete", re.IGNORECASE)).filter(visible=True)

                        async def offered() -> bool:
                            return await bulk.count() > 0

                        await page_actions.choose_item(page, select, offered)
                        await page_actions.choose_item(page, bulk.first, asked)
                        return
                    details = page.get_by_text(f"ID: {post_id}", exact=True)

                    async def opened() -> bool:
                        return await details.count() > 0

                    opener = row.first.get_by_role("button").filter(has_text=re.compile(re.escape(label or post_id), re.IGNORECASE)).first
                    if not await opener.count():
                        opener = row.first.get_by_role("gridcell").nth(1)
                    await page_actions.choose_item(page, opener, opened)
                    await self._close_notices(page)
                    actions = page.get_by_role("button", name="Actions", exact=True).filter(visible=True).last
                    await page_actions.choose_item(page, actions, listed)
                    await page_actions.choose_item(page, item.first, asked)

                await self._step(page, "delete menu", open_menu)

                async def confirm() -> None:
                    dialog = page.get_by_role("dialog").filter(visible=True).filter(has_text=re.compile("delete", re.IGNORECASE)).last
                    button = dialog.get_by_role("button", name=re.compile(r"^delete", re.IGNORECASE)).last

                    async def closed() -> bool:
                        return not await dialog.is_visible()

                    await page_actions.choose_item(page, button, closed)

                await self._step(page, "confirm delete", confirm)
                for _ in range(6):
                    await page.wait_for_timeout(5000)
                    found, _ = await self._posts(page, page_id, state)
                    if not any(post["post_id"] == post_id for post in found):
                        return {"post_id": post_id, "deleted": True, "already_gone": False}
                raise SuiteStepError("verify delete", "Business Suite still lists the post", await self._evidence(page, "verify delete"))
            finally:
                await self._close_page(page)


def compact_number(text: str | None) -> float | None:
    """A Business Suite figure: "2.7K", "1,107", "12M", "0"."""
    if not text:
        return None
    match = re.fullmatch(r"([\d.,]+)\s*([KkMmBb]?)", text.strip())
    if not match:
        return None
    number = float(match.group(1).replace(",", ""))
    return number * {"": 1, "k": 1e3, "m": 1e6, "b": 1e9}[match.group(2).lower()]


def results_value(lines: list[str], label: str) -> float | None:
    """The value under a Results card: its label, then "Export", then the figure (a card with no data shows only a percentage)."""
    for index, line in enumerate(lines):
        if line != label:
            continue
        for following in lines[index + 1 : index + 6]:
            if following in ("Export", "\u200b"):
                continue
            value = compact_number(following)
            if value is not None:
                return value
            if following.endswith("%"):
                return 0.0
            break
    return None
