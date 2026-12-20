"""Open the user's real Firefox on a provider's page so its session refreshes.

Every wrapper here reads its credential out of `cookies.sqlite`, but those values
only stay fresh while Firefox is *running* with the site loaded: Google rotates
`__Secure-1PSIDTS` from the live tab, Cloudflare re-issues Perchance's
`cf_clearance`, and `labs.google` renews Flow's NextAuth token. With Firefox
closed the file goes stale, and re-reading a stale file on a backoff - which is
all the session managers used to do - can never recover. Something has to make
the browser visit the site again, so this module does.

This is the only place that launches a browser, as `profiles.py` is the only
place that reads one. Two rules it must not break:

* Open the **user's own profile**, never a wrapper's persistent Playwright
  profile (`flow_profile/`, `chatgpt_profile/`, ...). The gateway holds a lock on
  those and a second process on one fails hard.
* Never raise, and never block for long on a host with no display. The suite is
  expected to start degraded and say why, not crash or hang.

Refreshing a session must not steal the desktop, so the default mode is
invisible. When no Firefox holds the profile - the usual case, and the one that
actually breaks the wrappers - the page is loaded in a **headless** Firefox on
that same profile: the cookies land on disk with no window at all, and the
instance is shut down again as soon as the refresh is read, so it never blocks
the user from starting their own browser. Only when a Firefox is already running
(so the profile is locked and headless is impossible) does this fall back to
`firefox --new-tab`, which adds a tab to the browser the user already has open.
Set `FIREFOX_AUTO_OPEN_MODE=window` to always use the visible browser, which is
what you want when the provider is going to ask you to sign in by hand.
"""

import asyncio
import os
import shutil
import signal
import subprocess
import threading
import time
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path

from core.idle import launch_headroom_bytes, memory_free_bytes

from .crash_state import clear_crash_state
from .profiles import (
    PROFILE_DIR_ENV,
    discover_firefox_profiles,
    logger,
    profile_names,
)

AUTO_OPEN_ENV = "FIREFOX_AUTO_OPEN"
BINARY_ENV = "FIREFOX_BINARY"
TIMEOUT_ENV = "FIREFOX_AUTO_OPEN_TIMEOUT"
HEALTH_WAIT_ENV = "FIREFOX_AUTO_OPEN_HEALTH_WAIT"
COOLDOWN_ENV = "FIREFOX_AUTO_OPEN_COOLDOWN"
MODE_ENV = "FIREFOX_AUTO_OPEN_MODE"

BACKGROUND_MODE = "background"
WINDOW_MODE = "window"

# How long Firefox is given to load the page. This is a settle, not a deadline to
# prove success: providers refresh their cookies on their own cadence (Google
# rotates `__Secure-1PSIDTS` every few minutes, not on page load), so a warm-up
# that changes nothing visible has still very often fixed the session. The caller
# re-reads regardless; `ready` only lets an obvious win return early.
DEFAULT_TIMEOUT = 25.0
DEFAULT_HEALTH_WAIT = 15.0
DEFAULT_COOLDOWN = 300.0
# A cold Firefox needs a moment before it has even requested the page, so the
# first readiness probe would always miss.
COLD_START_GRACE = 3.0
POLL_INTERVAL = 3.0
# A second `firefox --new-tab` fired while a cold instance is still booting is
# refused with "already running but is not responding" and silently opens nothing.
# Four wrappers warming up at once would hit exactly that, so launches are
# serialised and a cold start is given time to claim the profile lock first.
COLD_START_SETTLE = 10.0
# How long a headless instance gets to shut down cleanly, which is also what
# flushes its cookie writes, before it is killed.
SHUTDOWN_GRACE = 20.0

_FALSY = {"0", "false", "no", "off", ""}

# Keyed by URL, so one wrapper's backoff cannot spawn a window every minute and
# so two wrappers wanting the same page do not open it twice.
_last_launch: dict[str, float] = {}
_lock = threading.Lock()
_launch_gate = asyncio.Lock()
_settle_until = 0.0


@dataclass(frozen=True)
class WarmupResult:
    """What one warm-up attempt did. Safe to embed in a health payload."""

    launched: bool
    ready: bool
    detail: str

    def as_dict(self) -> dict[str, object]:
        return {"launched": self.launched, "ready": self.ready, "detail": self.detail}


