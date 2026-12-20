"""A virtual display for the one moment a person has to see the browser.

The gateway runs headless. When a provider demands a person - a sign-in, a
second factor, a "verify it's you", a Cloudflare challenge - the lab's
dashboard asks for a *display session*: Xvfb and x11vnc come up, a Firefox is
opened on exactly the profile that needs the person, and the dashboard shows
it through VNC until the operator presses Finish or the session expires. Then
the browser is shut down cleanly (which is what flushes its cookies), the
display goes away again, and the gateway is headless as before.

One session at a time, on purpose: one display, one profile lock, one thing
for the operator to look at. Which profile - the *source* one the wrappers
read cookies from, or a provider's *runtime* one where a Cloudflare clearance
lives - is the caller's decision (`gateway.admin.sessions`); this
module only knows how to show a Firefox and take it down again. Which
Firefox is always the stock build (`FIREFOX_BINARY`), for either profile:
Google refuses to sign in to Playwright's patched one, and Cloudflare would not
let a person through in it either - a ChatGPT challenge opened there could never
be cleared (nova, 2026-09-29). A clearance is bound to the user agent that
earned it, so the headless Playwright browsers present the stock one
(`stock_user_agent`) instead.

Every process is started through `spawn`, so tests hand in a fake.
"""

from __future__ import annotations

import asyncio
import os
import secrets
import signal
import socket
import subprocess
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from gemini_webapi import logger

from core.firefox.crash_state import clear_crash_state
from core.firefox.warmup import SHUTDOWN_GRACE, firefox_binary
from core.oauth_capture import OAuthCapture

DISPLAY_ENV = "GATEWAY_DISPLAY"
VNC_PORT_ENV = "GATEWAY_VNC_PORT"
DEFAULT_DISPLAY = ":99"
DEFAULT_VNC_PORT = 5900
# Wide, because the dashboard shows it across the whole screen (operator,
# 2026-10-18): a 16:10 framebuffer left bars down both sides of a wide one.
SCREEN_WIDTH, SCREEN_HEIGHT = 1920, 1080
SCREEN = f"{SCREEN_WIDTH}x{SCREEN_HEIGHT}x24"

TTL_SECONDS = 15 * 60
MAX_TTL_SECONDS = 60 * 60
# How long Xvfb / x11vnc may take to answer before the session is abandoned.
BOOT_TIMEOUT = 15.0

# Written into a *source* profile before its first headed launch. Firefox
# would otherwise open its first-run tour, ask to be the default browser and
# offer to restore a crashed session - none of which is the sign-in page.
FIRST_RUN_PREFS = """\
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.aboutwelcome.enabled", false);
user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
user_pref("browser.sessionstore.resume_from_crash", false);
user_pref("browser.tabs.warnOnClose", false);
user_pref("app.update.enabled", false);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
"""

Spawn = Callable[..., subprocess.Popen[bytes]]


class DisplayError(RuntimeError):
    """A session could not be opened, with a message safe to show."""


class DisplayBusyError(DisplayError):
    """A session is already open."""


@dataclass
class DisplaySession:
    id: str
    token: str
    provider: str
    account: str
    email: str | None
    target: str  # "source" | "runtime"
    profile_dir: Path
    url: str
    started_at: float
    expires_at: float
    process: subprocess.Popen[bytes] | None = None
    # Run once the browser is down, whatever ended the session.
    on_close: Callable[[], Awaitable[None]] | None = None
    finished: bool = False
    viewers: int = 0
    extensions: int = field(default=0)
    # Set for a session opened to catch an OAuth redirect; see `OAuthCapture`.
    capture: OAuthCapture | None = None

    def describe(self, *, now: float | None = None) -> dict[str, Any]:
        now = time.time() if now is None else now
        return {
            "id": self.id,
            "provider": self.provider,
            "account": self.account,
            "email": self.email,
            "target": self.target,
            "url": self.url,
            "started_at": self.started_at,
            "expires_at": self.expires_at,
            "seconds_left": max(0, int(self.expires_at - now)),
            "browser_alive": self.process is not None and self.process.poll() is None,
            "viewers": self.viewers,
            # Null for an ordinary sign-in; the raw redirect URL once Google
            # has sent one to the listener beside this browser.
            "captured_callback": self.capture.captured if self.capture is not None else None,
            "capture_bound": self.capture.bound if self.capture is not None else False,
        }


