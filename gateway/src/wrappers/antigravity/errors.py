"""Typed failures, each with the status and `code` the route answers with.

`code` values the gateway's callers already classify (`signed_out`,
`rate_limited`, `busy`) are reused where the meaning is the same, so the home lab
acts on an Antigravity failure exactly as on any other wrapper's.
"""

import math


class AntigravityError(Exception):
    status_code = 500
    code = "antigravity_error"
    error_type = "api_error"
    retry_after: float | None = None

    def __init__(self, message: str, *, cause: BaseException | None = None) -> None:
        super().__init__(message)
        self.__cause__ = cause

    def body(self) -> dict:
        return {
            "detail": str(self),
            "code": self.code,
            "error": {"message": str(self), "type": self.error_type, "code": self.code},
        }

    def headers(self) -> dict[str, str]:
        if self.retry_after is None:
            return {}
        return {"Retry-After": str(max(1, math.ceil(self.retry_after)))}


class InvalidRequestError(AntigravityError):
    status_code = 400
    code = "invalid_request"
    error_type = "invalid_request_error"


class UnsupportedReasoningEffortError(InvalidRequestError):
    code = "unsupported_reasoning_effort"

    def __init__(self, model: str, effort: str) -> None:
        super().__init__(f"{model} does not support reasoning effort {effort}")


class InvalidToolCombinationError(InvalidRequestError):
    code = "invalid_tool_combination"


class InvalidImageError(InvalidRequestError):
    code = "invalid_image"


class NotFoundError(AntigravityError):
    status_code = 404
    code = "not_found"
    error_type = "invalid_request_error"


class NoCredentialError(AntigravityError):
    """No account selected and none stored: nothing to sign the request with."""

    status_code = 401
    code = "signed_out"
    error_type = "authentication_error"


class AccountAuthenticationError(AntigravityError):
    """The refresh token no longer works - a person must reconnect the account."""

    status_code = 401
    code = "signed_out"
    error_type = "authentication_error"

    def __init__(self, cause: BaseException | None = None) -> None:
        super().__init__(
            "Google session could not be refreshed. Reconnect this account and try again.",
            cause=cause,
        )


class AccountAccessError(AntigravityError):
    status_code = 403
    code = "account_access_denied"
    error_type = "permission_error"

    def __init__(self, cause: BaseException | None = None) -> None:
        super().__init__(
            "Google rejected Antigravity access for this account. Reconnect it or "
            "select another eligible account.",
            cause=cause,
        )


class AccountUnavailableError(AntigravityError):
    """Disabled, ineligible or awaiting verification - by the account's own flags."""

    status_code = 403
    code = "account_unavailable"
    error_type = "permission_error"


class AccountCooldownError(AntigravityError):
    status_code = 429
    code = "rate_limited"
    error_type = "rate_limit_error"

    def __init__(self, retry_after: float) -> None:
        super().__init__(
            f"Selected account is cooling down; retry in {math.ceil(retry_after)} seconds"
        )
        self.retry_after = retry_after


class AccountRequestTimeoutError(AntigravityError):
    status_code = 504
    code = "account_request_timeout"
    error_type = "timeout_error"

    def __init__(self, timeout: float) -> None:
        super().__init__(
            f"The model did not respond within {math.ceil(timeout)} seconds. "
            "Try again or reconnect the selected account."
        )


class UpstreamError(AntigravityError):
    """Antigravity answered with an error status; its own words come through."""

    error_type = "upstream_error"

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status if 400 <= status <= 599 else 502
        self.code = f"antigravity_{self.status_code}"


class UpstreamUnavailableError(AntigravityError):
    status_code = 503
    code = "provider_unavailable"
    error_type = "api_error"
    retry_after = 30.0


__all__ = [
    "AccountAccessError", "AccountAuthenticationError", "AccountCooldownError",
    "AccountRequestTimeoutError", "AccountUnavailableError", "AntigravityError",
    "InvalidImageError", "InvalidRequestError", "InvalidToolCombinationError",
    "NoCredentialError", "NotFoundError",
    "UnsupportedReasoningEffortError", "UpstreamError", "UpstreamUnavailableError",
]
