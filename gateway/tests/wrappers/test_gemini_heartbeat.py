import asyncio
import json

import pytest
from fastapi.responses import JSONResponse, StreamingResponse

from wrappers.gemini.heartbeat import HEARTBEAT, respond_past_proxy_timeout


async def _consume(response: StreamingResponse) -> list[bytes]:
    return [chunk async for chunk in response.body_iterator]


async def test_a_fast_result_returns_a_plain_json_response() -> None:
    async def op() -> dict[str, str]:
        return {"text": "done"}

    response = await respond_past_proxy_timeout(
        op, lambda result: result, grace=1, interval=1
    )

    assert isinstance(response, JSONResponse)
    assert json.loads(bytes(response.body)) == {"text": "done"}


async def test_a_fast_failure_propagates_like_a_plain_await() -> None:
    async def op() -> dict[str, str]:
        raise ValueError("bad prompt")

    with pytest.raises(ValueError, match="bad prompt"):
        await respond_past_proxy_timeout(op, lambda result: result, grace=1, interval=1)


async def test_a_slow_result_streams_heartbeats_then_the_real_body() -> None:
    async def op() -> dict[str, str]:
        await asyncio.sleep(0.1)
        return {"text": "finally done"}

    response = await respond_past_proxy_timeout(
        op, lambda result: result, grace=0.02, interval=0.02
    )

    assert isinstance(response, StreamingResponse)
    chunks = await _consume(response)
    assert chunks[:-1] and all(chunk == HEARTBEAT for chunk in chunks[:-1])
    assert json.loads(chunks[-1]) == {"text": "finally done"}


async def test_a_late_failure_is_reported_in_band_as_an_error_body() -> None:
    async def op() -> dict[str, str]:
        await asyncio.sleep(0.1)
        raise RuntimeError("Gemini refused the tool")

    response = await respond_past_proxy_timeout(
        op, lambda result: result, grace=0.02, interval=0.02
    )

    assert isinstance(response, StreamingResponse)
    chunks = await _consume(response)
    assert json.loads(chunks[-1]) == {"error": "Gemini refused the tool"}


async def test_a_fast_timeout_error_is_not_mistaken_for_the_grace_period_elapsing() -> None:
    """A bare `TimeoutError` from `op()` itself must propagate, not stream.

    `asyncio.wait_for` raises the same `TimeoutError` type whether its own
    grace-period deadline fired or the awaited call raised one on its own -
    those two cases must not be confused.
    """

    async def op() -> dict[str, str]:
        raise TimeoutError("media download timed out")

    with pytest.raises(TimeoutError, match="media download timed out"):
        await respond_past_proxy_timeout(op, lambda result: result, grace=5, interval=1)
