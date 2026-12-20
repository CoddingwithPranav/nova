"""Answer a slow generation without dying at a public gateway's proxy timeout.

`/v1/generate` and `/v1/music` block until Gemini finishes, which this wrapper
deliberately allows to take minutes (`GEMINI_REQUEST_TIMEOUT` /
`GEMINI_WATCHDOG_TIMEOUT`). A gateway sitting in front of this process - a
Cloudflare Tunnel, in this deployment - commonly enforces its own read timeout
(Cloudflare fixes this at 120s on Free/Pro/Business plans, and it is not
configurable from this end) with no way for this process to detect or raise
it. A generation that outlives that window used to die as an opaque 524 with
no information at all, on every account alike, since the cause has nothing to
do with which account served the request.

The fix mirrors `gateway.openai.routes._stream`'s SSE ping, which
already solves the identical problem for chat completions: once a call has
run past a short grace period, keep the connection alive with heartbeat bytes
- which reset a proxy's read-timeout clock - until the real result is ready,
then send it. Every call that finishes within the grace period (which is
every currently-tested path: ordinary generation, and every fast failure)
is completely unaffected and keeps its normal status code and body.
"""

import asyncio
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any, TypeVar

from fastapi.responses import JSONResponse, Response, StreamingResponse

T = TypeVar("T")

# gemini_webapi's own wording for a generation that outlived its recovery
# window. It reads like a network fault, which sends the reader looking in
# entirely the wrong place: the usual cause is simply a long generation - a
# full-length music track - running past the watchdog.
RECOVERY_TIMEOUT_MARKER = "recovery timed out"

HEARTBEAT = b" "


def recovery_timeout_detail(exc: Exception) -> str | None:
    """An actionable message for a generation that outran the watchdog.

    `None` for anything else, which the caller reports as a plain upstream 502.
    """
    if RECOVERY_TIMEOUT_MARKER not in str(exc):
        return None
    return (
        "Gemini was still generating when the wrapper stopped waiting for it. "
        "Long generations - a full-length music track especially - can outlast "
        "the watchdog: raise GEMINI_WATCHDOG_TIMEOUT (and GEMINI_REQUEST_TIMEOUT "
        "above it) and try again. The track may also have finished in the Gemini "
        f"web app. Upstream said: {exc}"
    )


def _error_detail(exc: Exception) -> str:
    if isinstance(exc, TimeoutError):
        return str(exc) or "Gemini did not finish in time."
    return recovery_timeout_detail(exc) or str(exc)


async def respond_past_proxy_timeout(
    op: Callable[[], Awaitable[T]],
    serialize: Callable[[T], dict[str, Any]],
    *,
    grace: float,
    interval: float,
) -> Response:
    """Run `op()`, streaming heartbeats if it outlives `grace` seconds.

    A result or failure inside the grace period is returned/raised exactly as
    a plain `await op()` would - callers rely on this to keep every existing
    status-code mapping (FastAPI's registered exception handlers) untouched.
    Only a call that is *still running* once the grace period elapses switches
    to a chunked response: heartbeat bytes until `op()` finishes, then the
    real body. A failure discovered this late can only be reported in-band, as
    the HTTP status line was already sent - strictly better than the 524 this
    replaces, which carried no information at all.
    """
    task = asyncio.ensure_future(op())
    try:
        result = await asyncio.wait_for(asyncio.shield(task), timeout=grace)
    except TimeoutError:
        if task.done():
            # `op()` itself raised this within the grace period - not the grace
            # period elapsing. A fast failure, same as any other: propagate it
            # so FastAPI's registered handlers map it exactly as they do today.
            raise
    else:
        return JSONResponse(content=serialize(result))

    async def body() -> AsyncIterator[bytes]:
        while not task.done():
            yield HEARTBEAT
            await asyncio.wait({task}, timeout=interval)
        try:
            yield json.dumps(serialize(task.result())).encode()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - reported in-band, see module docstring
            yield json.dumps({"error": _error_detail(exc)}).encode()

    return StreamingResponse(body(), media_type="application/json")


__all__ = ["RECOVERY_TIMEOUT_MARKER", "recovery_timeout_detail", "respond_past_proxy_timeout"]
