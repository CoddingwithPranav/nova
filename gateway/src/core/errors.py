"""Failures every wrapper shares, so the gateway can tell them apart by type.

Each wrapper keeps its own error classes for its own causes. These are the few
whose *meaning* has to survive the trip through the gateway, because callers act
on them differently: a signed-out account needs a person, a busy pool only needs
the caller to come back shortly.
"""


class SignedOutError(RuntimeError):
    """The account's web session is signed out.

    The one failure nothing here can recover from: only a person signing in
    again - in Firefox, which the wrappers read - brings it back. Everything else
    is retried, rotated around or reported as transient.

    A wrapper's own signed-out error subclasses this *first*, ahead of its
    `BrowserUnavailableError`, so FastAPI's handler lookup (which walks the MRO in
    order) finds the 401 mapping before the 503 one.
    """

    code = "signed_out"


class PoolBusyError(RuntimeError):
    """Every account's concurrency slots stayed full for the whole queue wait."""

    code = "busy"

    def __init__(self, message: str, *, retry_after: float = 30.0) -> None:
        super().__init__(message)
        self.retry_after = retry_after


class RateLimitedError(RuntimeError):
    """This wrapper's own per-account budget is spent; retry at a known time.

    Distinct from `PoolBusyError` (503, "come back shortly"): this is a 429 with
    an exact `Retry-After`, raised *before* anything is submitted, so a caller
    can schedule its retry rather than guess.
    """

    code = "rate_limited"
    retryable = False

    def __init__(
        self,
        message: str,
        *,
        retry_after: float,
        next_slot_at: str | None = None,
        accounts: list[dict] | None = None,
    ) -> None:
        super().__init__(message)
        self.retry_after = retry_after
        self.next_slot_at = next_slot_at
        self.accounts = accounts or []


__all__ = ["PoolBusyError", "RateLimitedError", "SignedOutError"]
