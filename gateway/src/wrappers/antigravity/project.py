"""Which Google Cloud project a request is billed to.

Antigravity wants a `project` on every call. Consumer accounts get a *managed*
project from `loadCodeAssist`; one that has none is onboarded onto the free
tier; business accounts that return nothing fall back to the CLI's hardcoded
id. The answer is cached per credential for 30 minutes, and the discovered ids
are written back into the packed refresh token so a restart skips all of this.
"""

import asyncio
import json
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from core.firefox.profiles import logger

from . import constants
from .oauth import RefreshParts, format_refresh, parse_refresh
from .transport import Response, Sender, send

CACHE_TTL = 30 * 60
ONBOARD_ATTEMPTS = 10
ONBOARD_DELAY = 5.0


@dataclass(frozen=True)
class ProjectContext:
    effective_project_id: str
    # The packed refresh string with whatever was discovered folded in.
    refresh: str | None
    managed_project_id: str | None = None
    tier_id: str | None = None


def bootstrap_headers(access_token: str) -> dict[str, str]:
    return {
        "User-Agent": constants.user_agent(),
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
        "Accept-Encoding": "gzip",
    }


def _managed_id(payload: Any) -> str | None:
    if not isinstance(payload, dict):
        return None
    project = payload.get("cloudaicompanionProject")
    if isinstance(project, str) and project:
        return project
    if isinstance(project, dict) and isinstance(project.get("id"), str) and project["id"]:
        return project["id"]
    return None


def _default_tier(payload: Any) -> str | None:
    tiers = payload.get("allowedTiers") if isinstance(payload, dict) else None
    if not isinstance(tiers, list) or not tiers:
        return None
    for tier in tiers:
        if isinstance(tier, dict) and tier.get("isDefault"):
            return tier.get("id")
    first = tiers[0]
    return first.get("id") if isinstance(first, dict) else None


async def _json(response: Response) -> Any:
    try:
        return await response.json()
    except ValueError:
        return None


class ProjectResolver:
    def __init__(
        self,
        sender: Sender = send,
        *,
        now: Callable[[], float] = time.time,
        sleep: Callable[[float], Any] = asyncio.sleep,
        timeout: float = 10.0,
    ) -> None:
        self._send = sender
        self._now = now
        self._sleep = sleep
        self._timeout = timeout
        self._cache: dict[str, tuple[float, ProjectContext]] = {}
        self._pending: dict[str, asyncio.Future[ProjectContext]] = {}
        self._provision_failed: set[str] = set()

    def invalidate(self, key: str | None = None) -> None:
        if key is None:
            self._cache.clear()
            self._provision_failed.clear()
        else:
            self._cache.pop(key, None)
            self._provision_failed.discard(key)

    async def load_code_assist(self, access_token: str) -> Any:
        body = json.dumps({"metadata": constants.load_code_assist_metadata()})
        for endpoint in constants.ENDPOINTS:
            try:
                response = await self._send(
                    f"{endpoint}/v1internal:loadCodeAssist",
                    body,
                    bootstrap_headers(access_token),
                    header_timeout=self._timeout,
                    idle_timeout=self._timeout,
                )
            except Exception as exc:  # noqa: BLE001 - try the next endpoint
                logger.debug(f"loadCodeAssist failed at {endpoint}: {exc}")
                continue
            if not response.ok:
                response.close()
                continue
            return await _json(response)
        return None

    async def discover_project_id(self, access_token: str) -> str:
        """Used at sign-in: the managed project id, or '' when Google has none."""
        return _managed_id(await self.load_code_assist(access_token)) or ""

    async def onboard(self, access_token: str, tier_id: str) -> str | None:
        body = json.dumps({"tierId": tier_id})
        endpoints = dict.fromkeys((constants.ENDPOINT_PROD, *constants.ENDPOINTS))
        for endpoint in endpoints:
            for _ in range(ONBOARD_ATTEMPTS):
                try:
                    response = await self._send(
                        f"{endpoint}/v1internal:onboardUser",
                        body,
                        bootstrap_headers(access_token),
                        header_timeout=self._timeout,
                        idle_timeout=self._timeout,
                    )
                except Exception as exc:  # noqa: BLE001 - next endpoint
                    logger.debug(f"onboardUser failed at {endpoint}: {exc}")
                    break
                if not response.ok:
                    response.close()
                    break
                payload = await _json(response)
                if isinstance(payload, dict) and payload.get("done"):
                    managed = (
                        ((payload.get("response") or {}).get("cloudaicompanionProject") or {}).get("id")
                        if isinstance(payload.get("response"), dict)
                        else None
                    )
                    return managed or None
                await self._sleep(ONBOARD_DELAY)
        return None

    async def ensure(self, key: str, access_token: str, refresh: str | None) -> ProjectContext:
        """The project for this credential; coalesces concurrent callers."""
        cached = self._cache.get(key)
        if cached and self._now() - cached[0] < CACHE_TTL:
            return cached[1]
        pending = self._pending.get(key)
        if pending is not None:
            return await pending
        loop = asyncio.get_running_loop()
        future: asyncio.Future[ProjectContext] = loop.create_future()
        self._pending[key] = future
        try:
            result = await self._resolve(key, access_token, refresh)
            self._cache[key] = (self._now(), result)
            future.set_result(result)
            return result
        except BaseException as exc:
            future.set_exception(exc)
            # Waiters re-raise it themselves; nobody else needs the "never
            # retrieved" warning.
            future.exception()
            raise
        finally:
            self._pending.pop(key, None)

    async def _resolve(self, key: str, access_token: str, refresh: str | None) -> ProjectContext:
        parts = parse_refresh(refresh) if refresh else RefreshParts("")
        if parts.managed_project_id:
            return ProjectContext(parts.managed_project_id, refresh, parts.managed_project_id)

        def packed(managed: str) -> str | None:
            if not parts.refresh_token:
                return None
            return format_refresh(RefreshParts(parts.refresh_token, parts.project_id, managed))

        if key in self._provision_failed:
            return ProjectContext(parts.project_id or constants.DEFAULT_PROJECT_ID, refresh)

        payload = await self.load_code_assist(access_token)
        tier = (payload or {}).get("currentTier", {}).get("id") if isinstance(payload, dict) else None
        managed = _managed_id(payload)
        if managed:
            return ProjectContext(managed, packed(managed), managed, tier)
        provisioned = await self.onboard(
            access_token, _default_tier(payload) or constants.DEFAULT_TIER_ID
        )
        if provisioned:
            return ProjectContext(provisioned, packed(provisioned), provisioned, tier)
        self._provision_failed.add(key)
        return ProjectContext(parts.project_id or constants.DEFAULT_PROJECT_ID, refresh, None, tier)


__all__ = ["CACHE_TTL", "ProjectContext", "ProjectResolver", "bootstrap_headers"]
