"""The shared Playwright lifecycle: liveness, recovery, backoff and re-seeding.

A fake context stands in for Playwright, so these exercise the real
`ManagedBrowser` logic - the part that decides *whether* to relaunch - without a
browser. What a relaunch costs is exactly what the counters here measure.
"""

import asyncio
from typing import Any

import pytest
from core.nova_browser import Error as PlaywrightError

from core import browser_client
from core.browser_client import ManagedBrowser
from core.errors import SignedOutError


class Unavailable(RuntimeError):
    pass


class SignedOut(SignedOutError, Unavailable):
    pass


class FakePage:
    def __init__(self, context: "FakeContext") -> None:
        self.context = context
        self.closed = False
        self.handlers: list[Any] = []

    def on(self, event: str, handler: Any) -> None:
        if event == "close":
            self.handlers.append(handler)

    async def close(self) -> None:
        self.closed = True
        for handler in self.handlers:
            handler(self)


class FakeContext:
    def __init__(self) -> None:
        self.handlers: dict[str, list[Any]] = {}
        self.pages: list[FakePage] = []
        self.fail_new_page = False
        self.closed = False
        self.browser = None  # like a persistent context

    def on(self, event: str, handler: Any) -> None:
        self.handlers.setdefault(event, []).append(handler)

    async def new_page(self) -> FakePage:
        if self.fail_new_page or self.closed:
            raise PlaywrightError("Target page, context or browser has been closed")
        page = FakePage(self)
        self.pages.append(page)
        return page

    async def close(self) -> None:
        self.closed = True

    def die(self) -> None:
        """The browser went away (window closed, crash)."""
        self.closed = True
        for handler in self.handlers.get("close", []):
            handler(self)


class Fake(ManagedBrowser):
    display_name = "Fake"
    unavailable_error = Unavailable
    signed_out_error = SignedOut

    def __init__(self, **kwargs: Any) -> None:
        self._setup_lifecycle(**kwargs)
        self.launches_made = 0
        self.launch_error: Exception | None = None
        self.signed_in = True
        self.fingerprint: str | None = "session-1"
        self.contexts: list[FakeContext] = []

    async def _launch(self) -> None:
        self.launches_made += 1
        await asyncio.sleep(0)
        if self.launch_error is not None:
            raise self.launch_error
        context = FakeContext()
        self.contexts.append(context)
        self._adopt_context(context)

    async def _goto_home(self, page: Any) -> None:
        if not self.signed_in:
            raise SignedOut("Fake loaded signed out")

    def _session_fingerprint(self) -> str | None:
        return self.fingerprint


async def test_start_is_idempotent_while_the_browser_lives() -> None:
    fake = Fake()
    await fake.start()
    await fake.start()
    assert fake.launches_made == 1


async def test_a_closed_browser_is_not_mistaken_for_a_live_one() -> None:
    # Lesson 48: identity is not liveness.
    fake = Fake()
    await fake.start()
    fake.contexts[-1].die()

    assert not fake.alive()
    await fake.start()
    assert fake.launches_made == 2 and fake.alive()


async def test_a_dead_tab_relaunches_once_and_carries_on() -> None:
    fake = Fake()
    await fake.start()
    fake.contexts[-1].fail_new_page = True

    page = await fake._new_page()

    assert fake.launches_made == 2
    assert page.context is fake.contexts[-1]


async def test_concurrent_callers_share_one_relaunch() -> None:
    # The second caller to notice must use the fresh browser, not kill it.
    fake = Fake()
    await fake.start()
    fake.contexts[-1].fail_new_page = True

    pages = await asyncio.gather(*(fake._new_page() for _ in range(5)))

    assert fake.launches_made == 2
    assert {page.context for page in pages} == {fake.contexts[-1]}


async def test_a_failing_start_backs_off_instead_of_relaunching_every_poll() -> None:
    # Lesson 62: twenty health polls, one launch.
    fake = Fake()
    fake.launch_error = Unavailable("composer never appeared")

    for _ in range(20):
        report = await fake.health()

    assert fake.launches_made == 1
    assert report["ready"] is False
    assert "composer never appeared" in report["detail"]


