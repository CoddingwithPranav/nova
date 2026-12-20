"""The lifecycle every persistent-Playwright wrapper shares.

ChatGPT and Qwen each drive a web app in their own persistent browser profile,
and each grew the same four bugs AGENTS.md already had lessons for:

* **Identity is not liveness** (lesson 48). `self.context is not None` stayed
  true after the browser had gone, so `start()` short-circuited forever and every
  request died on "Target page, context or browser has been closed" - as a raw
  500. Liveness here is the context's own `close` event, plus
  `browser.is_connected()` where Playwright exposes a browser (it does not for a
  persistent context).
* **`new_page()` must be able to recover** (lesson 49). A dead browser is
  relaunched once, under the start lock, and only by the first caller to notice:
  a second one finding a fresh context uses it rather than killing it.
* **Relaunches are capped** (lesson 62). A browser that will not stay up is
  reported, not restarted on every request and every health poll. Failed starts
  back off (30s doubling to 10 minutes) - except that a changed session in
  Firefox skips the wait, so signing back in there is picked up on the very next
  request instead of after the backoff.
* **Unbounded tabs.** Every concurrent request opened another tab in one
  context. `max_concurrent` caps them per account.

And one addition the OpenAI-compatible endpoint needed: a *deep* probe for the
keep-alive loop, which loads the home page in a throwaway tab at most every
`deep_probe_interval` seconds. That load is also what keeps the wrapper profile's
own cookies and Cloudflare clearance fresh between requests.

A subclass supplies the provider's facts: `_launch()` (start a browser, install
the session, probe), `_goto_home(page)` (which raises `signed_out_error` for a
signed-out page), `_startup_guidance(exc)` and `_session_fingerprint()`.
"""

import asyncio
import contextlib
import os
import signal
import time
from collections import deque
from pathlib import Path
from typing import Any

from core.nova_browser import Error as PlaywrightError

from core.errors import SignedOutError
from core.firefox.profiles import logger
from core.idle import PageUse, register
from core.lease import ProfileBusyError
from core.stamped import StampsErrors

RETRY_FIRST = 30.0
RETRY_MAX = 600.0
# A signed-out start waits for a person: a sign-in changes the session
# fingerprint and is picked up at once, so re-proving it every few minutes only
# launched a browser per profile to read the same login page. TikTok Ads walked
# twenty signed-out profiles that way on every submit, outlasting the lab's 60 s
# call, which resubmitted and walked again (nova, 2026-11-01). Finite, in case a
# page read before it drew was taken for a login page.
SIGNED_OUT_RETRY = 6 * 3600.0
# A signed-out wrapper profile is re-seeded from Firefox at most this often.
RESEED_INTERVAL = 300.0
# More launches than this inside the window means the browser will not stay up.
LAUNCH_CAP = 5
LAUNCH_WINDOW = 600.0

# How long one teardown step may take before the browser is killed instead.
TEARDOWN_SECONDS = 15.0


