"""One model call, end to end: credential -> token -> project -> envelope -> stream.

What the gateway owns per credential (a stored account or a caller's token):

* a queue - one request at a time, at least `min_interval` apart, because the
  CLI never runs an account in parallel and neither should we;
* a cooldown - a 429 with `Retry-After` parks the account for that long and
  every caller gets the same 429 back at once instead of waiting;
* a token cache - refreshes are coalesced, and one 401 buys exactly one forced
  refresh and resend, never a loop;
* a project - discovered once, then folded back into the stored refresh token.

There is deliberately no account rotation. The account a caller chose (or the
default) is the account that answers, and if it cannot, the caller hears why.
"""

import asyncio
import json
import time
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from typing import Any

from core.firefox.profiles import logger

from . import constants
from .accounts import AccountStore
from .credentials import Credential
from .errors import (
    AccountAccessError,
    AccountAuthenticationError,
    AccountCooldownError,
    AccountRequestTimeoutError,
    UpstreamUnavailableError,
)
from .models import Resolved, resolve
from .oauth import OAuthClient, RefreshParts, format_refresh, parse_refresh
from .project import ProjectResolver, bootstrap_headers
from .session import SessionStore, order_request, request_metadata
from .transforms import (
    apply_claude_transforms,
    deep_copy,
    normalize_gemini_tools,
    sanitize_cross_model,
)
from .transport import Response, Sender, TransportError, TransportTimeout, send

TOKEN_SKEW = 60.0
AVAILABILITY_TTL = 5 * 60


@dataclass
class Auth:
    access: str
    expires: float
    refresh: str | None  # packed


@dataclass
class ChatResult:
    response: Response
    requested_model: str
    effective_model: str
    credential_key: str
    account_id: str | None


def build_envelope(
    payload: dict[str, Any], resolved: Resolved, project: str, session: Any, timestamp: int
) -> dict[str, Any]:
    request = deep_copy(payload)
    generation = dict(request.get("generationConfig") or {})
    if resolved.thinking_level:
        generation["thinkingConfig"] = {"includeThoughts": True, "thinkingLevel": resolved.thinking_level}
    elif resolved.thinking_budget is not None:
        generation["thinkingConfig"] = {"includeThoughts": True, "thinkingBudget": resolved.thinking_budget}
    if generation:
        request["generationConfig"] = generation

    sanitize_cross_model(request, target_model=resolved.actual_model)
    if "claude" in resolved.actual_model.lower():
        apply_claude_transforms(request, model=resolved.actual_model, thinking_budget=resolved.thinking_budget)
    else:
        normalize_gemini_tools(
            request, move_numeric_constraints=resolved.actual_model.lower().startswith("gpt-")
        )
        if any(isinstance(tool, dict) and "google_search" in tool for tool in payload.get("tools") or []):
            request["tools"] = [{"google_search": {}}]

    metadata = request_metadata(session, request, resolved.actual_model, timestamp)
    request["sessionId"] = metadata["sessionId"]
    request["labels"] = metadata["labels"]
    return {
        "project": project,
        "requestId": metadata["requestId"],
        "request": order_request(request),
        "model": resolved.actual_model,
        "userAgent": "antigravity",
        "requestType": "agent",
    }


