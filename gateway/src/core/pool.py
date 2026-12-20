"""Spread work across every signed-in account of one provider.

One client per account, chosen round-robin unless the caller names one.
Round-robin is not only a throughput choice: Flow's rate limiting is **per
browser profile, not per account** - field data shows ~14 submissions in ~10
minutes ending in a 403 while the same work paced 30-60 minutes apart passes, and
the same code on a different profile of the same account succeeding the same day
(AGENTS.md lesson 98f). Rotating profiles is what keeps every one of them cool.

Nothing here retries a 403. Each rejected request raises that profile's bot
score, so a rejected account is set aside to cool down and the next one is used.
"""

import asyncio
import json
import random
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypeVar

from core.accounts import Account
from core.errors import PoolBusyError, SignedOutError
from core.firefox.profiles import logger
from core.stamped import StampsErrors

T = TypeVar("T")

# What a rejection looks like. These products answer a profile they have scored
# as automated with this error rather than a plain HTTP status, so the text is
# the signal.
# "out of credits" is Flow's balance, not its scoring - but an account that
# cannot pay is just as unusable until it is topped up or reset, and resting it
# for the cooldown is what keeps the queue off it in the meantime.
REJECTION_MARKERS = (
    "unusual activity",
    "public_error_unusual_activity",
    "403",
    "out of credits",
    # ChatGPT's uncleared Cloudflare interstitial: it needs a person (Fix
    # challenge), so retrying the profile every few minutes only re-meets it.
    "cloudflare is challenging",
)


# The provider's risk scoring has marked the account itself — Flow's reCAPTCHA
# Enterprise answers PUBLIC_ERROR_UNUSUAL_ACTIVITY since its 2026-09-22 build.
# Unlike a plain rejection this lasts: an account flagged once keeps failing for
# hours or days, and every further request raises its score (flowkit #67). So a
# flag benches the account for a day, survives a restart, and only the clock or
# an operator clears it.
FLAG_MARKERS = (
    "unusual activity",
    "public_error_unusual_activity",
)


def looks_flagged(error: BaseException) -> bool:
    """Whether the provider has flagged the account, not just refused a request."""
    message = str(error).lower()
    return any(marker in message for marker in FLAG_MARKERS)


class NoAccountAvailableError(RuntimeError):
    """No account could take the work, with the reason for each one."""


@dataclass
class AccountState(StampsErrors):
    """One account's client and whatever has gone wrong with it lately."""

    client: Any
    cooldown_until: float = 0.0
    last_error: str | None = None
    # Requests this account is serving right now, bounded by the pool's
    # `max_concurrent`. Only `lease()` counts here; the quota-bound routes that
    # use `acquire*()` have their own limits inside each client.
    active: int = 0
    # Set when the last failure was the session being signed out rather than a
    # rejection or a crash, so "every account is signed out" can be told apart
    # from "every account is busy or cooling".
    signed_out: bool = False
    # After an ordinary failure (a timeout, a composer that did not take the
    # prompt) the account goes to the back of the line for a while. Not cooled -
    # it is still used when nothing else is free - but the next request no
    # longer waits on it first. Found live: one account's composer stalling
    # made every request spend its full timeout there before falling back.
    demoted_until: float = 0.0
    # An operator has this account's browser open for a sign-in (Settings →
    # Gateway on the lab). Its client is closed and nothing may start it until
    # `resume()`: two Firefoxes on one profile is a locked profile and a lost
    # login. Not a cooldown - a named request is refused rather than served.
    suspended: bool = False
    # What actually trying this account last found, and when — the admin's
    # verify pass (`gateway/admin/verify.py`) writes both. Distinct from
    # `signed_out`, which only a failed *request* sets: a cached roster read
    # calls an expired session ready and puts the expiry in `last_error`, so
    # without a recorded verdict the roster cannot tell "checked and working"
    # from "never tried". None means never tried.
    verdict: str | None = None
    verdict_at: float = 0.0
    # When real work last succeeded on this account (epoch seconds) — the
    # best evidence it is signed in, and free: the lab counts it as a passing
    # check, so a working account stays green without a probe (2026-10-18).
    ok_at: float = 0.0
    # Wall-clock (epoch seconds), not monotonic: a flag must outlive a restart,
    # and it is persisted by the pool (`flag_file`).
    flagged_until: float = 0.0
    flag_reason: str | None = None
    # What this account cannot make, by kind ("image", "music", "video"): the
    # provider answered that its tool for it did not run here — an account not
    # verified 18+, or not eligible — which only a person can fix. Kept until
    # the account makes one of that kind, across restarts (`capability_file`),
    # so the lab can mark the account for later rather than lose it to the
    # next request's `last_error`. kind → {"since": epoch seconds, "detail"}.
    missing: dict[str, dict[str, Any]] = field(default_factory=dict)

    @property
    def flagged(self) -> bool:
        return time.time() < self.flagged_until

    @property
    def busy(self) -> bool:
        """Whether a request is being served on this account right now. A
        status read must report that rather than queue behind it."""
        return self.active > 0

    @property
    def demoted(self) -> bool:
        return time.monotonic() < self.demoted_until

    @property
    def cooling(self) -> bool:
        # A flagged account is out of rotation exactly as a cooling one is.
        return time.monotonic() < self.cooldown_until or self.flagged

    @property
    def account(self) -> "Account | None":
        """The account this client speaks for, or None.

        None is normal: a wrapper with no signed-in profile falls back to a pool
        of one un-attached client, and everything that reads this has to cope
        rather than crash on the very setup that most needs a clear message.
        """
        return getattr(self.client, "account", None)

    @property
    def id(self) -> str:
        return self.client.id


