"""Which Flow account takes the next video, and that each renders one at a time.

No pacing (operator, 2026-10-31: "no more constraint"). An account takes a new
video the moment its last one is done; there are no batches, rests, gaps,
randomised waits or daily caps. What retires an account is Flow itself: a
balance below a video's cost, or Flow saying the account is out of credits or
at its limit (`OutOfCreditsError`), or "unusual activity" (the pool's flag).

Slots are *reserved* when a request is accepted and *committed* when the prompt
is actually submitted. A request that fails before submitting releases its
slot. Credit balances and which account last finished a video are kept on disk
across restarts.
"""

import json
import os
import threading
import time
from collections.abc import Callable, Iterable, Mapping
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from core.errors import RateLimitedError
from core.firefox.profiles import logger

# How soon to try again when every account is busy rendering: renders take
# minutes, and the queue re-dispatches the moment one finishes anyway.
BUSY_RETRY_SECONDS = 30.0


def _iso(timestamp: float | None) -> str | None:
    if timestamp is None:
        return None
    return datetime.fromtimestamp(timestamp, UTC).isoformat(timespec="seconds")


@dataclass
class Reservation:
    """One held slot. Commit it when the prompt goes in; release it otherwise."""

    budget: "VideoBudget"
    account_id: str
    committed: bool = False
    released: bool = False
    # Told when the prompt goes in - the job records it as `submitted_at`.
    on_commit: "Callable[[], None] | None" = None

    def commit(self) -> None:
        if not (self.committed or self.released):
            self.committed = True
            self.budget._commit(self.account_id)
            if self.on_commit is not None:
                self.on_commit()

    def release(self) -> None:
        """Give the slot back - a no-op once the submission was committed."""
        if not (self.committed or self.released):
            self.released = True
            self.budget._release(self.account_id)


@dataclass
class _Account:
    # When a video on this account last came back finished - what `choose`
    # stays with, because a recorded balance can outlive the session behind it.
    last_ok: float = 0.0
    # When it last took one.
    last_used: float = 0.0


