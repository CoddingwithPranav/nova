"""When an account's complaint was made, so a later passing check can outrank it.

`last_error` and `start_error` are what the roster reports as an account's
`detail`, and the lab reads that detail as its whole status. Without a time,
a stale "UNAUTHENTICATED" left by a failed start beat every passing check the
lab recorded after it, once that check was a quarter-hour old, and the rows
flipped back to "signed out" (nova, 2026-10-18). Each complaint is stamped
the moment it is set; `seen_at` reads the stamp of whichever is still held.
"""

import time
from typing import Any

STAMPED = ("last_error", "start_error")


class StampsErrors:
    """Mixin: setting `last_error` or `start_error` to a complaint records when."""

    def __setattr__(self, name: str, value: Any) -> None:
        if name in STAMPED and value:
            object.__setattr__(self, f"{name}_at", time.time())
        object.__setattr__(self, name, value)


def seen_at(*holders: Any) -> float | None:
    """Epoch seconds the newest complaint still held by any of `holders` was made."""
    times = [
        getattr(holder, f"{name}_at", None)
        for holder in holders
        if holder is not None
        for name in STAMPED
        if getattr(holder, name, None)
    ]
    known = [t for t in times if isinstance(t, (int, float))]
    return max(known) if known else None
