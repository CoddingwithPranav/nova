"""The one place a wrapper opens its browser: Nova Browser.

Every account joins one running browser (`share_key`): the whole gateway's by
default, or its wrapper's under `NOVA_BROWSER_GROUPING=platform`.
`ManagedBrowser.shared_browser_key` makes the memory gate count that browser
once, and `launch_headroom` asks only for an account's room once it is running.
"""

from __future__ import annotations

import contextlib
import os
import re
from pathlib import Path
from typing import Any

from .browser import live_browsers
from .errors import NovaError

# "one": every account of every wrapper is a cookie jar in one running Nova
# Browser, loaded when needed and saved and closed when idle - the Firefox
# core is paid once for the whole gateway (operator's call, 2026-10-31).
# "platform": one browser per wrapper, so a crash takes only that platform.
GROUPING_ENV = "NOVA_BROWSER_GROUPING"
ONE_BROWSER = "nova"
ACCOUNT_HEADROOM_MB = 450  # one more account in a running browser (Flow measured ~350)
BROWSER_HEADROOM_MB = 900  # a new Nova Browser plus its first account


def share_key(wrapper: str) -> str:
    """Which running browser an account of `wrapper` joins."""
    return wrapper if os.getenv(GROUPING_ENV, "one").strip().lower() == "platform" else ONE_BROWSER


def headroom_for(wrapper: str) -> int:
    key = share_key(wrapper)
    running = any(b.platform == key and not b.closed for b in live_browsers())
    return (ACCOUNT_HEADROOM_MB if running else BROWSER_HEADROOM_MB) * 1024 * 1024


DEFAULT_LOCALE = "en-US"
#: Google wrappers that read the login from a profile they do not rotate.
REFUSE_ROTATION = frozenset({"youtube", "gemini-music"})
ROTATION_ENDPOINT = re.compile(r"^https://accounts\.google\.com/RotateCookies")


async def open_context(
    client: Any,
    wrapper: str,
    profile_dir: str | Path,
    *,
    engine: str = "firefox",
    headless: bool = True,
    locale: str | None = None,
    viewport: dict[str, int] | None = None,
    timeout_ms: int = 30_000,
    block_media: bool = True,
    env: dict[str, str] | None = None,
    gated: bool = True,
) -> Any:
    """Open `profile_dir`'s account in Nova Browser and return its context.

    The open - and only the open - takes the gateway's launch gate
    (`core.idle.browser_slot`): one browser start at a time, with room made
    for it. A wrapper's own page loads and sign-in checks run after, outside
    it: ChatGPT's probe of chatgpt.com held the gate for minutes, and every
    Flow and YouTube start queued behind it (nova, 2026-10-31). `gated=False`
    for a caller that already holds the gate.
    """
    if engine != "firefox":
        raise NovaError(f"{wrapper}: the gateway's browser is Nova Browser (Firefox); engine {engine!r} is gone")
    from core.idle import browser_slot

    from .context import launch_persistent_context

    client.browser_driver = "nova"
    gate = browser_slot(client) if gated else contextlib.nullcontext()
    async with gate:
        context = await launch_persistent_context(
            profile_dir, share=share_key(wrapper), platform=wrapper, headless=headless, viewport=viewport,
            # One locale for every wrapper: it is a browser-wide pref, so a wrapper
            # that named none got a Firefox of its own (~1 GB, 2026-10-31).
            locale=locale or DEFAULT_LOCALE, timeout_ms=timeout_ms, block_media=block_media, env=env,
            label=f"{wrapper}:{Path(profile_dir).name}",
        )
    if wrapper in REFUSE_ROTATION:
        # Google's pages rotate the login from inside the browser within seconds.
        # Playwright ran these on the profile itself, so a rotation landed in
        # the jar; Nova keeps it in its own, and the profile's older copy would
        # then be laid over it on the next launch - a superseded session, which
        # is what signs a Google account out. The one rotator is
        # `core.google_session` (Flow refuses it the same way).
        await context.route(ROTATION_ENDPOINT, _refuse)
    return context


async def _refuse(route: Any) -> None:
    await route.abort()
