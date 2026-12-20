"""OpenAI-shaped errors for the providers' chat endpoints, and how a wrapper's
answer maps onto them.

The one distinction callers need most is `signed_out` (401) against everything
else: a signed-out account needs a person, while `busy`, `blocked`, `timeout`
and `provider_unavailable` are worth retrying later. The wrapper's own detail is
always kept - it names the account and the fix (AGENTS.md rule 9).
"""

from typing import Any

from fastapi import Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

BLOCK_MARKERS = ("unusual traffic", "challeng", "captcha")


class OpenAIError(Exception):
    def __init__(
        self,
        status: int,
        message: str,
        *,
        type: str = "api_error",
        code: str | None = None,
        param: str | None = None,
        retry_after: float | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.type = type
        self.code = code
        self.param = param
        self.retry_after = retry_after

    def body(self) -> dict[str, Any]:
        # `error` is OpenAI's shape, which the SDKs read. `detail` and `code` at
        # the top level are what these routes answered before they became
        # OpenAI-compatible, kept so existing callers keep working.
        return {
            "error": {
                "message": self.message,
                "type": self.type,
                "code": self.code,
                "param": self.param,
            },
            "detail": self.message,
            "code": self.code,
        }

    def headers(self) -> dict[str, str]:
        if self.retry_after is None:
            return {}
        return {"Retry-After": str(max(1, int(self.retry_after)))}


def invalid(message: str, *, param: str | None = None, code: str | None = None) -> OpenAIError:
    return OpenAIError(400, message, type="invalid_request_error", code=code, param=param)


def from_wrapper(
    service: str, status: int, body: Any, headers: Any = None
) -> OpenAIError:
    """A wrapper's non-2xx answer as the error the caller should see."""
    detail = _detail(body)
    code = body.get("code") if isinstance(body, dict) else None
    lowered = detail.lower()
    retry_after = _retry_after(headers)

    if status == 401:
        if detail == "Invalid API key":
            # The gateway checked the caller's key and forwards the same one, so
            # this means the two were configured differently.
            return OpenAIError(
                500,
                f"The {service} wrapper refused the gateway's key. WRAPPER_API_KEY "
                "must be the same for the gateway and every wrapper.",
                code="misconfigured",
            )
        return OpenAIError(
            401,
            f"{service}: signed out. {detail}",
            type="authentication_error",
            code="signed_out",
        )
    if status == 404:
        return OpenAIError(404, f"{service}: {detail}", type="invalid_request_error", code="not_found", param="account")
    if status in (400, 422):
        return OpenAIError(400, f"{service}: {detail}", type="invalid_request_error", param="messages")
    if status == 429 or any(marker in lowered for marker in BLOCK_MARKERS):
        return OpenAIError(
            429,
            f"{service}: {detail}",
            type="rate_limit_error",
            code="blocked" if status != 429 else "rate_limited",
            retry_after=retry_after or 60,
        )
    if status == 503 and code == "busy":
        return OpenAIError(503, f"{service}: {detail}", code="busy", retry_after=retry_after or 30)
    if status == 504 or "did not finish" in lowered or "timed out" in lowered:
        return OpenAIError(504, f"{service}: {detail}", code="timeout")
    if status == 503:
        return OpenAIError(
            503, f"{service}: {detail}", code="provider_unavailable", retry_after=retry_after or 30
        )
    return OpenAIError(502, f"{service}: {detail}", code="upstream_error")


def _detail(body: Any) -> str:
    if isinstance(body, dict):
        detail = body.get("detail", body)
        if isinstance(detail, list):
            # Pydantic's validation list: keep the messages, drop the noise.
            return "; ".join(str(item.get("msg", item)) for item in detail if isinstance(item, dict)) or str(detail)
        return str(detail)
    return str(body)


def _retry_after(headers: Any) -> float | None:
    if not headers:
        return None
    raw = headers.get("retry-after")
    try:
        return float(raw) if raw is not None else None
    except ValueError:
        return None


async def handle(_request: Request, exc: OpenAIError) -> JSONResponse:
    return JSONResponse(status_code=exc.status, content=exc.body(), headers=exc.headers())


async def handle_validation(_request: Request, exc: RequestValidationError) -> JSONResponse:
    """The gateway's own routes are the OpenAI-compatible ones, so its 422s are too."""
    problems = []
    param = None
    for error in exc.errors():
        location = ".".join(str(part) for part in error.get("loc", ()) if part != "body")
        param = param or location or None
        problems.append(f"{location}: {error.get('msg')}" if location else str(error.get("msg")))
    error = invalid("Invalid request: " + "; ".join(problems), param=param)
    return JSONResponse(status_code=400, content=error.body())