def _default_spawn(command: list[str], **kwargs: Any) -> subprocess.Popen[bytes]:
    return subprocess.Popen(
        command,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        **kwargs,
    )


def _port_open(port: int) -> bool:
    with socket.socket() as probe:
        probe.settimeout(0.5)
        return probe.connect_ex(("127.0.0.1", port)) == 0


# A browser that has not left in five seconds is not going to: a Firefox
# stuck on a dialog ignores SIGTERM, and Finish used to sit on "Closing…" for
# the warm-up's twenty seconds and then outlive the API's own timeout. The
# profile lock is what matters, and a killed Firefox's jar is read from disk
# on the next open either way.
BROWSER_GRACE = 5.0


def _signal_group(process: subprocess.Popen[bytes], sig: int) -> None:
    """Signal the whole process group, falling back to the one pid.

    `_default_spawn` passes `start_new_session=True`, which makes every
    browser the leader of its own group — and then teardown signalled the
    leader alone. Firefox's content and GPU children normally follow their
    parent out, but a launcher that forks rather than execs (a distro shell
    wrapper, a snap) leaves the real browser running with the leader already
    reaped: `poll()` reads 0, the reaper calls the session closed, and a live
    Firefox still holds the profile lock so every later open is a 409.
    """
    try:
        os.killpg(os.getpgid(process.pid), sig)
    except (ProcessLookupError, PermissionError, OSError, AttributeError):
        # No group, gone already, or a stand-in without a pid: the one
        # process is still worth signalling.
        try:
            process.send_signal(sig)
        except (ProcessLookupError, OSError, AttributeError):
            pass


def _shut_down(process: subprocess.Popen[bytes] | None, grace: float = SHUTDOWN_GRACE) -> None:
    if process is None or process.poll() is not None:
        return
    _signal_group(process, signal.SIGTERM)
    try:
        process.wait(timeout=grace)
    except subprocess.TimeoutExpired:
        logger.warning("A display process did not exit; killing it.")
        _signal_group(process, signal.SIGKILL)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass


_BACKGROUND: dict[str, subprocess.Popen[bytes]] = {}