def kill_profile_processes(profile_dir: Any) -> int:
    """Kill every process whose command line names `profile_dir`. Returns how many.

    The last resort for a browser that would not close: Firefox is started with
    its profile path on the command line, so this finds exactly the browser
    that holds the profile and nothing else. `init: true` reaps what it leaves.
    """
    target = str(profile_dir)
    if not target:
        return 0
    killed = 0
    proc = Path("/proc")
    if not proc.is_dir():
        return 0
    for entry in proc.iterdir():
        if not entry.name.isdigit() or int(entry.name) == os.getpid():
            continue
        try:
            cmdline = (entry / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")
        except OSError:
            continue
        if target in cmdline:
            with contextlib.suppress(OSError):
                os.kill(int(entry.name), signal.SIGKILL)
                killed += 1
    return killed

# How long a page gets to replace a transitional "Log in" button with the
# signed-in app before the session is judged signed out.
LOGIN_SETTLE = 10.0
# A profile lock at launch is usually the previous gateway's browser still
# shutting down after a restart; it lets go within seconds. Waits between tries.
LOCK_RETRY_DELAYS = (2.0, 4.0, 8.0)


def _profile_locked(exc: Exception) -> bool:
    """Whether a launch failed because something else holds the profile."""
    if isinstance(exc, ProfileBusyError):
        return True
    lowered = str(exc).lower()
    return "already running" in lowered or ("profile" in lowered and "lock" in lowered)


class ManagedBrowser(StampsErrors):
    """Mixin: start, liveness, recovery, concurrency and health for one profile."""

    display_name = "browser"
    provider = "web"
    unavailable_error: type[RuntimeError] = RuntimeError
    signed_out_error: type[RuntimeError] = SignedOutError

    # -- set up by the subclass's __init__ ---------------------------------

    def _setup_lifecycle(
        self, *, max_concurrent: int = 3, deep_probe_interval: float = 600.0
    ) -> None:
        self.context: Any = None
        self.start_error: str | None = None
        self.signed_out = False
        self.deep_probe_interval = deep_probe_interval
        self.last_deep_probe: float | None = None
        self._start_lock = asyncio.Lock()
        self._max_slots = max(1, int(max_concurrent))
        self._slots = asyncio.Semaphore(self._max_slots)
        self._context_closed = False
        self._error_type: type[Exception] = self.unavailable_error
        self._retry_at = 0.0
        self._retry_delay = RETRY_FIRST
        self._failed_fingerprint: str | None = None
        self._last_reseed = float("-inf")
        self._launches: deque[float] = deque(maxlen=LAUNCH_CAP)
        self._lease: Any = None
        # Open pages and last use, for `core.idle`'s reaper.
        self.use = PageUse()
        register(self)

    # -- provider hooks ----------------------------------------------------

    async def _launch(self) -> None:  # pragma: no cover - provider supplies it
        raise NotImplementedError

    async def _goto_home(self, page: Any) -> None:  # pragma: no cover
        raise NotImplementedError

    @staticmethod
    def _startup_guidance(exc: Exception) -> str:  # pragma: no cover
        return str(exc)

    def _session_fingerprint(self) -> str | None:
        """Something that changes when the session in Firefox changes. Optional."""
        return None

    # -- liveness ----------------------------------------------------------

    def alive(self) -> bool:
        context = self.context
        if context is None or self._context_closed:
            return False
        browser = getattr(context, "browser", None)
        if browser is not None:
            try:
                return bool(browser.is_connected())
            except Exception:  # noqa: BLE001
                return False
        return True

    def running(self) -> bool:
        return self.alive()

    def busy(self) -> bool:
        """Serving a request or holding a page: never closed idle.

        Not the start lock - the reaper holds that itself while it closes.
        """
        in_flight = getattr(self._slots, "_value", self._max_slots) < self._max_slots
        return self.use.busy or in_flight

    # -- Nova Browser ------------------------------------------------------

    # The wrapper's name for `core.nova_browser.launcher`.
    nova_wrapper: str | None = None

    @property
    def shared_browser_key(self) -> str | None:
        """The running Nova Browser this wrapper's accounts share."""
        from core.nova_browser.launcher import share_key

        return share_key(self.nova_wrapper) if self.nova_wrapper else None

    def launch_headroom(self) -> int | None:
        """Memory this start needs, when it is less than a whole Firefox (see `core.idle.make_room`)."""
        from core.nova_browser.launcher import headroom_for

        return headroom_for(self.nova_wrapper) if self.nova_wrapper and self.shared_browser_key else None

    # -- warm pages --------------------------------------------------------
    #
    # Opening a window and loading a chat app was ~3.5 of a ChatGPT message's
    # ~10 CPU-seconds (gateway container, 2026-10-31). A page that answered is
    # parked instead of closed, and the next request starts from it with the
    # app's own "new chat" (`_new_chat`, per wrapper) - an in-app switch, not
    # a reload. Parked pages do not keep the client busy, so the idle reaper
    # still closes the browser around them.

    async def _new_chat(self, page: Any) -> None:
        """Bring a warm page back to an empty chat. A wrapper that cannot says so."""
        raise NotImplementedError

    async def _warm_home(self) -> Any:
        warm: list[Any] = self.__dict__.setdefault("_warm_pages", [])
        while warm:
            page = warm.pop()
            if page.is_closed() or not self.alive():
                continue
            self.use.unpark(page)
            try:
                await self._new_chat(page)
                return page
            except NotImplementedError:
                await self._close_page(page)
                break
            except Exception:  # noqa: BLE001 - whatever it shows, start clean
                await self._close_page(page)
        return await self._open_home()

    def _park(self, page: Any) -> bool:
        """Keep an answered page for the next request; False means close it."""
        warm: list[Any] = self.__dict__.setdefault("_warm_pages", [])
        if page.is_closed() or len(warm) >= self._max_slots:
            return False
        self.use.park(page)
        warm.append(page)
        return True

    def _adopt_context(self, context: Any) -> None:
        """Take a freshly launched context, and learn when it goes away."""
        self.context = context
        self._context_closed = False

        def closed(*_: Any) -> None:
            # Only for this context: a late event from a replaced one must not
            # condemn its successor.
            if self.context is context:
                self._context_closed = True

        with contextlib.suppress(Exception):
            context.on("close", closed)

    # -- starting ----------------------------------------------------------

    async def start(self) -> None:
        self.use.touch()
        if self.alive():
            return
        async with self._start_lock:
            if self.alive():
                return
            await self._launch_locked()

    async def _launch_locked(self, *, bypass_backoff: bool = False) -> None:
        now = time.monotonic()
        backing_off = not bypass_backoff and self.start_error and now < self._retry_at
        if backing_off and not await self._session_changed():
            raise self._error_type(
                    f"{self.start_error} (next attempt in {int(self._retry_at - now)}s)"
                )
        recent = [at for at in self._launches if now - at < LAUNCH_WINDOW]
        if len(recent) >= LAUNCH_CAP and not self.start_error:
            error = self.unavailable_error(
                f"The {self.display_name} browser was relaunched {len(recent)} times "
                f"in {int(LAUNCH_WINDOW / 60)} minutes and keeps closing. Something "
                "is killing it - a window closed by hand, or the machine running "
                "out of memory. It will be tried again after a pause."
            )
            self._record_failure(error, None)
            raise error
        await self._teardown()
        self._launches.append(now)
        try:
            # The gate is taken inside, around the browser open alone
            # (`nova_browser.launcher.open_context`), not around the page
            # loads and sign-in checks that follow it.
            await self._launch_waiting_for_lock()
        except asyncio.CancelledError:
            await self._teardown()
            raise
        except Exception as exc:
            await self._teardown()
            error = self._as_unavailable(exc)
            fingerprint = await asyncio.to_thread(self._safe_fingerprint)
            self._record_failure(error, fingerprint)
            raise error from exc
        self.start_error = None
        self.signed_out = False
        self._error_type = self.unavailable_error
        self._retry_delay = RETRY_FIRST
        self._retry_at = 0.0

    async def _launch_waiting_for_lock(self) -> None:
        """`_launch()`, retried while the profile is briefly held elsewhere."""
        for delay in (*LOCK_RETRY_DELAYS, None):
            try:
                await self._launch()
                return
            except Exception as exc:
                if delay is None or not _profile_locked(exc):
                    raise
                logger.info(
                    f"{self.display_name} profile is locked ({exc}); "
                    f"retrying in {delay:.0f}s."
                )
                await self._teardown()
                await asyncio.sleep(delay)

    def _record_failure(self, error: Exception, fingerprint: str | None) -> None:
        self.start_error = str(error)
        self._error_type = type(error)
        self.signed_out = isinstance(error, SignedOutError)
        self._failed_fingerprint = fingerprint
        if self.signed_out:
            self._retry_at = time.monotonic() + SIGNED_OUT_RETRY
            return
        self._retry_at = time.monotonic() + self._retry_delay
        self._retry_delay = min(RETRY_MAX, self._retry_delay * 2)

    def _safe_fingerprint(self) -> str | None:
        try:
            return self._session_fingerprint()
        except Exception:  # noqa: BLE001
            return None

    def note_source_changed(self) -> None:
        """The session in Firefox was just replaced: drop the backoff so the next
        start reads it at once, and forget the fingerprint that failed."""
        self._retry_at = 0.0
        self._retry_delay = RETRY_FIRST
        self._failed_fingerprint = None
        self.start_error = None
        self.signed_out = False

    async def _session_changed(self) -> bool:
        """Whether Firefox holds a different session than the one that failed."""
        current = await asyncio.to_thread(self._safe_fingerprint)
        return current is not None and current != self._failed_fingerprint

    def _as_unavailable(self, exc: Exception) -> Exception:
        if isinstance(exc, self.unavailable_error):
            return exc
        if isinstance(exc, ProfileBusyError):
            return self.unavailable_error(str(exc))
        if isinstance(exc, (PlaywrightError, OSError)):
            return self.unavailable_error(self._startup_guidance(exc))
        return self.unavailable_error(
            f"Could not start the {self.display_name} browser: {exc}"
        )

    async def _recover(self, seen: Any, *, reason: str) -> None:
        """Relaunch after `seen` died - unless someone already has."""
        async with self._start_lock:
            if self.context is not seen and self.alive():
                return
            logger.warning(f"{self.display_name} browser: {reason}; relaunching.")
            await self._launch_locked(bypass_backoff=True)

    async def _teardown(self) -> None:
        # Every step is bounded. A probe cancelled mid-launch (the 75 s check)
        # ran this unbounded, so "answered in 75 s" was not true and a browser
        # stuck in close stayed in the 4 GiB container; if a step does not
        # finish, whatever still holds this profile is killed outright.
        stuck = False
        context, self.context = self.context, None
        if context is not None:
            try:
                await asyncio.wait_for(context.close(), TEARDOWN_SECONDS)
            except TimeoutError:
                stuck = True
            except Exception:  # noqa: BLE001 - a dead browser has nothing to close
                pass
        if stuck:
            profile = getattr(self, "profile_dir", None)
            killed = await asyncio.to_thread(kill_profile_processes, profile) if profile is not None else 0
            logger.warning(f"{self.display_name} browser did not close in {TEARDOWN_SECONDS:.0f}s; killed {killed} process(es) on its profile.")
        lease, self._lease = self._lease, None
        if lease is not None:
            lease.release()

    async def close(self) -> None:
        await self._teardown()

    # -- pages -------------------------------------------------------------

    async def _new_page(self) -> Any:
        """A new tab, relaunching a browser that died underneath us - once."""
        await self.start()
        context = self.context
        try:
            return self.use.opened(await context.new_page())
        except PlaywrightError as exc:
            self._context_closed = True
            await self._recover(context, reason=f"opening a tab failed ({exc})")
        try:
            return self.use.opened(await self.context.new_page())
        except PlaywrightError as exc:
            self._context_closed = True
            raise self.unavailable_error(
                f"The {self.display_name} browser could not open a tab even after "
                f"a relaunch: {exc}"
            ) from exc

    async def _open_home(self) -> Any:
        """A tab on the home page, signed in - re-seeding from Firefox once if not.

        The wrapper's own profile can lose its login while Firefox keeps it (a
        cookie expiring in one and not the other). Relaunching installs Firefox's
        session again, so try that once before telling anyone they are signed
        out; the fix is then invisible to the caller.
        """
        page = await self._new_page()
        try:
            await self._goto_home(page)
            return page
        except self.signed_out_error:
            await self._close_page(page)
            if time.monotonic() - self._last_reseed < RESEED_INTERVAL:
                self.signed_out = True
                raise
            self._last_reseed = time.monotonic()
            await self._recover(self.context, reason="its session signed out")
        except BaseException:
            await self._close_page(page)
            raise
        page = await self._new_page()
        try:
            await self._goto_home(page)
        except BaseException:
            await self._close_page(page)
            raise
        return page

    @staticmethod
    async def _shows_signed_out(
        page: Any, markers: tuple[str, ...], *, settle: float = LOGIN_SETTLE
    ) -> bool:
        """Whether the page is *still* showing a sign-in control after it settles.

        Qwen renders its signed-out shell - "Log in" button and all - while its
        app is still checking the token, and swaps it for the signed-in one about
        three seconds later (captured live: button present at load, gone at +3s,
        composer there throughout). Deciding on first sight called a signed-in
        account signed out. Only a control that stays visible for `settle`
        seconds counts.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + settle
        while True:
            showing = False
            for marker in markers:
                locator = page.locator(marker)
                try:
                    if await locator.count() and await locator.first.is_visible():
                        showing = True
                        break
                except PlaywrightError:
                    continue
            if not showing or loop.time() >= deadline:
                return showing
            await asyncio.sleep(0.5)

    @staticmethod
    async def _close_page(page: Any) -> None:
        with contextlib.suppress(Exception):
            await page.close()

    def _translate(self, exc: Exception) -> Exception:
        """A raw Playwright failure as this wrapper's 503, keeping its text.

        The text matters: it is what `core.pool.is_crash` reads to decide a
        same-account retry is worth it.
        """
        if not self.alive() or "closed" in str(exc).lower():
            self._context_closed = True
        return self.unavailable_error(f"The {self.display_name} page failed: {exc}")

    # -- health ------------------------------------------------------------

    async def health(self, deep: bool = False) -> dict[str, Any]:
        if not self.alive():
            with contextlib.suppress(Exception):
                await self.start()
        elif deep:
            await self._deep_probe()
        ready = self.alive() and self.start_error is None
        return {
            "status": "ok" if ready else "unavailable",
            "ready": ready,
            "provider": self.provider,
            "authentication": getattr(self, "authentication", None),
            "signed_out": self.signed_out,
            "detail": self.start_error,
        }

    async def probe(self) -> dict[str, Any]:
        """Actually open the provider's page and say what happened.

        `_deep_probe` below is the keep-alive version of this: rate-limited, and
        it returns early when every slot is busy, because it runs off a poll and
        must never compete with real work. This one is asked for deliberately,
        so it ignores the interval — but it still refuses to fight for a busy
        client, reporting `busy` rather than queueing behind a live request.
        """
        verdict: dict[str, Any] = {
            "account": self.account.id if getattr(self, "account", None) else "default",
            "email": getattr(getattr(self, "account", None), "email", None),
        }
        if self._slots.locked():
            return {**verdict, "verdict": "busy", "detail": "every slot is serving a request"}
        # A browser this probe starts is closed again: a pass over every account
        # otherwise holds one per account at once, which took the gateway
        # container to its memory limit and made every later probe report
        # "Page crashed" — a status read breaking what it is reporting on.
        was_alive = self.alive()
        try:
            async with self._slots:
                page = await self._open_home()
                await self._close_page(page)
        except Exception as exc:  # noqa: BLE001 - a probe reports, never raises
            self.start_error = str(exc)
            self.signed_out = isinstance(exc, SignedOutError)
            return {
                **verdict,
                "verdict": "signed_out" if self.signed_out else "error",
                "detail": str(exc),
            }
        finally:
            if not was_alive:
                # Under the start lock, as the reaper closes: a request that
                # began meanwhile must not have its browser closed under it.
                with contextlib.suppress(Exception):
                    async with self._start_lock:
                        if not self.busy():
                            await self.close()
        self.start_error = None
        self.signed_out = False
        self.last_deep_probe = time.monotonic()
        return {**verdict, "verdict": "ok", "detail": None}

    async def _deep_probe(self) -> None:
        now = time.monotonic()
        if (
            self.last_deep_probe is not None
            and now - self.last_deep_probe < self.deep_probe_interval
        ):
            return
        if self._slots.locked():
            # Every slot is serving a request right now, which proves more than
            # a probe would - and a probe tab would only compete with them.
            return
        self.last_deep_probe = now
        try:
            async with self._slots:
                page = await self._open_home()
                await self._close_page(page)
        except Exception as exc:  # noqa: BLE001
            self.start_error = str(exc)
            self.signed_out = isinstance(exc, SignedOutError)
            logger.warning(f"{self.display_name} keep-alive probe failed: {exc}")
            return
        self.start_error = None
        self.signed_out = False


__all__ = ["ManagedBrowser"]
