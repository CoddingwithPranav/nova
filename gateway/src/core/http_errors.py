"""HTTP answers for the failures every wrapper shares.

Registered by each wrapper app, so the same cause gets the same status wherever
it surfaces - and so none of them leaks out as a bare 500. The gateway's
OpenAI-compatible layer reads `code` to tell a signed-out account (which needs a
person) from everything else (which it can wait out or route around).
"""

import math

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from core.errors import PoolBusyError, RateLimitedError, SignedOutError
from core.pool import NoAccountAvailableError


def install(app: FastAPI) -> None:
    @app.exception_handler(SignedOutError)
    async def signed_out(_request: Request, exc: SignedOutError) -> JSONResponse:
        return JSONResponse(
            status_code=401, content={"detail": str(exc), "code": "signed_out"}
        )

    @app.exception_handler(PoolBusyError)
    async def busy(_request: Request, exc: PoolBusyError) -> JSONResponse:
        return JSONResponse(
            status_code=503,
            content={"detail": str(exc), "code": "busy"},
            headers={"Retry-After": str(int(exc.retry_after))},
        )

    @app.exception_handler(RateLimitedError)
    async def rate_limited(_request: Request, exc: RateLimitedError) -> JSONResponse:
        seconds = max(1, math.ceil(exc.retry_after))
        return JSONResponse(
            status_code=429,
            content={
                "detail": str(exc),
                "code": "rate_limited",
                "retry_after_seconds": seconds,
                "next_slot_at": exc.next_slot_at,
                "accounts": exc.accounts,
            },
            headers={"Retry-After": str(seconds)},
        )

    @app.exception_handler(NoAccountAvailableError)
    async def no_account(
        _request: Request, exc: NoAccountAvailableError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=503, content={"detail": str(exc), "code": "no_account"}
        )

    from core.nova_browser import Error as BrowserError

    @app.exception_handler(BrowserError)
    async def browser_failed(_request: Request, exc: BrowserError) -> JSONResponse:
        # Anything the wrapper did not translate itself. Still the browser's
        # fault rather than a bug in the request, so 503 with the real text.
        return JSONResponse(
            status_code=503,
            content={"detail": f"The browser failed: {exc}", "code": "browser"},
        )


__all__ = ["install"]
