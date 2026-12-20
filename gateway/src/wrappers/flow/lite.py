"""Flow lite: the browser only submits, and only what a submit needs is loaded.

A Flow page used to stay open for the whole render - three minutes and more,
~350 MB, the grid decoding preview tiles all the while - only to watch Google's
status replies, which `direct.FlowDirect` reads over plain HTTP in half a
second. With `FLOW_LITE=true`:

* the page loads without analytics (`BLOCKED`, aborted before a byte is
  fetched). Flow's own code - reCAPTCHA included - runs untouched;
* at most `FLOW_SUBMIT_CONCURRENCY` pages are open at once, across every
  account (`submit_gate`): on one core, two Flow apps loading together are
  both slow, while a render waiting costs nothing;
* once Flow has accepted the prompt and the page has shown no refusal for
  `FLOW_LITE_GRACE` seconds, the page is closed and the clip is collected over
  HTTP (`await_media`). If HTTP never sees it, the caller falls back to the
  page and the grid, as before.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import re
from collections.abc import Awaitable, Callable
from typing import Any

from core.firefox.profiles import logger

from . import rpc
from .direct import DirectError, FlowDirect, RpcStatusError

# Hosts whose responses a submit never reads: analytics only. Blocking the
# media previews and fonts as well measured ~3 % CPU and ~40 MB on one core
# (2026-10-31) - not worth a frame picker that cannot show its uploads, so they
# load. The gain is the page closing after the submit.
BLOCKED = (
    re.compile(r"^https://www\.google-analytics\.com/"),
    re.compile(r"^https://www\.googletagmanager\.com/"),
    re.compile(r"^https://play\.google\.com/log"),
)

# A media item's render state at item[5][8][0] (inside its metadata): 6 while
# rendering (captured 2026-09-11), 2 while rendering (2026-10-31, a 10 s Omni
# clip from its first poll), 3 done. Any other state goes to the page.
RENDERING = 6
RENDERING_STATES = frozenset({2, RENDERING})
DONE = 3
# The media read's third argument picks the variant it answers with: [1] the
# thumbnail (lh3), [2] the clip itself (flow-content.google/video/...), tried
# against a finished 10 s clip on 2026-10-31.
VARIANT = {"image": [1], "video": [2]}
POLL_SECONDS = 5.0
MAX_READ_FAILURES = 6  # consecutive refused reads before HTTP gives up to the page
READ_TIMEOUT = 45.0  # one media read, whatever the HTTP client is doing
RECONNECT_AFTER = 2  # refused reads in a row before the login is read again
HEARTBEAT_SECONDS = 60.0

_gate: asyncio.Semaphore | None = None
_gate_size = 0


async def _abort(route: Any) -> None:
    await route.abort()


async def install_blocks(context: Any) -> None:
    for pattern in BLOCKED:
        await context.route(pattern, _abort)


def submit_gate(size: int) -> asyncio.Semaphore:
    """The one semaphore every account's submit takes (one process, one loop)."""
    global _gate, _gate_size
    size = max(1, size)
    if _gate is None or _gate_size != size:
        _gate, _gate_size = asyncio.Semaphore(size), size
    return _gate


class GateHold:
    """A held slot of the submit gate, released at most once."""

    def __init__(self, gate: asyncio.Semaphore) -> None:
        self._gate = gate
        self._held = False

    async def acquire(self) -> GateHold:
        await self._gate.acquire()
        self._held = True
        return self

    def release(self) -> None:
        if self._held:
            self._held = False
            self._gate.release()


def media_status(value: Any, media_id: str) -> int | None:
    """The render state Flow reports for `media_id` in any reply that names it."""
    stack = [value]
    while stack:
        node = stack.pop()
        if not isinstance(node, list):
            continue
        if node and node[0] == media_id and len(node) > 5 and isinstance(node[5], list):
            meta = node[5]
            if len(meta) > 8 and isinstance(meta[8], list) and meta[8] and isinstance(meta[8][0], int):
                return meta[8][0]
        stack.extend(node)
    return None