# A session that is simply not signed in any more. Distinct from a rejection: it
# is the account's own state rather than a score against the profile.
DEAD_SESSION_MARKERS = (
    "unauthenticated",
    "not authenticated",
    "cookies have expired",
    # Flow-specific: raised by SessionExpiredError once an in-process forced
    # refresh has already been tried and the account still needs a real,
    # human sign-in. Without this, an account stuck this way was retried in
    # full (browser launch, warm-up, timeout) on every single request.
    "session is missing or expired",
    "loaded signed out",
)


def _is_dead_session(error: BaseException) -> bool:
    message = str(error).lower()
    return any(marker in message for marker in DEAD_SESSION_MARKERS)


def looks_rejected(error: BaseException) -> bool:
    """Whether a failure is the provider pushing back rather than a bug."""
    message = str(error).lower()
    return any(marker in message for marker in REJECTION_MARKERS)


def is_signed_out(error: BaseException) -> bool:
    """Whether the account needs a person to sign in again."""
    return isinstance(error, SignedOutError) or _is_dead_session(error)


# A browser that went away underneath a request. Playwright reports it only as
# text, and the same client relaunches it on its next use, so this is the one
# failure worth retrying on the *same* account when there is no other.
CRASH_MARKERS = (
    "has been closed",
    "target closed",
    "browser has disconnected",
    "browser closed",
    "connection closed",
    "is not running",
)


def is_crash(error: BaseException) -> bool:
    """A failure worth one more try on the *same* account.

    A browser that died (the client relaunches it), or an error its wrapper
    marked `transient` - a reply the provider left hanging, which the next
    attempt usually does not repeat.
    """
    if getattr(error, "transient", False):
        return True
    message = str(error).lower()
    return any(marker in message for marker in CRASH_MARKERS)


def is_caller_error(error: BaseException) -> bool:
    """A failure the caller caused, which another attempt would only repeat.

    An explicit `retryable = False` on the exception wins. Otherwise 4xx
    `HTTPException`s, an unknown account and a prompt the composer cannot take
    are the caller's; everything else is the provider's or ours, and worth one
    more try.
    """
    flag = getattr(error, "retryable", None)
    if flag is not None:
        return not flag
    status = getattr(error, "status_code", None)
    if isinstance(status, int) and 400 <= status < 500:
        return True
    from core.prompts import PromptTooLongError

    return isinstance(error, (KeyError, PromptTooLongError, NotImplementedError))