async def test_a_briefly_locked_profile_is_waited_for_not_reported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A restart: the previous gateway's browser still holds the profile for a
    # few seconds after the new one launches.
    monkeypatch.setattr(browser_client, "LOCK_RETRY_DELAYS", (0.0, 0.0, 0.0))
    fake = Fake()
    locked = PlaywrightError("Firefox is already running, but is not responding.")
    real_launch = fake._launch

    async def launch() -> None:
        if fake.launches_made < 2:
            fake.launches_made += 1
            raise locked
        await real_launch()

    fake._launch = launch  # type: ignore[method-assign]
    await fake.start()

    assert fake.alive() and fake.start_error is None
    assert fake.launches_made == 3


async def test_a_profile_that_stays_locked_is_reported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(browser_client, "LOCK_RETRY_DELAYS", (0.0, 0.0, 0.0))
    fake = Fake()
    fake.launch_error = PlaywrightError("The profile is locked by another process")

    with pytest.raises(Unavailable):
        await fake.start()

    assert fake.launches_made == 4


async def test_other_launch_failures_are_not_retried() -> None:
    fake = Fake()
    fake.launch_error = Unavailable("composer never appeared")

    with pytest.raises(Unavailable):
        await fake.start()

    assert fake.launches_made == 1


async def test_signing_back_in_skips_the_backoff() -> None:
    fake = Fake()
    fake.launch_error = SignedOut("Fake loaded signed out")
    with pytest.raises(SignedOut):
        await fake.start()

    # Same session in Firefox: still backing off, and still signed out.
    with pytest.raises(SignedOut):
        await fake.start()
    assert fake.launches_made == 1

    # The user signs in again in Firefox: picked up on the very next request.
    fake.launch_error = None
    fake.fingerprint = "session-2"
    await fake.start()
    assert fake.launches_made == 2 and fake.alive()
    assert fake.start_error is None and not fake.signed_out


async def test_a_signed_out_start_waits_for_a_sign_in_not_the_backoff() -> None:
    fake = Fake()
    fake.launch_error = SignedOut("Fake loaded signed out")
    with pytest.raises(SignedOut):
        await fake.start()

    # Long past the ordinary backoff's cap, the same session is not relaunched.
    assert fake._retry_at - browser_client.time.monotonic() > browser_client.RETRY_MAX
    with pytest.raises(SignedOut):
        await fake.start()
    assert fake.launches_made == 1


async def test_the_backoff_grows_and_is_capped() -> None:
    fake = Fake()
    fake.launch_error = Unavailable("nope")
    delays = []
    for _ in range(8):
        fake._retry_at = 0  # let it try again
        with pytest.raises(Unavailable):
            await fake.start()
        delays.append(fake._retry_delay)

    assert delays == sorted(delays)
    assert delays[-1] == browser_client.RETRY_MAX


async def test_a_browser_that_keeps_dying_is_reported_not_relaunched_forever() -> None:
    fake = Fake()
    for _ in range(browser_client.LAUNCH_CAP):
        await fake.start()
        fake.contexts[-1].die()

    with pytest.raises(Unavailable, match="keeps closing"):
        await fake.start()
    assert fake.launches_made == browser_client.LAUNCH_CAP


async def test_a_signed_out_profile_is_reseeded_once_invisibly() -> None:
    fake = Fake()
    await fake.start()
    fake.signed_in = False

    async def sign_in_on_relaunch() -> None:
        # Relaunching installs Firefox's (still valid) session again.
        fake.signed_in = True
        await Fake._launch(fake)

    fake._launch = sign_in_on_relaunch  # type: ignore[method-assign]
    page = await fake._open_home()

    assert page.context is fake.contexts[-1]
    assert len(fake.contexts) == 2


async def test_a_genuinely_signed_out_account_is_not_reseeded_in_a_loop() -> None:
    fake = Fake()
    await fake.start()
    fake.signed_in = False

    with pytest.raises(SignedOut):
        await fake._open_home()  # re-seeds once, still signed out
    with pytest.raises(SignedOut):
        await fake._open_home()  # inside RESEED_INTERVAL: no relaunch

    assert fake.launches_made == 2
    assert fake.signed_out


