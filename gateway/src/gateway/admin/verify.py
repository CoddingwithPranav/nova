"""Actually trying every account, one at a time, and remembering what happened.

The roster (`GET /admin/sessions/accounts`) is a cached read — every client's
`state()` says of itself "without doing any work" — so it cannot answer the one
question an operator asks of it. On nova it reported all nineteen Gemini
accounts as `ready: true` while fifteen of them carried "cookies have expired"
in the very same row, and reported fourteen Flow accounts as needing a sign-in
when what they needed was a project. Pressing Refresh re-read the same guess.

A truthful answer costs a page load per browser account, so it cannot be a
request: a response idle for 100 s behind Cloudflare is a 524, and the lab's own
roster call gives up at 120 s. So it is a pass with an id, polled — the shape
the gateway already uses for a Flow render.

Three rules the pass obeys, each one paid for:

* **Gemini first.** It is plain HTTP on the cookie jar, so it answers in
  seconds — and because Flow reads the *same* jar, it answers "is this profile
  signed in to Google" for both before a single browser opens.
* **One account at a time.** A profile is a browser lock; two probes on one
  profile is the lock error, not two answers.
* **Never renew, never interrupt.** A probe that finds a busy profile reports
  `busy` and moves on. Renewal rotates the Google session, which is what signed
  real accounts out in September, so no probe may do it.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from typing import Any

from gemini_webapi import logger

# Providers in the order they are probed: the cheap one that answers the Google
# question first, then the ones that each cost a page load.
ORDER = ("gemini", "flow", "chatgpt", "qwen")


_PROBE_GATE: tuple[asyncio.AbstractEventLoop, asyncio.Semaphore] | None = None


def probe_gate() -> asyncio.Semaphore:
    """One browser probe at a time across the gateway — Check now and Check all alike.

    Made on first use, inside the running loop. Each cold probe starts a
    Firefox, and several at once (the dashboard, the phone and the nightly pass
    all ask) stacked them in a 4 GiB container.
    """
    global _PROBE_GATE
    loop = asyncio.get_running_loop()
    if _PROBE_GATE is None or _PROBE_GATE[0] is not loop:
        _PROBE_GATE = (loop, asyncio.Semaphore(1))
    return _PROBE_GATE[1]


class VerifyPass:
    """One run over every account, and its results so far."""

    def __init__(self, targets: list[tuple[str, str, Any]]) -> None:
        self.id = uuid.uuid4().hex[:12]
        self.started_at = time.time()
        self.finished_at: float | None = None
        self.total = len(targets)
        self.running: str | None = None
        self.results: list[dict[str, Any]] = []
        self._targets = targets
        self._task: asyncio.Task[None] | None = None

    def describe(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "done": len(self.results),
            "total": self.total,
            "running": self.running,
            "finished": self.finished_at is not None,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "results": self.results,
        }

    def start(self) -> None:
        self._task = asyncio.create_task(self._run(), name=f"admin-verify-{self.id}")

    def cancel(self) -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()

    async def _run(self) -> None:
        try:
            for provider, account_id, state in self._targets:
                self.running = f"{provider}/{account_id}"
                async with probe_gate():
                    self.results.append(await self._probe(provider, account_id, state))
        except asyncio.CancelledError:
            logger.info(f"admin: verify {self.id} cancelled after {len(self.results)} of {self.total}")
            raise
        finally:
            self.running = None
            self.finished_at = time.time()

    async def _probe(self, provider: str, account_id: str, state: Any) -> dict[str, Any]:
        """One account, reported however it goes — a pass never fails as a whole."""
        row: dict[str, Any] = {"provider": provider, "account": account_id}
        probe = getattr(state.client, "probe", None)
        if probe is None:
            # Nothing to try this account with. Said plainly rather than
            # guessed at: an unverified account is not a working one.
            return {**row, "verdict": "unverified", "detail": f"{provider} cannot be probed"}
        if state.suspended or state.busy:
            return {**row, "verdict": "busy", "detail": "a browser is open or a job is running on this account"}
        try:
            answer = await probe()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - one bad account must not end the pass
            logger.warning(f"admin: verify {provider}/{account_id} raised: {exc}")
            return {**row, "verdict": "error", "detail": str(exc)}
        verdict = str(answer.get("verdict", "error"))
        # `busy` is the one verdict that must not be written onto the account:
        # it describes the moment, not the session, and overwriting a good
        # state with it would make a working account look broken.
        if verdict != "busy":
            state.verdict = verdict
            state.verdict_at = time.time()
            state.last_error = answer.get("detail") or None
            state.signed_out = verdict == "signed_out"
        return {**row, **answer, "verdict": verdict}


def targets_of(pools: dict[str, Any]) -> list[tuple[str, str, Any]]:
    """Every account to try, cheapest provider first."""
    targets: list[tuple[str, str, Any]] = []
    for slug in ORDER:
        pool = pools.get(slug)
        if pool is None:
            continue
        for account_id, state in pool.states.items():
            targets.append((slug, account_id, state))
    return targets