class AccountPool:
    """Every usable account of one provider, and whose turn it is.

    The provider supplies `client_factory`; this class knows nothing about what a
    client does beyond the few hooks it calls (`health`, `state`, `close`, and
    optionally `credits`).
    """

    def __init__(
        self,
        accounts: "list[Account]",
        *,
        client_factory: "Callable[[Account], Any] | None" = None,
        cooldown_seconds: float = 2_700,
        pacing: tuple[float, float] = (0.5, 1.5),
        max_concurrent: int = 2,
        queue_wait: float = 300.0,
        flag_seconds: float = 86_400,
        flag_file: Path | None = None,
        capability_file: Path | None = None,
    ) -> None:
        self.states: dict[str, AccountState] = {
            account.id: AccountState(client=client_factory(account))
            for account in accounts
        } if client_factory else {}
        self.client_factory = client_factory
        # How this pool finds its accounts again (`adopt_new`), set by the
        # provider's `build_pool`; None means only a restart can add one.
        self.discover: Callable[[], list[Account]] | None = None
        # Run for every account added after start, as the provider's start-up
        # did for the first ones (Flow: the keep-alive watch, the credit hook).
        self.on_add: list[Callable[[AccountState], None]] = []
        self.cooldown_seconds = cooldown_seconds
        self.flag_seconds = max(0.0, float(flag_seconds))
        self.flag_file = flag_file
        self.capability_file = capability_file
        self.pacing = pacing
        self.max_concurrent = max(1, int(max_concurrent))
        self.demote_seconds = 300.0
        self.queue_wait = max(0.0, float(queue_wait))
        self._order = list(self.states)
        self._next = 0
        self._turn_lock = asyncio.Lock()
        self._credits: dict[str, tuple[float, int | None]] = {}
        # Replaced on every release, so each waiter wakes once per freed slot
        # and re-checks. Created lazily: a pool is built before any loop runs.
        self._freed: asyncio.Event | None = None
        self._load_flags()
        self._load_missing()

    @classmethod
    def of(cls, clients: "list[Any]", **kwargs: Any) -> "AccountPool":
        """A pool wrapping ready-made clients.

        Lets tests exercise the real rotation, cooldown and reporting logic
        against fakes, instead of reimplementing any of it.
        """
        pool = cls([], **kwargs)
        pool.states = {client.id: AccountState(client=client) for client in clients}
        pool._order = list(pool.states)
        pool._load_flags()
        pool._load_missing()
        return pool

    # -- what an account cannot make -----------------------------------------

    def _load_missing(self) -> None:
        if self.capability_file is None or not self.capability_file.exists():
            return
        try:
            stored = json.loads(self.capability_file.read_text())
        except (OSError, ValueError) as exc:
            logger.warning(f"pool: could not read the capability file {self.capability_file}: {exc}")
            return
        for account_id, kinds in (stored or {}).items():
            state = self.states.get(account_id)
            if state is None or not isinstance(kinds, dict):
                continue
            state.missing = {
                str(kind): {"since": float(entry.get("since", 0)), "detail": entry.get("detail")}
                for kind, entry in kinds.items()
                if isinstance(entry, dict)
            }

    def _save_missing(self) -> None:
        if self.capability_file is None:
            return
        live = {state.id: state.missing for state in self.states.values() if state.missing}
        try:
            self.capability_file.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.capability_file.with_suffix(".tmp")
            temporary.write_text(json.dumps(live))
            temporary.replace(self.capability_file)
        except OSError as exc:
            logger.warning(f"pool: could not save the capability file {self.capability_file}: {exc}")

    def mark_missing(self, account_id: str, kind: str, detail: str) -> None:
        """The provider said this account's tool for `kind` did not run."""
        state = self.states.get(account_id)
        if state is None:
            return
        if kind not in state.missing:
            logger.warning(f"Account {account_id} cannot make {kind}: {detail[:160]}")
        state.missing[kind] = {
            "since": state.missing.get(kind, {}).get("since") or time.time(),
            "detail": detail[:300],
        }
        self._save_missing()

    def mark_capable(self, account_id: str, kind: str) -> None:
        """This account just made one of `kind`: whatever stopped it is over."""
        state = self.states.get(account_id)
        if state is None or kind not in state.missing:
            return
        del state.missing[kind]
        self._save_missing()

    # -- flags ---------------------------------------------------------------

    def _load_flags(self) -> None:
        """Flags recorded before a restart, still in force."""
        if self.flag_file is None or not self.flag_file.exists():
            return
        try:
            stored = json.loads(self.flag_file.read_text())
        except (OSError, ValueError) as exc:
            logger.warning(f"pool: could not read the flag file {self.flag_file}: {exc}")
            return
        now = time.time()
        for account_id, entry in stored.items():
            state = self.states.get(account_id)
            until = float(entry.get("until", 0)) if isinstance(entry, dict) else 0.0
            if state is not None and until > now:
                state.flagged_until = until
                state.flag_reason = entry.get("reason")

    def _save_flags(self) -> None:
        if self.flag_file is None:
            return
        live = {
            state.id: {"until": state.flagged_until, "reason": state.flag_reason}
            for state in self.states.values()
            if state.flagged
        }
        try:
            self.flag_file.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.flag_file.with_suffix(".tmp")
            temporary.write_text(json.dumps(live))
            temporary.replace(self.flag_file)
        except OSError as exc:
            logger.warning(f"pool: could not save the flag file {self.flag_file}: {exc}")

    def flag(self, account_id: str, reason: str) -> None:
        """Bench an account the provider has flagged, for `flag_seconds`."""
        state = self.states.get(account_id)
        if state is None or self.flag_seconds <= 0:
            return
        state.flagged_until = time.time() + self.flag_seconds
        state.flag_reason = reason[:300]
        self._save_flags()
        logger.warning(
            f"The provider flagged account {account_id}; benching it for "
            f"{int(self.flag_seconds / 3600)}h — retrying into a flag only raises its score."
        )

    def unflag(self, account_id: str) -> bool:
        """An operator says the account is fine again. False when it was not flagged."""
        state = self.states.get(account_id)
        if state is None or not state.flagged:
            return False
        state.flagged_until = 0.0
        state.flag_reason = None
        state.cooldown_until = 0.0
        self._save_flags()
        return True

    def flags(self) -> dict[str, dict[str, Any]]:
        """Each flagged account: until when (epoch seconds) and what the provider said."""
        return {
            state.id: {"until": state.flagged_until, "reason": state.flag_reason}
            for state in self.states.values()
            if state.flagged
        }

    def __len__(self) -> int:
        return len(self.states)

    @property
    def ids(self) -> list[str]:
        return list(self.states)

    # -- choosing ----------------------------------------------------------

    def primary(self) -> Any:
        """The account text routes use, stable across calls.

        Rotation exists for the quota-bound generation routes. Spreading cheap
        chat across every account would warm one browser per account for no gain,
        so text pins to the first one instead.
        """
        if not self.states:
            raise NoAccountAvailableError(self._nothing_configured())
        for state in self.states.values():
            if not state.cooling and not state.suspended:
                return state.client
        raise NoAccountAvailableError(
            "Every account is cooling down after the provider rejected it. "
            + self.explain()
        )

    def _refuse_if_suspended(self, state: AccountState) -> None:
        if state.suspended:
            raise PoolBusyError(
                f"Account {state.id} is open for a sign-in; retry when it is finished.",
                retry_after=60.0,
            )

    async def acquire(self, account_id: str | None = None) -> Any:
        """The client that should serve this request.

        A named account is used even if it is cooling - the caller asked for it
        explicitly, and silently serving a different account would spend the wrong
        credits. Unnamed requests rotate and skip cooling accounts.
        """
        if not self.states:
            raise NoAccountAvailableError(self._nothing_configured())
        if account_id is not None:
            state = self.states.get(account_id)
            if state is None:
                raise KeyError(account_id)
            self._refuse_if_suspended(state)
            if state.flagged:
                # Unlike a cooldown, a flag is not overridden by naming the
                # account: submitting to it is what keeps it flagged.
                raise NoAccountAvailableError(
                    f"Account {state.id} is flagged by the provider until "
                    f"{time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(state.flagged_until))} "
                    f"({state.flag_reason}). Pick another, or clear it in Settings → Gateway."
                )
            await self._pace()
            return state.client
        return await self._next_ready()

    def _nothing_configured(self) -> str:
        return (
            "No account is configured for this provider. Sign in to it in a "
            "Firefox profile, or pin one with the wrapper's *_ACCOUNTS setting."
        )

    async def _next_ready(self) -> Any:
        async with self._turn_lock:
            attempts = len(self._order)
            for _ in range(attempts):
                state = self.states[self._order[self._next]]
                self._next = (self._next + 1) % len(self._order)
                if not state.cooling and not state.suspended:
                    await self._pace()
                    return state.client
        raise NoAccountAvailableError(
            "Every account is cooling down after the provider rejected it. "
            + self.explain()
        )

    async def acquire_started(
        self, account_id: str | None = None, *, attempts: int | None = None
    ) -> Any:
        """The next account that actually comes up, not merely the next in turn.

        Starting is where an account's session is really tested - cookies go
        stale on their own, and a profile that has not loaded the site lately can
        be signed out without anything on disk saying so. With a pool, one such
        account must not fail the caller's request: it is set aside and the next
        one is tried. A *named* account is never substituted, because the caller
        asked for that one's quota specifically.
        """
        import asyncio

        # 120s timeout on start() prevents hung browser sessions from blocking
        # requests indefinitely. A browser that hangs starting is stuck and needs
        # to be marked as failed so the next account is tried (2026-10-23).
        START_TIMEOUT = 120

        if account_id is not None:
            chosen = await self.acquire(account_id)
            try:
                await asyncio.wait_for(chosen.start(), timeout=START_TIMEOUT)
            except asyncio.TimeoutError:
                self.note_failure(chosen.id, TimeoutError(f"start() timeout after {START_TIMEOUT}s"))
                raise NoAccountAvailableError(
                    f"Account {account_id} took too long to start (>{START_TIMEOUT}s); "
                    f"browser session may be stuck. Try signing in again in Firefox or selecting another account."
                ) from None
            return chosen

        limit = attempts if attempts is not None else max(1, len(self.states))
        last: Exception | None = None
        for _ in range(limit):
            chosen = await self.acquire()
            try:
                await asyncio.wait_for(chosen.start(), timeout=START_TIMEOUT)
            except asyncio.TimeoutError:
                # Named: a bare TimeoutError() became the account's whole status,
                # an empty "Could not start the browser: " (nova, 2026-10-31).
                last = TimeoutError(f"start() took longer than {START_TIMEOUT}s")
                self.note_failure(chosen.id, last)
                logger.warning(
                    f"Account {chosen.id} took too long to start (>{START_TIMEOUT}s); trying the next."
                )
                continue
            except Exception as exc:  # noqa: BLE001
                last = exc
                self.note_failure(chosen.id, exc)
                logger.warning(
                    f"Account {chosen.id} would not start ({exc}); trying the next."
                )
                continue
            return chosen
        raise NoAccountAvailableError(
            "No account could start. " + self.explain()
            + (f" Last error: {last}" if last else "")
        )

    # -- concurrent text: lease a slot, fall back once ----------------------

    @asynccontextmanager
    async def lease(
        self,
        account_id: str | None = None,
        *,
        exclude: Iterable[str] = (),
        wait: float | None = None,
    ) -> AsyncIterator[Any]:
        """Hold one of an account's concurrency slots for the length of a request.

        Prefers the first account in order - the primary, which is what keeps a
        single browser warm for text - and only spills onto the next when the
        primary's slots are all taken. A second browser is therefore started
        under real load, never merely because it exists. When every slot is
        taken the caller queues for up to `wait` seconds (the pool's
        `queue_wait` by default) and then gets `PoolBusyError`.
        """
        state = await self._claim(
            account_id, set(exclude), self.queue_wait if wait is None else wait
        )
        try:
            yield state.client
        finally:
            self._release(state)

    def _usable(self, account_id: str | None, skipped: set[str]) -> list[AccountState]:
        if account_id is not None:
            state = self.states.get(account_id)
            if state is None:
                raise KeyError(account_id)
            self._refuse_if_suspended(state)
            # Named: used even while cooling - see `acquire`.
            return [state]
        if not self.states:
            raise NoAccountAvailableError(self._nothing_configured())
        usable = [
            state
            for key in self._order
            if key not in skipped
            and not (state := self.states[key]).cooling
            and not state.suspended
        ]
        # Stable: healthy accounts keep their order, demoted ones follow.
        return sorted(usable, key=lambda state: state.demoted)

    def _unusable_error(self, skipped: set[str]) -> Exception:
        """Why nothing is usable: signed out is its own answer, so say it."""
        states = list(self.states.values())
        if states and all(state.signed_out for state in states):
            return SignedOutError(
                "Every account is signed out. Sign in again in Firefox - the "
                "wrapper reads that profile - and it recovers on its own. "
                + self.explain()
            )
        return NoAccountAvailableError(
            "No account can take this request right now. " + self.explain()
        )

    async def _claim(
        self, account_id: str | None, skipped: set[str], wait: float
    ) -> AccountState:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + wait
        start_error: Exception | None = None
        while True:
            candidates = self._usable(account_id, skipped)
            if not candidates:
                # When the last one standing just failed to start, that failure
                # *is* the answer - with its own type, so signed out stays 401.
                raise start_error or self._unusable_error(skipped)
            # Check-and-increment with no await in between, so two coroutines
            # can never both take the last slot.
            state = next(
                (s for s in candidates if s.active < self.max_concurrent), None
            )
            if state is None:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    raise PoolBusyError(
                        f"All {len(candidates)} account(s) are serving "
                        f"{self.max_concurrent} request(s) each and none freed up "
                        f"within {wait:.0f}s. Retry shortly, or raise the "
                        "wrapper's *_MAX_CONCURRENT setting.",
                        retry_after=min(60.0, max(5.0, wait / 10)),
                    )
                if self._freed is None:
                    self._freed = asyncio.Event()
                freed = self._freed
                try:
                    await asyncio.wait_for(freed.wait(), timeout=remaining)
                except TimeoutError:
                    pass
                continue

            state.active += 1
            try:
                start = getattr(state.client, "start", None)
                if start is not None:
                    await start()
            except asyncio.CancelledError:
                self._release(state)
                raise
            except Exception as exc:
                self._release(state)
                if account_id is not None:
                    raise
                self.note_failure(state.id, exc)
                skipped.add(state.id)
                start_error = exc
                logger.warning(f"Account {state.id} would not start ({exc}); trying the next.")
                continue
            return state

    def _release(self, state: AccountState) -> None:
        """Give a slot back. Synchronous, so it cannot be skipped by a cancellation."""
        state.active = max(0, state.active - 1)
        if self._freed is not None:
            self._freed.set()
            self._freed = asyncio.Event()

    async def run(
        self,
        op: "Callable[[Any], Awaitable[T]]",
        *,
        account_id: str | None = None,
        attempts: int = 2,
        wait: float | None = None,
    ) -> T:
        """Run `op(client)` on a leased account, falling back once on failure.

        * A caller error (4xx, prompt too long, unknown account) is raised at
          once - another attempt would only repeat it.
        * A signed-out account is set aside and the next one tried; it does not
          use up an attempt, because it is cheap to skip and says nothing about
          the others. When every account turns out signed out the caller gets
          `SignedOutError`, the one failure that needs a person.
        * Anything else is noted against the account and retried once, on a
          *different* account when there is one. A named account is never
          swapped for another; it is only retried after a crash, which the
          client recovers from by relaunching its browser.
        """
        tried: set[str] = set()
        failures: list[tuple[str, BaseException]] = []
        budget = max(1, attempts)
        while budget > 0:
            exclude: set[str] = set() if account_id is not None else set(tried)
            last = failures[-1][1] if failures else None
            if (
                account_id is None
                and last is not None
                and is_crash(last)
                and not self._usable(None, exclude)
            ):
                # Only the crashed account is left: it relaunches on next use.
                exclude.discard(failures[-1][0])
            try:
                async with self.lease(account_id, exclude=exclude, wait=wait) as client:
                    try:
                        result = await op(client)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        if is_caller_error(exc):
                            raise
                        self.note_failure(client.id, exc)
                        failures.append((client.id, exc))
                        tried.add(client.id)
                        if not is_signed_out(exc):
                            budget -= 1
                            if not is_crash(exc):
                                self.states[client.id].demoted_until = (
                                    time.monotonic() + self.demote_seconds
                                )
                        logger.warning(f"Account {client.id} failed ({exc}); {budget} attempt(s) left.")
                        if account_id is not None and not is_crash(exc):
                            break
                        continue
                    self.note_success(client.id)
                    return result
            except (NoAccountAvailableError, SignedOutError):
                if failures:
                    break
                raise
            except Exception as exc:
                # A start failure surfaced by `lease` (see `_claim`): already
                # noted against its account, and nothing else was left to try.
                if failures and not is_caller_error(exc):
                    break
                raise

        every_one_signed_out = all(is_signed_out(exc) for _, exc in failures)
        if every_one_signed_out and not self._usable(
            account_id, tried if account_id is None else set()
        ):
            raise SignedOutError(
                "Signed out: " + "; ".join(f"{key}: {exc}" for key, exc in failures)
            ) from failures[-1][1]
        raise failures[-1][1]

    def note_success(self, account_id: str) -> None:
        """A request went through: whatever was wrong with the account is over."""
        state = self.states.get(account_id)
        if state is None:
            return
        state.ok_at = time.time()
        state.signed_out = False
        state.last_error = None
        state.cooldown_until = 0.0
        state.demoted_until = 0.0

    async def _pace(self) -> None:
        """A short random gap between submissions.

        Deterministic Playwright timing is itself a signal; a uniform cadence is
        what a bot-scoring system is looking for. Always on, and cheap.
        """
        low, high = self.pacing
        if high > 0:
            await asyncio.sleep(random.uniform(low, high))

    def explain(self) -> str:
        parts = []
        for state in self.states.values():
            if state.flagged:
                hours = (state.flagged_until - time.time()) / 3600
                parts.append(f"{state.id}: flagged for {hours:.1f}h ({state.flag_reason})")
            elif state.cooling:
                left = int(state.cooldown_until - time.monotonic())
                parts.append(f"{state.id}: cooling for {left}s ({state.last_error})")
            else:
                parts.append(f"{state.id}: ready")
        return "; ".join(parts)

    def note_failure(self, account_id: str, error: BaseException) -> None:
        """Record a failure, cooling the account off if the provider pushed back.

        Only a rejection cools an account. An ordinary error - a timeout, a
        selector change - would otherwise take a perfectly good account out of
        rotation for the better part of an hour.
        """
        state = self.states.get(account_id)
        if state is None:
            return
        state.last_error = str(error)[:300]
        state.signed_out = is_signed_out(error)
        if state.signed_out:
            # A stale or signed-out session is not the provider pushing back, but
            # it is just as unusable - and retrying it every request would make
            # every request slow. Rest it for a short while instead.
            state.cooldown_until = time.monotonic() + min(300.0, self.cooldown_seconds)
            return
        if looks_flagged(error):
            self.flag(account_id, str(error))
            return
        if looks_rejected(error):
            state.cooldown_until = time.monotonic() + self.cooldown_seconds
            logger.warning(
                f"The provider rejected account {account_id}; cooling it for "
                f"{int(self.cooldown_seconds)}s rather than retrying, which would "
                "only raise its score further."
            )

    # -- reporting ---------------------------------------------------------

    async def credits(self, *, max_age: float = 60.0) -> dict[str, int | None]:
        """Each account's balance, read at most once a minute.

        Reading a balance costs a page load, so it is cached and never done on the
        generation path.
        """
        now = time.monotonic()
        results: dict[str, int | None] = {}
        for account_id, state in self.states.items():
            cached = self._credits.get(account_id)
            if cached and now - cached[0] < max_age:
                results[account_id] = cached[1]
                continue
            reader = getattr(state.client, "credits", None)
            value = await reader() if reader else None
            self._credits[account_id] = (now, value)
            results[account_id] = value
        return results

    async def report(self) -> dict[str, Any]:
        """Every account's health and balance, plus the combined total."""
        balances = await self.credits()
        accounts = []
        for account_id, state in self.states.items():
            health = state.client.state()
            accounts.append(
                {
                    "id": account_id,
                    "label": getattr(state.account, "label", account_id),
                    "email": getattr(state.account, "email", None),
                    "ready": bool(health.get("ready")) and not state.cooling,
                    "credits": balances.get(account_id),
                    "project_url": getattr(state.client, "project_url", None),
                    "profile": (
                        str(state.account.cookie_file.parent) if state.account else None
                    ),
                    "cooling": state.cooling,
                    "detail": state.last_error or health.get("detail"),
                }
            )
        known = [value for value in balances.values() if value is not None]
        return {
            "accounts": accounts,
            "total_credits": sum(known) if known else None,
            # False whenever any account's balance could not be read, so a partial
            # sum is never mistaken for the real total.
            "credits_complete": len(known) == len(self.states) and bool(self.states),
        }

    async def health(self) -> dict[str, Any]:
        """The wrapper is healthy when at least one account can take work.

        Deliberately does not start anything: health is polled, and launching one
        browser per account on every poll would be far more expensive than the
        question deserves. Each account reports from its cookie jar until it has
        actually been used.
        """
        accounts = []
        for state in self.states.values():
            entry = await asyncio.to_thread(state.client.state)
            entry["cooling"] = state.cooling
            if state.last_error:
                entry["detail"] = state.last_error
            accounts.append(entry)
        ready = any(entry.get("ready") and not entry["cooling"] for entry in accounts)
        # Every account's own reason, not just "unavailable": with a pool, "which
        # one is broken and why" is the only useful form of the answer.
        reasons = "; ".join(
            f"{entry['account']}: {entry['detail']}"
            for entry in accounts
            if entry.get("detail")
        )
        return {
            "status": "ok" if ready else "unavailable",
            "ready": ready,
            "accounts": accounts,
            "detail": None
            if ready
            else (reasons or self._nothing_configured()),
        }

    # -- an operator's sign-in --------------------------------------------

    async def suspend(self, account_id: str) -> Any:
        """Close this account's client and keep it closed until `resume()`.

        Returns the client, whose `profile_dir` the caller may now open in a
        browser of its own. Waits for in-flight leases to drain first: closing a
        browser under a request would fail that request for no reason.
        """
        state = self.states[account_id]
        state.suspended = True
        for _ in range(600):
            if state.active == 0:
                break
            await asyncio.sleep(0.1)
        await state.client.close()
        return state.client

    def resume(self, account_id: str) -> None:
        """Let this account be used again; the next request starts it afresh."""
        state = self.states[account_id]
        state.suspended = False
        self.note_source_changed(account_id)

    def note_source_changed(self, account_id: str) -> None:
        """The account's source profile was just re-imported or signed in.

        Forget what was held against it: a signed-out verdict, a cooldown from a
        rejection, a demotion. The client is told too when it knows how to act on
        it (Gemini re-reads its cookies; a browser client drops its backoff).
        """
        state = self.states.get(account_id)
        if state is None:
            return
        state.signed_out = False
        state.last_error = None
        state.cooldown_until = 0.0
        state.demoted_until = 0.0
        # The verdict described the session this replaces. Kept, it outranked
        # every other field on the dashboard and read "signed out" after a
        # sign-in that worked, until someone pressed Check now.
        if getattr(state, "verdict", None) is not None:
            state.verdict = None
            state.verdict_at = 0.0
        hook = getattr(state.client, "note_source_changed", None)
        if hook is not None:
            hook()

    def adopt_new(self) -> list[str] | None:
        """Load accounts signed in since start, without restarting the gateway.

        A new sign-in used to `SIGINT` the whole gateway so the pools would be
        rebuilt — four restarts in a day on nova, each killing whatever Flow
        was rendering and every job queued in memory (2026-10-18). Returns the
        ids added, or None when this pool cannot add accounts live (it has no
        `discover`, or it is the single unattached client a pool with no
        accounts falls back to) and only a restart will do.
        """
        if self.discover is None or self.client_factory is None:
            return None
        if any(state.account is None for state in self.states.values()):
            return None
        added: list[str] = []
        for account in self.discover():
            if account.id in self.states:
                continue
            state = AccountState(client=self.client_factory(account))
            self.states[account.id] = state
            self._order.append(account.id)
            for hook in self.on_add:
                try:
                    hook(state)
                except Exception as exc:  # noqa: BLE001 - one hook must not lose the account
                    logger.warning(f"pool: setting up the new account {account.id} failed: {exc}")
            added.append(account.id)
        if added:
            # Flags and missing capabilities may already be on disk for it.
            self._load_flags()
            self._load_missing()
        return added

    async def close(self) -> None:
        for state in self.states.values():
            await state.client.close()


__all__ = [
    "FLAG_MARKERS",
    "AccountPool",
    "AccountState",
    "NoAccountAvailableError",
    "PoolBusyError",
    "SignedOutError",
    "is_caller_error",
    "is_crash",
    "is_signed_out",
    "looks_flagged",
    "looks_rejected",
]
