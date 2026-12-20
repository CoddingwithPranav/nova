"""Google OAuth for the Antigravity client: PKCE authorise, exchange, refresh.

The PKCE verifier travels inside `state` (base64url JSON), exactly as the CLI
does it, so a callback can be completed by whoever holds the state - the local
listener, or a caller pasting the redirect URL into `POST /auth/callback`.

Refresh tokens are stored *packed*: `refresh|projectId|managedProjectId`. The
two project ids are discovered lazily and ride along so a restart does not
re-run onboarding.
"""

import asyncio
import base64
import contextlib
import hashlib
import json
import secrets
import time
import uuid
import webbrowser
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx

from . import constants

LOGIN_TTL = 10 * 60
CALLBACK_PATH = "/oauth-callback"


@dataclass(frozen=True)
class RefreshParts:
    refresh_token: str
    project_id: str | None = None
    managed_project_id: str | None = None


def parse_refresh(packed: str | None) -> RefreshParts:
    token, project, managed, *_ = (packed or "").split("|") + ["", "", ""]
    return RefreshParts(token, project or None, managed or None)


def format_refresh(parts: RefreshParts) -> str:
    base = f"{parts.refresh_token}|{parts.project_id or ''}"
    return f"{base}|{parts.managed_project_id}" if parts.managed_project_id else base


@dataclass(frozen=True)
class Tokens:
    access: str
    refresh: str
    # Absolute epoch seconds.
    expires: float


def token_expiry(started: float, expires_in: Any) -> float:
    seconds = expires_in if isinstance(expires_in, int | float) else 3600
    return started if seconds <= 0 else started + float(seconds)


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64url_decode(value: str) -> bytes:
    padded = value.replace("-", "+").replace("_", "/")
    padded += "=" * (-len(padded) % 4)
    return base64.b64decode(padded)


def encode_state(verifier: str, project_id: str = "") -> str:
    return _b64url(json.dumps({"verifier": verifier, "projectId": project_id}).encode())


def decode_state(state: str) -> tuple[str, str]:
    parsed = json.loads(_b64url_decode(state))
    verifier = parsed.get("verifier")
    if not isinstance(verifier, str):
        raise TypeError("Missing PKCE verifier in state")
    project = parsed.get("projectId")
    return verifier, project if isinstance(project, str) else ""


@dataclass(frozen=True)
class Authorization:
    url: str
    state: str
    verifier: str
    project_id: str


def authorize(project_id: str = "", *, redirect_uri: str = constants.REDIRECT_URI) -> Authorization:
    verifier = _b64url(secrets.token_bytes(32))
    challenge = _b64url(hashlib.sha256(verifier.encode()).digest())
    state = encode_state(verifier, project_id)
    query = urlencode(
        {
            "client_id": constants.CLIENT_ID,
            "response_type": "code",
            "redirect_uri": redirect_uri,
            "scope": " ".join(constants.SCOPES),
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "state": state,
            "access_type": "offline",
            "prompt": "consent",
        }
    )
    return Authorization(f"{constants.AUTH_URL}?{query}", state, verifier, project_id)


@dataclass(frozen=True)
class Exchange:
    refresh: str  # packed
    access: str
    expires: float
    email: str | None
    label: str | None
    project_id: str