def _flag(name: str, *, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() not in _FALSY


def _seconds(name: str, default: float) -> float:
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        return max(0.0, float(raw))
    except ValueError:
        logger.warning(f"Ignoring non-numeric {name}={raw!r}; using {default}.")
        return default


def auto_open_enabled() -> bool:
    return _flag(AUTO_OPEN_ENV, default=True)


def health_wait() -> float:
    """The bounded wait a /health handler may spend, so it never hangs."""
    return _seconds(HEALTH_WAIT_ENV, DEFAULT_HEALTH_WAIT)


def background_mode() -> bool:
    """Whether to prefer an invisible refresh over raising a browser window."""
    return (os.getenv(MODE_ENV) or BACKGROUND_MODE).strip().lower() != WINDOW_MODE


def firefox_binary() -> str | None:
    """The Firefox that opens the *source* profile - a warm-up or a sign-in.

    This must be a stock build (the distribution's `firefox`/`firefox-esr`, or
    Mozilla's own tarball), never Playwright's. Google refuses to sign in to
    Playwright's patched Firefox - "This browser or app may not be secure" on
    the identifier step, every time - while the same page in a stock build,
    same container, same address, goes through. Found live on nova, 2026-09-19.
    """
    if override := os.getenv(BINARY_ENV):
        return override if Path(override).exists() else None
    return shutil.which("firefox") or shutil.which("firefox-esr")


def has_display() -> bool:
    """Whether this host has a graphical session to open a window on."""
    return bool(os.getenv("DISPLAY") or os.getenv("WAYLAND_DISPLAY"))


def _lock_is_live(profile_dir: Path) -> bool:
    """Whether a running Firefox holds this profile.

    On Linux Firefox keeps a `lock` symlink pointing at `<host>:+<pid>` while it
    runs, and a crash leaves it behind. Trusting a leftover lock is what made
    every refresh fall back to a visible `--new-tab`, so the pid is checked.
    """
    lock = profile_dir / "lock"
    if not lock.is_symlink():
        return False
    try:
        pid = int(os.readlink(lock).rsplit("+", 1)[1])
    except (OSError, IndexError, ValueError):
        return True
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _firefox_running(profile: Path | None = None) -> bool:
    """Whether a live Firefox holds `profile`, or any profile when None."""
    if profile is not None:
        return _lock_is_live(profile)
    return any(
        _lock_is_live(cookie_file.parent) for cookie_file in discover_firefox_profiles()
    )


def _profile_name(profile_dir: Path) -> str | None:
    """Resolve an explicit profile directory back to its `profiles.ini` name."""
    resolved = profile_dir.expanduser().resolve()
    for path, name in profile_names().items():
        if path.resolve() == resolved:
            return name
    return None


def _profile_args(profile: Path | None = None) -> list[str]:
    """The profile to open: the caller's, else the pinned one, else the default.

    A caller refreshing one account must name its profile. With several
    profiles a bare `firefox` stops at the profile picker and loads nothing, and
    even without the picker it refreshes the wrong account. `-P <name>` is
    preferred over `--profile <dir>` because it keeps Firefox's remoting working,
    so a running instance gains a tab instead of refusing to start a second one.
    """
    override = str(profile) if profile is not None else os.getenv(PROFILE_DIR_ENV)
    if not override:
        return []
    directory = Path(override).expanduser()
    if directory.is_file():  # a cookies.sqlite path
        directory = directory.parent
    if name := _profile_name(directory):
        return ["-P", name]
    return ["--profile", str(directory)]


def reset_cooldown(url: str | None = None) -> None:
    """Forget the last launch, so the next call refreshes immediately."""
    global _settle_until
    with _lock:
        if url is None:
            _last_launch.clear()
            _settle_until = 0.0
        else:
            _last_launch.pop(url, None)


def _claim(url: str, cooldown: float) -> float | None:
    """Reserve the right to launch `url`, or return the seconds still to wait."""
    now = time.monotonic()
    with _lock:
        previous = _last_launch.get(url)
        if previous is not None and now - previous < cooldown:
            return cooldown - (now - previous)
        _last_launch[url] = now
        return None


def _launch(
    url: str, *, headless: bool, profile: Path | None = None
) -> tuple[subprocess.Popen[bytes] | None, str | None]:
    """Start Firefox on `url`. Returns `(process, error)`; one of them is None.

    The headless process is kept so it can be shut down again once the refreshed
    cookies have been read. A visible launch is detached and forgotten - that is
    the user's own browser and it must outlive this process.
    """
    binary = firefox_binary()
    if headless:
        # A headless start would wait on the crashed-start dialog unseen.
        clear_crash_state(profile)
    # `--no-remote` keeps a headless refresh from handing its URL to some other
    # running Firefox and exiting, which would refresh a different profile.
    # `--allow-downgrade`: the stock ESR is older than the Playwright build that
    # last touched these profiles, and the refresh must not stop on a dialog.
    mode_args = ["--headless", "--no-remote", "--allow-downgrade"] if headless else ["--new-tab"]
    command = [binary, *_profile_args(profile), *mode_args, url]
    try:
        process = subprocess.Popen(
            command,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            # Detach: the gateway must not die with the browser, nor it with us.
            start_new_session=True,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return None, f"Could not launch Firefox ({binary}): {exc}"
    return process, None


def _signal_group(process: subprocess.Popen[bytes], sig: int) -> None:
    """Signal Firefox *and its content processes*.

    `start_new_session=True` makes the launch its own process group. Signalling
    only the parent left the forkserver, RDD, socket and utility children
    behind: orphaned, re-parented to the container's PID 1, and - under a PID 1
    that does not reap - zombies. About 370 refreshes' worth were found on the
    server, with two parents stuck for three hours (2026-09-27).
    """
    try:
        os.killpg(process.pid, sig)
    except (ProcessLookupError, PermissionError):
        with suppress(ProcessLookupError):
            process.send_signal(sig)


def _shut_down(process: subprocess.Popen[bytes]) -> None:
    """Stop the headless instance, so it stops holding the user's profile lock.

    SIGTERM is a clean Firefox shutdown, which is also what flushes its pending
    cookie writes; killing outright is the last resort. The whole group goes
    either way, including any child still running after the parent exits.
    """
    if process.poll() is None:
        _signal_group(process, signal.SIGTERM)
        try:
            process.wait(timeout=SHUTDOWN_GRACE)
        except subprocess.TimeoutExpired:
            logger.warning("Headless Firefox did not exit; killing it.")
    _signal_group(process, signal.SIGKILL)
    with suppress(subprocess.TimeoutExpired):
        process.wait(timeout=5)


async def warm_up(
    url: str,
    *,
    profile: Path | None = None,
    ready: Callable[[], bool] | None = None,
    wait: float | None = None,
    force: bool = False,
) -> WarmupResult:
    """Open `url` in the user's Firefox and wait for `ready()` to come true.

    `ready` is an early exit, not a verdict: it should compare against the *stale*
    credential the caller just failed with, so an obvious win (a cookie that was
    missing, or one the provider rotated straight away) returns without waiting out
    the settle. Many providers refresh on their own schedule, so `ready=False` is
    routine and callers must re-read either way - `launched` is the field that says
    whether it is worth trying again.

    `profile` is the Firefox profile directory whose session needs refreshing;
    without it the pinned or default profile is used.

    Pass `force=True` to bypass the cooldown (the manual refresh endpoint).
    """
    if not auto_open_enabled():
        return WarmupResult(False, False, f"Disabled by {AUTO_OPEN_ENV}.")
    profile_locked = _firefox_running(profile)
    if not has_display() and (not background_mode() or profile_locked):
        return WarmupResult(
            False,
            False,
            "No graphical session (DISPLAY/WAYLAND_DISPLAY unset), so a visible "
            "Firefox cannot be opened here. Sign in on a machine with a browser "
            f"and copy the profile, or set {PROFILE_DIR_ENV} to it.",
        )
    if firefox_binary() is None:
        return WarmupResult(
            False, False, f"No Firefox executable found. Set {BINARY_ENV} to its path."
        )

    cooldown = _seconds(COOLDOWN_ENV, DEFAULT_COOLDOWN)
    # Per profile as well as per URL: two accounts on the same page are two
    # different sessions, and one's refresh must not use up the other's.
    key = f"{url} {profile}" if profile is not None else url
    if not force and (remaining := _claim(key, cooldown)) is not None:
        return WarmupResult(
            False, False, f"Firefox was opened recently; waiting {remaining:.0f}s before retrying."
        )
    if force:
        _claim(key, 0.0)

    global _settle_until
    async with _launch_gate:
        # Wait out a previous launch rather than sleeping after our own, so a lone
        # warm-up pays nothing while a queued one still lets Firefox come up first.
        await asyncio.sleep(max(0.0, _settle_until - time.monotonic()))
        # Headless needs the profile to itself, so it is only an option when no
        # Firefox holds it. With one already running, a new tab in the browser the
        # user already has open is the least intrusive thing available.
        headless = background_mode() and not _firefox_running(profile)
        if not headless and not has_display():
            return WarmupResult(
                False,
                False,
                "No graphical session (DISPLAY/WAYLAND_DISPLAY unset), so a visible "
                "Firefox cannot be opened here. Sign in on a machine with a browser "
                f"and copy the profile, or set {PROFILE_DIR_ENV} to it.",
            )
        if headless and (short := _memory_short()) is not None:
            # A headless refresh is a whole Firefox beside the capped browsers,
            # and `core.idle.make_room` never sees it: two Flow renders and one
            # refresh took the gateway past its limit, restarted three times in
            # a night (nova, 2026-10-20). Optional work waits for room, and
            # gives its cooldown back so the next ask may try.
            with _lock:
                _last_launch.pop(key, None)
            return WarmupResult(False, False, short)
        where = "a headless Firefox" if headless else "Firefox"
        on = f" on profile {profile.name}" if profile is not None else ""
        logger.info(f"Loading {url} in {where}{on} to refresh the browser session.")
        process, error = _launch(url, headless=headless, profile=profile)
        if error:
            logger.warning(error)
            return WarmupResult(False, False, error)
        _settle_until = time.monotonic() + (COLD_START_SETTLE if headless else 0.5)

    deadline = wait if wait is not None else _seconds(TIMEOUT_ENV, DEFAULT_TIMEOUT)
    opened = (
        f"Loaded {url} in a background Firefox" if headless else f"Opened {url} in Firefox"
    )
    if ready is None or deadline <= 0:
        if headless and process is not None:
            # Nothing is going to tell us when it is done, so give it the cold-start
            # grace and shut it down rather than leaving the profile locked.
            await asyncio.sleep(COLD_START_GRACE)
            await asyncio.to_thread(_shut_down, process)
        return WarmupResult(True, False, f"{opened}; the refreshed session is read shortly.")

    end = time.monotonic() + deadline
    try:
        await asyncio.sleep(min(COLD_START_GRACE, deadline))
        while True:
            if await _probe(ready):
                return WarmupResult(True, True, f"Refreshed the session: {opened}.")
            if time.monotonic() >= end:
                break
            await asyncio.sleep(min(POLL_INTERVAL, max(0.0, end - time.monotonic())))
    finally:
        if headless and process is not None:
            await asyncio.to_thread(_shut_down, process)

    # A clean shutdown flushes cookie writes that were still only in Firefox's
    # write-ahead log, so the last word goes to a probe taken after it has exited.
    if headless and await _probe(ready):
        return WarmupResult(True, True, f"Refreshed the session: {opened}.")
    return WarmupResult(
        True,
        False,
        f"{opened}; the cookies did not visibly change within {deadline:.0f}s, which is "
        f"normal - the session is re-read anyway. If it stays unavailable the provider "
        f"wants a real sign-in: set {MODE_ENV}=window to get a visible browser for it.",
    )


def _memory_short() -> str | None:
    """Why a headless launch would not fit under the container's limit, or None."""
    need = launch_headroom_bytes()
    free = memory_free_bytes()
    if need <= 0 or free is None or free >= need:
        return None
    return (
        f"Skipped the session refresh: {free // 2**20} MB free of the {need // 2**20} MB "
        "a browser start needs (memory is short); the session is re-read later anyway."
    )


async def _probe(ready: Callable[[], bool]) -> bool:
    """Run a readiness check, treating a transient read failure as 'not yet'."""
    try:
        return await asyncio.to_thread(ready)
    # The probe reads the live profile while Firefox may be writing it.
    except Exception as exc:  # noqa: BLE001
        logger.debug(f"Session readiness probe failed: {exc}")
        return False