def ensure_background_display(display: str, size: str = "1600x1000x24") -> None:
    """An always-on Xvfb for headed generation browsers, started once.

    Separate from the admin sign-in display (`DEFAULT_DISPLAY`): that one comes
    and goes with a person's session, and a render must not lose its screen
    when they press Finish. Off unless `FLOW_HEADED_DISPLAY` names one.
    """
    running = _BACKGROUND.get(display)
    if running is not None and running.poll() is None:
        return
    number = display.lstrip(":")
    if Path(f"/tmp/.X11-unix/X{number}").exists():
        return  # someone already serves it (a restart adopts it)
    _BACKGROUND[display] = subprocess.Popen(
        ["Xvfb", display, "-screen", "0", size, "-nolisten", "tcp"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    time.sleep(0.5)


class DisplayManager:
    """Owns the one virtual display and the one session shown on it."""

    def __init__(
        self,
        *,
        display: str | None = None,
        vnc_port: int | None = None,
        spawn: Spawn | None = None,
        ttl: float = TTL_SECONDS,
        max_ttl: float = MAX_TTL_SECONDS,
        boot_timeout: float = BOOT_TIMEOUT,
        port_open: Callable[[int], bool] = _port_open,
        reap_interval: float = 2.0,
    ) -> None:
        self.display = display or os.getenv(DISPLAY_ENV) or DEFAULT_DISPLAY
        self.vnc_port = vnc_port or int(os.getenv(VNC_PORT_ENV) or DEFAULT_VNC_PORT)
        self.spawn = spawn or _default_spawn
        self.ttl = ttl
        self.max_ttl = max_ttl
        self.boot_timeout = boot_timeout
        self._port_open = port_open
        self.reap_interval = reap_interval
        self.current: DisplaySession | None = None
        self._xvfb: subprocess.Popen[bytes] | None = None
        self._vnc: subprocess.Popen[bytes] | None = None
        self._lock = asyncio.Lock()
        self._reaper: asyncio.Task[None] | None = None

    # -- the display -------------------------------------------------------

    def _x_socket(self) -> Path:
        return Path("/tmp/.X11-unix") / f"X{self.display.lstrip(':')}"

    async def _wait_until(self, ready: Callable[[], bool], what: str) -> None:
        deadline = time.monotonic() + self.boot_timeout
        while not ready():
            if time.monotonic() > deadline:
                raise DisplayError(f"{what} did not come up within {self.boot_timeout:.0f}s")
            await asyncio.sleep(0.2)

    async def _display_up(self) -> None:
        if self._xvfb is None or self._xvfb.poll() is not None:
            try:
                self._xvfb = self.spawn(
                    ["Xvfb", self.display, "-screen", "0", SCREEN, "-nolisten", "tcp", "-ac"]
                )
            except OSError as exc:
                raise DisplayError(f"Xvfb is not installed or could not start: {exc}") from exc
            await self._wait_until(
                lambda: self._x_socket().exists() or self._xvfb is None or self._xvfb.poll() is not None,
                "The virtual display",
            )
            if self._xvfb.poll() is not None:
                # An Xvfb this manager did not start already holds the number:
                # the gateway restarts itself after a new account is signed
                # in, and the one it left behind outlives it. The screen is up
                # either way, which is all the browser needs — raising here
                # made every open after such a restart a 503.
                if self._x_socket().exists():
                    logger.info(f"A display is already on {self.display}; using it rather than starting a second.")
                    self._xvfb = None
                else:
                    raise DisplayError("Xvfb exited at once; is another display using the same number?")
        if self._vnc is None or self._vnc.poll() is not None:
            try:
                self._vnc = self.spawn(
                    [
                        "x11vnc",
                        "-display", self.display,
                        "-localhost",
                        "-rfbport", str(self.vnc_port),
                        "-nopw",
                        "-shared",
                        "-forever",
                        "-noxdamage",
                        "-quiet",
                    ],
                    env={**os.environ, "DISPLAY": self.display},
                )
            except OSError as exc:
                raise DisplayError(f"x11vnc is not installed or could not start: {exc}") from exc
            await self._wait_until(lambda: self._port_open(self.vnc_port), "The VNC server")

    def _display_down(self) -> None:
        _shut_down(self._vnc)
        _shut_down(self._xvfb)
        self._vnc = None
        # Only forget what is actually down. Dropping a live handle is how an
        # orphan came to hold `:99` with nothing tracking it.
        if self._xvfb is None or self._xvfb.poll() is not None:
            self._xvfb = None

    # -- sessions ----------------------------------------------------------

    async def open(
        self,
        *,
        provider: str,
        account: str,
        target: str,
        profile_dir: Path,
        url: str,
        on_close: Callable[[], Awaitable[None]] | None = None,
        email: str | None = None,
        capture_oauth: bool = False,
    ) -> DisplaySession:
        """Show `profile_dir` in a Firefox on the display, opened on `url`.

        With `capture_oauth`, a listener binds the OAuth callback port beside
        the browser for the life of the session and keeps the redirect URL
        Google sends it — the only way to catch one on a deployed lab, where
        the fixed `localhost` redirect can be caught on no other machine.
        """
        async with self._lock:
            if self.current is not None and not self.current.finished:
                raise DisplayBusyError(
                    f"A sign-in for {self.current.provider}/{self.current.account} is already open; "
                    "finish it first."
                )
            profile_dir = profile_dir.expanduser().resolve()
            profile_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            if target == "source" and not (profile_dir / "user.js").exists():
                (profile_dir / "user.js").write_text(FIRST_RUN_PREFS, encoding="utf-8")
            # A start that crashed (a deploy killed it) would open on the
            # Safe Mode dialog instead of the sign-in page.
            clear_crash_state(profile_dir, switch_prompt_off=target == "source")
            # Always a stock Firefox, whichever profile: neither Google's
            # sign-in nor Cloudflare's challenge lets a person through in
            # Playwright's build. The headless browsers present this one's UA.
            binary = firefox_binary()
            if binary is None:
                raise DisplayError("No Firefox binary: set FIREFOX_BINARY or install firefox.")
            await self._display_up()
            now = time.time()
            session = DisplaySession(
                id=secrets.token_hex(8),
                token=secrets.token_urlsafe(32),
                provider=provider,
                account=account,
                email=email,
                target=target,
                profile_dir=profile_dir,
                url=url,
                started_at=now,
                expires_at=now + self.ttl,
                on_close=on_close,
                capture=OAuthCapture() if capture_oauth else None,
            )
            # Before the browser: a consent page that redirects faster than
            # the bind would otherwise find nothing listening.
            if session.capture is not None:
                await session.capture.start()
            # Firefox reads MOZ_HEADLESS as a flag, not a boolean: set to
            # anything - "0" included - it starts headless, and the display
            # shows a black screen with no window on it. Found live.
            env = {name: value for name, value in os.environ.items() if name != "MOZ_HEADLESS"}
            env["DISPLAY"] = self.display
            try:
                session.process = self.spawn(
                    # Sized to the display, so the whole screen is the page.
                    [
                        binary,
                        "--profile", str(profile_dir),
                        "--no-remote",
                        # Every profile here was last opened by Playwright's
                        # newer Firefox; the stock ESR that opens it now is
                        # older, and Firefox's downgrade protection would
                        # otherwise stop on "Create New Profile / Quit". Only
                        # cookies matter in these profiles - nothing to protect.
                        "--allow-downgrade",
                        "--width", str(SCREEN_WIDTH), "--height", str(SCREEN_HEIGHT),
                        "--new-window", url,
                    ],
                    env=env,
                    cwd=str(profile_dir),
                )
            except OSError as exc:
                self._display_down()
                raise DisplayError(f"Could not launch Firefox: {exc}") from exc
            self.current = session
            if self._reaper is None or self._reaper.done():
                self._reaper = asyncio.create_task(self._reap(), name="display-reaper")
            logger.info(f"Display session {session.id}: {provider}/{account} ({target}) on {profile_dir}")
            return session

    def get(self, session_id: str, *, token: str | None = None) -> DisplaySession:
        session = self.current
        if session is None or session.id != session_id or session.finished:
            raise KeyError(session_id)
        if token is not None and not secrets.compare_digest(token, session.token):
            raise PermissionError(session_id)
        return session

    def extend(self, session_id: str) -> DisplaySession:
        session = self.get(session_id)
        cap = session.started_at + self.max_ttl
        session.expires_at = min(cap, max(session.expires_at, time.time()) + self.ttl)
        session.extensions += 1
        return session

    async def finish(self, session_id: str) -> DisplaySession:
        """Close the browser cleanly, take the display down, run `on_close`."""
        session = self.get(session_id)
        return await self._close(session)

    async def _close(self, session: DisplaySession) -> DisplaySession:
        async with self._lock:
            if session.finished:
                return session
            session.finished = True
            if session.capture is not None:
                await session.capture.stop()
            await asyncio.to_thread(_shut_down, session.process, BROWSER_GRACE)
            self._display_down()
            if self.current is session:
                self.current = None
        if session.on_close is not None:
            try:
                await session.on_close()
            except Exception as exc:  # noqa: BLE001 - the session is over either way
                logger.warning(f"Display session {session.id} close hook failed: {exc}")
        logger.info(f"Display session {session.id} finished")
        return session

    async def _reap(self) -> None:
        """End the session when it expires or its browser is closed by the user."""
        while True:
            await asyncio.sleep(self.reap_interval)
            session = self.current
            if session is None or session.finished:
                return
            expired = time.time() >= session.expires_at
            gone = session.process is not None and session.process.poll() is not None
            if expired or gone:
                logger.info(
                    f"Display session {session.id} {'expired' if expired else 'browser closed'}"
                )
                await self._close(session)
                return

    async def close(self) -> None:
        if self._reaper is not None:
            self._reaper.cancel()
        if self.current is not None and not self.current.finished:
            await self._close(self.current)
        self._display_down()