class OAuthClient:
    """The three Google calls. `http` is injectable for tests."""

    def __init__(self, http: httpx.AsyncClient | None = None) -> None:
        self._http = http

    async def _client(self) -> httpx.AsyncClient:
        if self._http is None:
            self._http = httpx.AsyncClient(timeout=30)
        return self._http

    async def refresh(self, refresh_token: str) -> Tokens:
        started = time.time()
        http = await self._client()
        response = await http.post(
            constants.TOKEN_URL,
            data={
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
                "client_id": constants.CLIENT_ID,
                "client_secret": constants.CLIENT_SECRET,
            },
        )
        if response.status_code >= 400:
            raise RuntimeError(
                f"Antigravity token refresh failed ({response.status_code}) - {response.text[:300]}"
            )
        payload = response.json()
        return Tokens(
            access=payload["access_token"],
            refresh=payload.get("refresh_token") or refresh_token,
            expires=token_expiry(started, payload.get("expires_in")),
        )

    async def exchange(
        self,
        code: str,
        state: str,
        *,
        redirect_uri: str = constants.REDIRECT_URI,
        discover_project: Callable[[str], Awaitable[str]] | None = None,
    ) -> Exchange:
        verifier, project_id = decode_state(state)
        started = time.time()
        http = await self._client()
        response = await http.post(
            constants.TOKEN_URL,
            headers={
                "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                "Accept": "*/*",
                "Accept-Encoding": "gzip, deflate, br",
                "User-Agent": constants.TOKEN_EXCHANGE_USER_AGENT,
            },
            data={
                "client_id": constants.CLIENT_ID,
                "client_secret": constants.CLIENT_SECRET,
                "code": code,
                "grant_type": "authorization_code",
                "redirect_uri": redirect_uri,
                "code_verifier": verifier,
            },
        )
        if response.status_code >= 400:
            raise RuntimeError(f"Google refused the authorization code: {response.text[:300]}")
        payload = response.json()
        refresh_token = payload.get("refresh_token")
        if not refresh_token:
            raise RuntimeError("Missing refresh token in response")
        info = await self.userinfo(payload["access_token"])
        if not project_id and discover_project is not None:
            project_id = await discover_project(payload["access_token"]) or ""
        return Exchange(
            refresh=format_refresh(RefreshParts(refresh_token, project_id or None)),
            access=payload["access_token"],
            expires=token_expiry(started, payload.get("expires_in")),
            email=info.get("email"),
            label=(info.get("name") or "").strip() or None,
            project_id=project_id,
        )

    async def userinfo(self, access_token: str) -> dict[str, Any]:
        http = await self._client()
        try:
            response = await http.get(
                constants.USERINFO_URL,
                headers={
                    "Authorization": f"Bearer {access_token}",
                    "User-Agent": constants.TOKEN_EXCHANGE_USER_AGENT,
                },
            )
        except httpx.HTTPError:
            return {}
        return response.json() if response.status_code < 400 else {}


@dataclass
class PendingLogin:
    id: str
    authorization_url: str
    state: str
    created_at: float
    expires_at: float
    status: str = "pending"  # pending | success | failed
    account_id: str | None = None
    email: str | None = None
    error: str | None = None
    done: asyncio.Event = field(default_factory=asyncio.Event)

    def public(self) -> dict[str, Any]:
        body: dict[str, Any] = {
            "id": self.id,
            "status": self.status,
            "authorization_url": self.authorization_url,
            "expires_at": self.expires_at,
        }
        if self.account_id:
            body["account_id"] = self.account_id
        if self.email:
            body["email"] = self.email
        if self.error:
            body["error"] = self.error
        return body


CALLBACK_PAGE = """<!doctype html><meta charset="utf-8"><title>Antigravity</title>
<body style="font-family:sans-serif;background:#111814;color:#f6f8f3;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><h1 style="margin:0 0 .5rem">{title}</h1><p style="color:#c6cec7">{detail}</p></div>
<script>setTimeout(()=>window.close(),1500)</script></body>"""


class LoginManager:
    """Pending logins plus the loopback listener Google redirects to.

    The listener binds 127.0.0.1:51121 only while a login is pending: the port
    is fixed by the OAuth client, and another process (the CLI, the home lab)
    may want it in between.
    """

    def __init__(
        self,
        oauth: OAuthClient,
        on_exchange: Callable[[Exchange], Awaitable[str]],
        *,
        port: int = 51121,
        discover_project: Callable[[str], Awaitable[str]] | None = None,
        now: Callable[[], float] = time.time,
    ) -> None:
        self._oauth = oauth
        self._on_exchange = on_exchange
        self._port = port
        self._discover = discover_project
        self._now = now
        self._logins: dict[str, PendingLogin] = {}
        self._server: asyncio.AbstractServer | None = None
        self._server_lock = asyncio.Lock()

    def _prune(self) -> None:
        now = self._now()
        for login_id, login in list(self._logins.items()):
            if login.expires_at < now and login.status == "pending":
                login.status = "failed"
                login.error = "Login expired"
                login.done.set()
            if login.expires_at < now - LOGIN_TTL:
                del self._logins[login_id]

    async def start(self, project_id: str = "", *, open_browser: bool = False) -> PendingLogin:
        self._prune()
        auth = authorize(project_id)
        now = self._now()
        login = PendingLogin(
            id=str(uuid.uuid4()),
            authorization_url=auth.url,
            state=auth.state,
            created_at=now,
            expires_at=now + LOGIN_TTL,
        )
        self._logins[login.id] = login
        await self._ensure_listener()
        if open_browser:
            # Best effort: the URL is returned to the caller either way.
            with contextlib.suppress(Exception):
                webbrowser.open(auth.url)
        return login

    def get(self, login_id: str) -> PendingLogin | None:
        self._prune()
        return self._logins.get(login_id)

    async def complete_callback_url(self, url: str) -> PendingLogin:
        query = parse_qs(urlsplit(url).query)
        code = (query.get("code") or [""])[0]
        state = (query.get("state") or [""])[0]
        error = (query.get("error") or [""])[0]
        return await self.complete(code, state, error or None)

    async def complete(self, code: str, state: str, error: str | None = None) -> PendingLogin:
        self._prune()
        login = next((item for item in self._logins.values() if item.state == state), None)
        if login is None:
            raise ValueError("Unknown or expired login state")
        if login.status != "pending":
            raise ValueError("This login was already completed")
        if error or not code:
            login.status = "failed"
            login.error = error or "Google returned no authorization code"
            login.done.set()
            return login
        try:
            exchange = await self._oauth.exchange(code, state, discover_project=self._discover)
            login.account_id = await self._on_exchange(exchange)
            login.email = exchange.email
            login.status = "success"
        except Exception as exc:  # noqa: BLE001 - reported on the login itself
            login.status = "failed"
            login.error = str(exc)
        finally:
            login.done.set()
        await self._maybe_stop_listener()
        return login

    def pending(self) -> bool:
        self._prune()
        return any(login.status == "pending" for login in self._logins.values())

    async def _ensure_listener(self) -> None:
        async with self._server_lock:
            if self._server is not None:
                return
            try:
                self._server = await asyncio.start_server(
                    self._serve, host="127.0.0.1", port=self._port
                )
            except OSError:
                # Someone else holds the port (the CLI, a second gateway). The
                # authorisation URL still works: paste the redirect into
                # POST /auth/callback.
                self._server = None

    async def _maybe_stop_listener(self) -> None:
        if self.pending():
            return
        async with self._server_lock:
            if self._server is not None:
                self._server.close()
                self._server = None

    async def close(self) -> None:
        async with self._server_lock:
            if self._server is not None:
                self._server.close()
                self._server = None

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            request_line = await asyncio.wait_for(reader.readline(), timeout=10)
            while True:
                line = await asyncio.wait_for(reader.readline(), timeout=10)
                if line in (b"\r\n", b"\n", b""):
                    break
            parts = request_line.decode("latin1").split(" ")
            target = parts[1] if len(parts) > 1 else "/"
            split = urlsplit(target)
            if split.path != CALLBACK_PATH:
                await self._respond(writer, 404, "Not found", "Only the OAuth callback lives here.")
                return
            try:
                login = await self.complete_callback_url(target)
            except ValueError as exc:
                await self._respond(writer, 400, "Login could not be matched", str(exc))
                return
            if login.status == "success":
                await self._respond(
                    writer, 200, "Connected", f"{login.email or 'Your account'} is ready. You can close this tab."
                )
            else:
                await self._respond(writer, 400, "Login failed", login.error or "Unknown error")
        except (TimeoutError, ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()

    async def _respond(self, writer: asyncio.StreamWriter, status: int, title: str, detail: str) -> None:
        body = CALLBACK_PAGE.format(title=title, detail=detail).encode()
        reason = {200: "OK", 400: "Bad Request", 404: "Not Found"}.get(status, "OK")
        head = (
            f"HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
        ).encode()
        writer.write(head + body)
        await writer.drain()


__all__ = [
    "Authorization", "Exchange", "LoginManager", "OAuthClient", "PendingLogin", "RefreshParts",
    "Tokens", "authorize", "decode_state", "encode_state", "format_refresh", "parse_refresh",
    "token_expiry",
]