# gRPC NOT_FOUND, answered for a media id this wait had already seen rendering.
NOT_FOUND = 5


class MediaDroppedError(RuntimeError):
    """Flow accepted a generation, then removed it: its reads answer NOT_FOUND.

    Seen live (2026-11-07, Omni 1.2, a scene with a thrown helmet): no tile,
    no failure notice, and the account's balance unchanged - Flow refused the
    render after taking it. Waiting for a tile that will never appear held the
    account for the job's whole deadline.
    """


async def await_media(direct: FlowDirect, media_id: str, *, want: str, deadline: float,
                      poll: float = POLL_SECONDS,
                      reconnect: Callable[[], Awaitable[FlowDirect]] | None = None) -> str | None:
    """The `want` URL of `media_id` once Flow has it, or None to fall back to the page.

    Polls the same media read the page's own grid makes (`as29s`). None when
    the deadline passes, when reads keep being refused, or when Flow says the
    render is done but names no URL of that kind - the page can still find it.

    `reconnect` builds a reader on the login as it is now: the session keeper
    rotates an account's Google login while a render waits, and a reader left
    on the superseded copy was refused, quietly, for the rest of the render
    (nova, 2026-10-31). Every read is bounded, and the wait says it is alive.
    """
    loop = asyncio.get_running_loop()
    failures = 0
    gone = 0
    last: int | None = None
    started = loop.time()
    beat = started + HEARTBEAT_SECONDS
    try:
        while loop.time() < deadline:
            if loop.time() >= beat:
                logger.info(f"Flow lite: media {media_id} still {last} after {loop.time() - started:.0f}s.")
                beat = loop.time() + HEARTBEAT_SECONDS
            try:
                value = await asyncio.wait_for(
                    direct.call("as29s", [media_id, None, VARIANT.get(want, [1])]), READ_TIMEOUT)
                failures = 0
            except (DirectError, TimeoutError) as exc:
                failures += 1
                # Only once it has been seen: a fresh id can be unknown for a beat.
                if last is not None and isinstance(exc, RpcStatusError) and exc.code == NOT_FOUND:
                    gone += 1
                    if gone >= MAX_READ_FAILURES:
                        raise MediaDroppedError(
                            f"Flow accepted media {media_id}, then removed it without a word (its reads answer "
                            "NOT_FOUND) and charged no credits - most often its content filter refusing the "
                            "prompt. Rewrite the prompt."
                        ) from exc
                else:
                    gone = 0
                logger.info(f"Flow lite: media read refused ({failures}/{MAX_READ_FAILURES}): "
                            f"{type(exc).__name__}: {str(exc)[:200]}")
                if failures >= MAX_READ_FAILURES:
                    logger.warning(f"Flow lite: media {media_id} unreadable over HTTP; using the page.")
                    return None
                if reconnect is not None and failures % RECONNECT_AFTER == 0:
                    with contextlib.suppress(Exception):
                        fresh = await reconnect()
                        await direct.aclose()
                        direct = fresh
                await asyncio.sleep(poll)
                continue
            url = rpc.media_urls(json.dumps(value)).get(media_id, {}).get(want)
            if url:
                return url
            status = media_status(value, media_id)
            if status != last:
                logger.info(f"Flow lite: media {media_id} state {status}.")
                last = status
            if status is not None and status not in RENDERING_STATES and status != DONE:
                # Not a state seen yet: keep it for the record, and let the page say what it is.
                logger.warning(f"Flow lite: media {media_id} in unknown state {status}: {json.dumps(value)[:600]}")
                return None
            if status == DONE:
                logger.warning(f"Flow lite: media {media_id} done with no {want} URL: {json.dumps(value)[:600]}")
                return None
            await asyncio.sleep(poll)
        return None
    finally:
        await direct.aclose()


async def credits(direct: FlowDirect) -> int | None:
    with contextlib.suppress(DirectError):
        return await direct.credits()
    return None
