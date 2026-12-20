"""Keep every browser-backed provider warm between requests, without sending a message.

Each round calls every warm wrapper's `GET /health?deep=1` through its runtime:

* ChatGPT and Qwen load their home page in a throwaway tab (rate-limited inside
  each client), which proves the session and keeps the wrapper profile's own
  cookies and Cloudflare clearance fresh. A dead browser is relaunched.
* Gemini re-reads a degraded session and warms Firefox up if it has to. Cookie
  *rotation* stays with `core.google_session.keeper`, the one party allowed to
  rotate a Google login - adding a second rotator is what used to sign the
  user's Firefox out.
* Google AI Mode asks the extension to probe its tab.

The first round also starts wrappers that have not been used yet, so the first
real request finds a warm browser. Rounds are spaced by `interval` +/- 20%,
because a fixed cadence is itself a signal (AGENTS.md lesson 75). Nothing here
raises: a provider that fails or hangs is recorded and the round moves on.
"""

import asyncio
import random
import time
from typing import Any

from core.firefox.profiles import logger

JITTER = 0.2


# The wrappers worth keeping warm: everything that holds a browser or a Google
# session. Antigravity is a token-based HTTP client and needs no warming.
WARM_SERVICES = ("chatgpt", "qwen", "gemini")


class KeepAlive:
    def __init__(
        self,
        runtimes: dict[str, Any],
        services: tuple[str, ...],
        *,
        interval: float,
        timeout: float = 90.0,
    ) -> None:
        self.runtimes = runtimes
        self.services = tuple(slug for slug in services if slug in runtimes)
        self.interval = interval
        self.timeout = timeout
        self.status: dict[str, dict[str, Any]] = {}
        self.rounds = 0
        self._task: asyncio.Task[None] | None = None
        self._inflight: dict[str, asyncio.Task[dict[str, Any]]] = {}

    def next_delay(self) -> float:
        return self.interval * random.uniform(1 - JITTER, 1 + JITTER)

    async def _probe(self, slug: str) -> dict[str, Any]:
        runtime = self.runtimes[slug]
        await runtime.start()
        response = await runtime.client.get("/health", params={"deep": "1"})
        try:
            body = response.json()
        except ValueError:
            body = {"detail": response.text[:300]}
        return {
            "ready": response.status_code == 200 and bool(body.get("ready", True)),
            "signed_out": bool(body.get("signed_out")),
            "detail": body.get("detail") or body.get("error"),
            "accounts": [
                {
                    key: account.get(key)
                    for key in ("account", "ready", "started", "signed_out", "cooling", "active", "detail")
                    if key in account
                }
                for account in body.get("accounts") or []
                if isinstance(account, dict)
            ],
        }

    async def check(self, slug: str) -> dict[str, Any]:
        """One provider's health, bounded by `timeout` - without cancelling it.

        Cancelling a wrapper's startup or recovery half-way could leave it
        half-started, so a slow check is left to finish in the background and
        this round reports it as slow. The next round skips a provider whose
        previous check is still running rather than stacking another on it.
        """
        started = time.monotonic()
        entry: dict[str, Any] = {"checked_at": time.time()}
        task = self._inflight.get(slug)
        if task is None or task.done():
            task = asyncio.create_task(self._probe(slug), name=f"keep-alive-{slug}")
            self._inflight[slug] = task
        done, _ = await asyncio.wait({task}, timeout=self.timeout)
        if not done:
            entry.update(
                ready=False,
                signed_out=False,
                detail=f"The health check has not answered within {self.timeout:.0f}s.",
            )
        elif task.cancelled():
            entry.update(ready=False, signed_out=False, detail="The health check was cancelled.")
        elif (exc := task.exception()) is not None:
            entry.update(ready=False, signed_out=False, detail=f"{type(exc).__name__}: {exc}")
        else:
            entry.update(task.result())
        entry["latency_ms"] = int((time.monotonic() - started) * 1000)
        self.status[slug] = entry
        if not entry["ready"]:
            logger.warning(f"Keep-alive: {slug} is not ready - {entry.get('detail')}")
        return entry

    async def tick(self) -> dict[str, dict[str, Any]]:
        await asyncio.gather(*(self.check(slug) for slug in self.services))
        self.rounds += 1
        return self.status

    async def run(self, *, first_delay: float = 5.0) -> None:
        await asyncio.sleep(first_delay)
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - the loop must survive anything
                logger.warning(f"Keep-alive round failed: {exc}")
            await asyncio.sleep(self.next_delay())

    def start(self) -> None:
        if self.interval > 0 and self._task is None:
            self._task = asyncio.create_task(self.run(), name="keep-alive")

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        for task in self._inflight.values():
            task.cancel()
        self._inflight.clear()


__all__ = ["KeepAlive"]