class Gateway:
    def __init__(
        self,
        accounts: AccountStore,
        *,
        oauth: OAuthClient | None = None,
        projects: ProjectResolver | None = None,
        sender: Sender = send,
        now: Callable[[], float] = time.time,
        sleep: Callable[[float], Any] = asyncio.sleep,
        min_interval: float = 1.0,
        upstream_timeout: float = 60.0,
        request_timeout: float = 300.0,
    ) -> None:
        self.accounts = accounts
        self.oauth = oauth or OAuthClient()
        self.projects = projects or ProjectResolver(sender, now=now, sleep=sleep)
        self._send = sender
        self._now = now
        self._sleep = sleep
        self.min_interval = min_interval
        self.upstream_timeout = upstream_timeout
        self.request_timeout = request_timeout
        self._auth: dict[str, Auth] = {}
        self._refreshing: dict[str, asyncio.Future[Auth]] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._last_started: dict[str, float] = {}
        self._cooldowns: dict[str, float] = {}
        self._available_until: dict[str, float] = {}
        self.sessions = SessionStore(now=now)

    # -- public -----------------------------------------------------------------------

    async def chat(self, request: dict[str, Any], credential: Credential, payload: dict[str, Any]) -> ChatResult:
        """Send one completion. `payload` is the Gemini request from the codec.

        The returned response's body holds the credential's queue slot until it
        is fully read or closed.
        """
        resolved = resolve(request["model"], request.get("reasoning_effort"))
        release = await self._acquire(credential.key)
        started = self._now()
        try:
            auth = await self._auth_for(credential, force=False)
            project = await self._project_for(credential, auth)
            session_key = (request.get("user") or "").strip() or None
            session, timestamp = self.sessions.begin(session_key or f"anon-{id(request)}-{timestamp_ms(started)}")
            envelope = build_envelope(payload, resolved, project, session, timestamp)
            response = await self._send_with_fallback(envelope, auth)
            if response.status == 401:
                response.close()
                auth = await self._auth_for(credential, force=True)
                project = await self._project_for(credential, auth)
                envelope = build_envelope(payload, resolved, project, session, timestamp)
                response = await self._send_with_fallback(envelope, auth)
            if response.status == 429:
                self._record_cooldown(credential.key, response.header("retry-after"))
        except BaseException:
            release()
            raise
        deadline = started + self.request_timeout
        return ChatResult(
            response=self._releasing(response, release, deadline),
            requested_model=request["model"],
            effective_model=resolved.actual_model,
            credential_key=credential.key,
            account_id=credential.account_id,
        )

    async def quota(self, credential: Credential) -> dict[str, Any]:
        auth = await self._auth_for(credential, force=False)
        await self._project_for(credential, auth)
        parts = parse_refresh(auth.refresh) if auth.refresh else RefreshParts("")
        context = await self.projects.ensure(credential.key, auth.access, auth.refresh)
        candidates = [
            project for project in (parts.managed_project_id or context.managed_project_id, parts.project_id)
            if project
        ] or [context.effective_project_id]
        errors: list[str] = []
        forbidden = False
        for project in dict.fromkeys(candidates):
            for endpoint in constants.ENDPOINTS:
                try:
                    response = await self._send(
                        f"{endpoint}/v1internal:retrieveUserQuotaSummary",
                        json.dumps({"project": project}),
                        bootstrap_headers(auth.access),
                        header_timeout=self.upstream_timeout,
                        idle_timeout=self.upstream_timeout,
                    )
                except Exception as exc:  # noqa: BLE001 - next endpoint
                    errors.append(f"{endpoint}: {exc}")
                    continue
                if response.ok:
                    try:
                        summary = await response.json()
                    except ValueError:
                        errors.append(f"{endpoint}: quota answer was not JSON")
                        continue
                    return {"account_id": credential.account_id, "project": project, "summary": summary}
                text = await response.text()
                errors.append(f"{endpoint} {response.status}: {text[:200]}")
                if response.status in (401, 403):
                    forbidden = True
                    break
        if forbidden:
            raise AccountAccessError(RuntimeError("; ".join(errors)))
        raise UpstreamUnavailableError("; ".join(errors) or "Quota could not be read")

    async def ensure_available(self, credential: Credential) -> None:
        if self._available_until.get(credential.key, 0) > self._now():
            return
        await self.quota(credential)
        self._available_until[credential.key] = self._now() + AVAILABILITY_TTL

    async def readiness(self) -> dict[str, Any]:
        data = []
        recommended = None
        for account in self.accounts.list():
            if not account["enabled"] or account["verification_required"] or account["account_ineligible"]:
                continue
            cooldown = self._cooldowns.get(account["id"])
            if cooldown and cooldown > self._now():
                data.append({"id": account["id"], "ready": False, "cooldown_until": cooldown})
                continue
            credential = Credential(
                key=account["id"], account_id=account["id"],
                refresh=self.accounts.get(account["id"]).packed_refresh(),
            )
            try:
                quota = await self.quota(credential)
                data.append({"id": account["id"], "ready": True, "cooldown_until": None, "quota": quota})
                if recommended is None or account["is_default"]:
                    recommended = account["id"]
            except Exception as exc:  # noqa: BLE001 - reported per account
                data.append({"id": account["id"], "ready": False, "cooldown_until": None, "error": str(exc)})
        return {"data": data, "recommended_account_id": recommended}

    def cooldown_until(self, key: str) -> float | None:
        until = self._cooldowns.get(key)
        return until if until and until > self._now() else None

    # -- auth ---------------------------------------------------------------------------

    async def _auth_for(self, credential: Credential, *, force: bool) -> Auth:
        cached = self._auth.get(credential.key)
        if not force and cached and cached.expires > self._now() + TOKEN_SKEW:
            return cached
        if not force and credential.access and (credential.access_expires or 0) > self._now() + TOKEN_SKEW:
            auth = Auth(credential.access, credential.access_expires or 0, credential.refresh)
            self._auth[credential.key] = auth
            return auth
        refresh_packed = credential.refresh or (cached.refresh if cached else None)
        if not refresh_packed:
            if credential.access and not force:
                return Auth(credential.access, self._now() + TOKEN_SKEW * 2, None)
            raise AccountAuthenticationError(RuntimeError("no refresh token available"))
        pending = self._refreshing.get(credential.key)
        if pending is not None:
            return await pending
        loop = asyncio.get_running_loop()
        future: asyncio.Future[Auth] = loop.create_future()
        self._refreshing[credential.key] = future
        try:
            parts = parse_refresh(refresh_packed)
            try:
                tokens = await self.oauth.refresh(parts.refresh_token)
            except Exception as exc:
                raise AccountAuthenticationError(exc) from exc
            packed = format_refresh(
                RefreshParts(tokens.refresh or parts.refresh_token, parts.project_id, parts.managed_project_id)
            )
            auth = Auth(tokens.access, tokens.expires, packed)
            self._auth[credential.key] = auth
            if credential.account_id and tokens.refresh != parts.refresh_token:
                await self.accounts.update_credentials(credential.account_id, refresh_token=tokens.refresh)
            future.set_result(auth)
            return auth
        except BaseException as exc:
            future.set_exception(exc)
            # Waiters re-raise it themselves; nobody else needs the "never
            # retrieved" warning.
            future.exception()
            raise
        finally:
            self._refreshing.pop(credential.key, None)

    async def _project_for(self, credential: Credential, auth: Auth) -> str:
        context = await self.projects.ensure(credential.key, auth.access, auth.refresh)
        if context.refresh and context.refresh != auth.refresh:
            auth.refresh = context.refresh
            if credential.account_id:
                parts = parse_refresh(context.refresh)
                await self.accounts.update_credentials(
                    credential.account_id,
                    project_id=parts.project_id,
                    managed_project_id=parts.managed_project_id,
                )
        return context.effective_project_id

    # -- queue, cooldown ------------------------------------------------------------------

    async def _acquire(self, key: str) -> Callable[[], None]:
        lock = self._locks.setdefault(key, asyncio.Lock())
        await lock.acquire()
        until = self._cooldowns.get(key, 0)
        now = self._now()
        if until > now:
            lock.release()
            raise AccountCooldownError(until - now)
        wait = max(0.0, self._last_started.get(key, 0) + self.min_interval - now)
        if wait:
            await self._sleep(wait)
        self._last_started[key] = self._now()
        released = False

        def release() -> None:
            nonlocal released
            if not released:
                released = True
                lock.release()

        return release

    def _record_cooldown(self, key: str, retry_after: str | None) -> None:
        delay = 60.0
        if retry_after:
            if retry_after.strip().isdigit():
                delay = max(1.0, float(retry_after))
            else:
                try:
                    delay = max(1.0, parsedate_to_datetime(retry_after).timestamp() - self._now())
                except (TypeError, ValueError):
                    pass
        self._cooldowns[key] = self._now() + delay

    def _releasing(self, response: Response, release: Callable[[], None], deadline: float) -> Response:
        source = response.aiter_bytes()
        original_close = response.close
        timeout = self.request_timeout

        async def body() -> AsyncIterator[bytes]:
            try:
                while True:
                    remaining = deadline - self._now()
                    if remaining <= 0:
                        raise AccountRequestTimeoutError(timeout)
                    try:
                        chunk = await asyncio.wait_for(source.__anext__(), remaining)
                    except StopAsyncIteration:
                        return
                    except TimeoutError as exc:
                        raise AccountRequestTimeoutError(timeout) from exc
                    except TransportTimeout as exc:
                        raise AccountRequestTimeoutError(self.upstream_timeout) from exc
                    yield chunk
            finally:
                original_close()
                release()

        def close() -> None:
            original_close()
            release()

        return Response(response.status, response.reason, response.headers, body(), close)

    # -- upstream ---------------------------------------------------------------------------

    async def _send_with_fallback(self, envelope: dict[str, Any], auth: Auth) -> Response:
        body = json.dumps(envelope, separators=(",", ":"))
        headers = {
            "Authorization": f"Bearer {auth.access}",
            "Content-Type": "application/json",
            "Accept-Encoding": "gzip",
            "User-Agent": constants.user_agent(),
        }
        failure: Exception | None = None
        for endpoint in constants.ENDPOINTS:
            try:
                response = await self._send(
                    f"{endpoint}/v1internal:streamGenerateContent?alt=sse",
                    body,
                    headers,
                    header_timeout=self.upstream_timeout,
                    idle_timeout=self.upstream_timeout,
                )
            except TransportTimeout as exc:
                raise AccountRequestTimeoutError(self.upstream_timeout) from exc
            except (TransportError, OSError) as exc:
                logger.debug(f"Antigravity {endpoint} failed: {exc}")
                failure = exc
                continue
            if response.status != 404:
                return response
            response.close()
            failure = RuntimeError(f"Antigravity endpoint returned {response.status}")
        raise UpstreamUnavailableError(str(failure) if failure else "All Antigravity endpoints failed")


def timestamp_ms(seconds: float) -> int:
    return int(seconds * 1000)


__all__ = ["Auth", "ChatResult", "Gateway", "build_envelope"]