class VideoBudget:
    def __init__(self, path: Path | None = None, clock: Callable[[], float] = time.time) -> None:
        self.path = path
        self.clock = clock
        self._accounts: dict[str, _Account] = {}
        self._held: dict[str, int] = {}
        # account -> (balance, read at): the last Flow credit balance seen.
        self._credits: dict[str, tuple[int, float]] = {}
        self._lock = threading.Lock()
        self._load()

    # -- persistence -------------------------------------------------------

    def _load(self) -> None:
        if self.path is None or not self.path.is_file():
            return
        try:
            raw = json.loads(self.path.read_text())
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning(f"Could not read the Flow video budget {self.path}: {exc}")
            return
        if not isinstance(raw, dict):
            return
        for account_id, saved in (raw.get("credits") or {}).items():
            try:
                self._credits[str(account_id)] = (int(saved["balance"]), float(saved["at"]))
            except (KeyError, TypeError, ValueError):
                logger.warning(f"Dropped an unreadable Flow credit entry {account_id!r}")
        # Older files also carry batches, rests and day stamps: only what is
        # still used is read back.
        for account_id, saved in (raw.get("accounts") or {}).items():
            if isinstance(saved, dict):
                with_day = [s for s in saved.get("day") or [] if isinstance(s, (int, float))]
                self._accounts[str(account_id)] = _Account(
                    last_ok=float(saved.get("last_ok") or 0.0),
                    last_used=float(saved.get("last_used") or (max(with_day) if with_day else 0.0)),
                )

    def _save(self) -> None:
        if self.path is None:
            return
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temp = self.path.with_name(self.path.name + ".tmp")
            state = {a: {"last_ok": s.last_ok, "last_used": s.last_used} for a, s in self._accounts.items()}
            credits = {a: {"balance": b, "at": at} for a, (b, at) in self._credits.items()}
            temp.write_text(json.dumps({"accounts": state, "credits": credits}, indent=1))
            os.replace(temp, self.path)
        except OSError as exc:
            # The in-memory state still holds; only a restart would forget.
            logger.warning(f"Could not save the Flow video budget {self.path}: {exc}")

    # -- lock-free helpers (callers hold the lock) -------------------------

    def _account(self, account_id: str) -> _Account:
        return self._accounts.setdefault(account_id, _Account())

    def _busy(self, account_id: str) -> bool:
        return self._held.get(account_id, 0) > 0

    def _report(self, account_id: str) -> dict[str, Any]:
        return {
            "account": account_id,
            "state": "busy" if self._busy(account_id) else "ready",
            "remaining": 0 if self._busy(account_id) else 1,
            "credits": self._credits[account_id][0] if account_id in self._credits else None,
            "credits_at": _iso(self._credits[account_id][1]) if account_id in self._credits else None,
            "last_ok": _iso(self._account(account_id).last_ok or None),
        }

    def _hold(self, account_id: str) -> Reservation:
        self._held[account_id] = self._held.get(account_id, 0) + 1
        self._account(account_id).last_used = self.clock()
        return Reservation(self, account_id)

    def _limited(self, accounts: list[str], *, named: bool) -> RateLimitedError:
        soonest = self.clock() + BUSY_RETRY_SECONDS
        if not accounts:
            what = "No Flow account is usable right now, so none can take a video"
        elif named:
            what = f"Flow account {accounts[0]!r} is rendering a video"
        else:
            what = "Every usable Flow account is rendering a video"
        return RateLimitedError(
            f"{what}. Retry after {int(BUSY_RETRY_SECONDS)}s.",
            retry_after=BUSY_RETRY_SECONDS,
            next_slot_at=_iso(soonest),
            accounts=[self._report(a) for a in accounts],
        )

    # -- public ------------------------------------------------------------

    def remaining(self, account_id: str) -> int:
        """1 when the account can take a video now, 0 while it renders one."""
        with self._lock:
            return 0 if self._busy(account_id) else 1

    def reserve(self, account_id: str) -> Reservation:
        """Hold this account, or raise `RateLimitedError` while it renders."""
        with self._lock:
            if self._busy(account_id):
                raise self._limited([account_id], named=True)
            return self._hold(account_id)

    def choose(self, usable: Iterable[str]) -> Reservation:
        """Hold the account to drain next.

        One account is used until Flow says it is spent, then the next
        (operator, 2026-10-17 and 2026-10-31). The account that last finished
        a video goes first, so the one that is working stays in use: a
        recorded balance outlives the session behind it (nova, 2026-10-17).
        Among accounts that never finished one, the lowest known balance goes
        first; a never-read balance comes last. Then most recently used, then
        by id.
        """
        candidates = list(usable)
        with self._lock:
            open_ones = [a for a in candidates if not self._busy(a)]
            if not open_ones:
                raise self._limited(candidates, named=False)

            def order(account_id: str) -> tuple[float, bool, int, float, str]:
                known = self._credits.get(account_id)
                state = self._account(account_id)
                return (-state.last_ok, known is None, known[0] if known else 0, -state.last_used, account_id)

            return self._hold(min(open_ones, key=order))

    def note_credits(self, account_id: str, balance: int, at: float | None = None) -> None:
        """Record the account's Flow credit balance, read at `at` (now by default).

        Only ever moved forward in time: a balance read before a render must
        not overwrite one read after it.
        """
        at = self.clock() if at is None else float(at)
        with self._lock:
            known = self._credits.get(account_id)
            if known is not None and known[1] > at:
                return
            self._credits[account_id] = (int(balance), at)
            self._save()

    def succeeded(self, account_id: str) -> None:
        """A video on this account came back finished - `choose` stays with it."""
        with self._lock:
            self._account(account_id).last_ok = self.clock()
            self._save()

    def _commit(self, account_id: str) -> None:
        # The account stays held until the queue releases it when the render ends.
        with self._lock:
            self._account(account_id).last_used = self.clock()
            self._save()

    def finished(self, account_id: str) -> None:
        """A submitted video on this account is over: it may take the next at once."""
        with self._lock:
            self._unhold(account_id)

    def _release(self, account_id: str) -> None:
        with self._lock:
            self._unhold(account_id)

    def _unhold(self, account_id: str) -> None:
        held = self._held.get(account_id, 0) - 1
        if held > 0:
            self._held[account_id] = held
        else:
            self._held.pop(account_id, None)

    def snapshot(
        self,
        usable: Iterable[str],
        every: Iterable[str],
        *,
        emails: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        """The accounts, for `/v1/limits` and `/health`."""
        usable = list(usable)
        emails = emails or {}
        with self._lock:
            return {
                "usable_accounts": len(usable),
                "remaining_now": sum(0 if self._busy(a) else 1 for a in usable),
                "accounts": [
                    {**self._report(a), "usable": a in usable, "email": emails.get(a)}
                    for a in every
                ],
            }


# The reservation of the video job running in this task. Set by the job runner
# and committed by the client at the moment the prompt is submitted - a context
# variable rather than a parameter threaded through five signatures, and images
# (which never reserve) simply find none.
CURRENT_RESERVATION: ContextVar[Reservation | None] = ContextVar(
    "flow_video_reservation", default=None
)


def commit_current_reservation() -> None:
    """Spend the running job's slot: the prompt has gone in."""
    reservation = CURRENT_RESERVATION.get()
    if reservation is not None:
        reservation.commit()


__all__ = [
    "CURRENT_RESERVATION",
    "Reservation",
    "VideoBudget",
    "commit_current_reservation",
]