async def test_tabs_per_account_are_capped() -> None:
    fake = Fake(max_concurrent=2)
    assert fake._slots._value == 2


async def test_the_deep_probe_is_rate_limited() -> None:
    fake = Fake(deep_probe_interval=600)
    await fake.start()

    for _ in range(5):
        await fake.health(deep=True)

    probes = [page for context in fake.contexts for page in context.pages]
    assert len(probes) == 1 and probes[0].closed


async def test_the_deep_probe_reports_a_signed_out_session() -> None:
    fake = Fake(deep_probe_interval=0)
    await fake.start()
    fake.signed_in = False
    fake._last_reseed = float("inf")  # no re-seed: report straight away

    report = await fake.health(deep=True)

    assert report["ready"] is False
    assert report["signed_out"] is True


async def test_the_deep_probe_steps_aside_for_busy_slots() -> None:
    fake = Fake(max_concurrent=1, deep_probe_interval=0)
    await fake.start()
    async with fake._slots:
        await fake.health(deep=True)

    assert not [page for context in fake.contexts for page in context.pages]


async def test_a_raw_playwright_error_becomes_the_wrappers_own_503() -> None:
    fake = Fake()
    await fake.start()
    error = fake._translate(PlaywrightError("Target page, context or browser has been closed"))

    assert isinstance(error, Unavailable)
    # The text survives: it is what the pool reads to decide on a retry.
    assert "has been closed" in str(error)
    assert not fake.alive()


class Marker:
    def __init__(self, page: "SettlingPage") -> None:
        self.page = page

    async def count(self) -> int:
        return 1 if self.page.showing() else 0

    @property
    def first(self) -> "Marker":
        return self

    async def is_visible(self) -> bool:
        return self.page.showing()


class SettlingPage:
    """A page that shows a "Log in" button for `for_seconds`, then the app."""

    def __init__(self, for_seconds: float) -> None:
        self.until = asyncio.get_running_loop().time() + for_seconds

    def showing(self) -> bool:
        return asyncio.get_running_loop().time() < self.until

    def locator(self, _selector: str) -> Marker:
        return Marker(self)


async def test_a_transitional_log_in_button_is_not_a_signed_out_account() -> None:
    # Captured live on Qwen: the button is there at load and gone ~3s later.
    page = SettlingPage(for_seconds=0.3)

    assert await ManagedBrowser._shows_signed_out(page, ("button",), settle=2) is False


async def test_a_log_in_button_that_stays_is_signed_out() -> None:
    page = SettlingPage(for_seconds=60)

    assert await ManagedBrowser._shows_signed_out(page, ("button",), settle=0.3) is True


async def test_an_idle_browser_is_closed_by_the_reaper_and_a_busy_one_is_not() -> None:
    from core import idle

    fake = Fake()
    page = await fake._new_page()
    fake.use.last_used -= 10_000
    assert fake.busy()
    assert await idle.reap([fake], ratio=0.99) == []
    assert fake.alive()

    await page.close()
    fake.use.last_used -= 10_000
    assert not fake.busy()
    assert await idle.reap([fake], ratio=0.1) == ["Fake"]
    assert not fake.alive()

    # The next request starts it again, the way a first request always has.
    await fake._new_page()
    assert fake.alive() and fake.launches_made == 2


async def test_a_browser_that_will_not_close_is_killed_within_the_bound(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> None:
    """A probe cancelled mid-launch must not leave a Firefox behind in the container."""
    monkeypatch.setattr(browser_client, "TEARDOWN_SECONDS", 0.05)
    killed: list[Any] = []
    monkeypatch.setattr(browser_client, "kill_profile_processes", lambda profile: killed.append(profile) or 1)
    client = Fake()
    client.profile_dir = tmp_path
    await client.start()

    async def hang() -> None:
        await asyncio.sleep(3600)

    client.contexts[-1].close = hang  # type: ignore[method-assign]
    await asyncio.wait_for(client.close(), 1)
    assert killed == [tmp_path] and not client.alive()
