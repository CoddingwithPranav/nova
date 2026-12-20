"""Flow's read calls over plain HTTP: no browser, no page, no reCAPTCHA.

Captured live on 2026-10-31 (profile-2, scripts/flow_capture.py): every call the
app makes is a `batchexecute` POST carrying Google's ordinary SSO cookies, the
page's `at` token and `f.sid`/`bl`, and all three are in the project page's HTML
(`WIZ_global_data`), so one GET is the whole "session". Only a *generation*
(`ogiZ0b`, `YhhmEf`) also carries a reCAPTCHA Enterprise token, minted by the
app itself - which is why submitting stays in the browser and nothing here
submits.

What this does instead is everything around a submit, at ~0.5 s and a few MB
per call where a page is ~350 MB held for minutes:

* `credits()`   - `nzlxg`, the balance (`[795, ...]`)
* `workflows()` - `Zzl0ze`, the project's generations, newest first
* `media()`     - `as29s`, one item with its URLs, the same call the page
                  polls while a render runs

The tokens are re-read when a call is refused, never cached across accounts.
"""

from __future__ import annotations

import itertools
import json
import random
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import httpx

from . import rpc

BASE = "https://flow.google.com"
BATCH_URL = BASE + "/_/AiSandboxAngularFrontend/data/batchexecute"
# The browser's own user agent: the same login is used from both, and Google
# compares them.
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:153.0) Gecko/20100101 Firefox/153.0"
TOKEN_KEYS = {"at": "SNlM0e", "sid": "FdrFJe", "bl": "cfb2h"}
TOKEN_TTL = 1800.0  # seconds before the page is fetched again for fresh tokens
LOGIN_COOKIE = "__Secure-1PSIDTS"  # the half of a Google login that rotates
URL = re.compile(r"https://(?:flow-content\.google|lh3\.googleusercontent\.com)/[^\s\"\\]+")


class DirectError(RuntimeError):
    """A read Flow refused or answered in a shape we do not know."""


class RpcStatusError(DirectError):
    """Flow answered the call with an error frame: `[\"wrb.fr\", id, null, null, null, [code], \"generic\"]`.

    `code` is a gRPC status; 5 is NOT_FOUND.
    """

    def __init__(self, message: str, code: int) -> None:
        super().__init__(message)
        self.code = code


ERROR_FRAME = re.compile(r'\["wrb\.fr",\s*"(?P<rpc>[A-Za-z0-9]+)",\s*null,\s*null,\s*null,\s*\[(?P<code>\d+)\]')


class SignedOutError(DirectError):
    """The project page did not carry the app's tokens: the login is not accepted."""


@dataclass(frozen=True)
class PageTokens:
    at: str
    sid: str
    bl: str
    read_at: float


@dataclass(frozen=True)
class Workflow:
    workflow_id: str
    media_id: str | None
    title: str | None
    created: float | None


def page_tokens(html: str, now: float | None = None) -> PageTokens:
    """`at`, `f.sid` and `bl` from the app page's `WIZ_global_data`."""
    found: dict[str, str] = {}
    for name, key in TOKEN_KEYS.items():
        m = re.search(rf'"{key}":"((?:[^"\\]|\\.)*)"', html)
        if m:
            found[name] = m.group(1)
    if set(found) != set(TOKEN_KEYS):
        raise SignedOutError(
            "Flow's project page carried no app tokens "
            f"(missing {', '.join(sorted(set(TOKEN_KEYS) - set(found)))}): the account is signed out or redirected."
        )
    return PageTokens(read_at=time.time() if now is None else now, **found)


def payload(body: str, rpc_id: str) -> Any:
    """The decoded reply of `rpc_id` in a batchexecute body."""
    for found, value in rpc.frames(body):
        if found == rpc_id:
            return value
    error = ERROR_FRAME.search(body)
    if error and error.group("rpc") == rpc_id:
        raise RpcStatusError(f"Flow answered {rpc_id} with status {error.group('code')}: {body[:200]!r}", int(error.group("code")))
    raise DirectError(f"Flow's reply carried no {rpc_id} frame: {body[:200]!r}")


def parse_credits(value: Any) -> int | None:
    if isinstance(value, list) and value and isinstance(value[0], int):
        return value[0]
    return None


def parse_workflows(value: Any) -> list[Workflow]:
    items = value[1] if isinstance(value, list) and len(value) > 1 and isinstance(value[1], list) else []
    out: list[Workflow] = []
    for item in items:
        if not (isinstance(item, list) and item and isinstance(item[0], str)):
            continue
        meta = item[3] if len(item) > 3 and isinstance(item[3], list) else []
        title = meta[0] if meta and isinstance(meta[0], str) else None
        created = meta[1][0] if len(meta) > 1 and isinstance(meta[1], list) and meta[1] else None
        media = meta[4] if len(meta) > 4 and isinstance(meta[4], str) else None
        out.append(Workflow(item[0], media, title, float(created) if created is not None else None))
    return out


def media_urls(value: Any) -> list[str]:
    """Every download URL in a media reply, first-seen order, escapes undone."""
    text = json.dumps(value)
    seen: dict[str, None] = {}
    for url in URL.findall(text):
        seen.setdefault(url.replace("\\u003d", "=").replace("\\u0026", "&"), None)
    return list(seen)


class FlowDirect:
    """One account's reads, through `http` (an `httpx.AsyncClient` with its cookies)."""

    def __init__(self, http: httpx.AsyncClient, project_id: str, *,
                 on_new_login: Callable[[list[dict[str, Any]]], Awaitable[None]] | None = None) -> None:
        self.http = http
        self.project_id = project_id
        self.tokens: PageTokens | None = None
        self._reqid = itertools.count(random.randint(100_000, 900_000), 100_000)
        # Google can hand any response a newer login. Kept only in this client it
        # would leave the profile's copy superseded - which signs the account
        # out - so it is handed to `on_new_login` to be written back.
        self._on_new_login = on_new_login
        self._login = self._login_value()

    @classmethod
    def from_cookies(cls, cookies: list[dict[str, Any]], project_id: str, *, timeout: float = 30,
                     on_new_login: Callable[[list[dict[str, Any]]], Awaitable[None]] | None = None) -> FlowDirect:
        jar = httpx.Cookies()
        for c in cookies:
            jar.set(str(c["name"]), str(c["value"]), domain=str(c.get("domain") or ""), path=str(c.get("path") or "/"))
        http = httpx.AsyncClient(cookies=jar, follow_redirects=True, timeout=timeout,
                                 headers={"User-Agent": USER_AGENT, "Accept-Language": "en-US,en;q=0.9"})
        return cls(http, project_id, on_new_login=on_new_login)

    def _login_value(self) -> str | None:
        return next((c.value for c in self.http.cookies.jar if c.name == LOGIN_COOKIE and "google.com" in c.domain), None)

    def jar_cookies(self) -> list[dict[str, Any]]:
        return [{"name": c.name, "value": c.value or "", "domain": c.domain, "path": c.path or "/",
                 "expires": float(c.expires) if c.expires else -1, "secure": bool(c.secure), "httpOnly": False}
                for c in self.http.cookies.jar]

    async def _keep_new_login(self) -> None:
        current = self._login_value()
        if current is None or current == self._login:
            return
        self._login = current
        if self._on_new_login is not None:
            await self._on_new_login(self.jar_cookies())

    async def aclose(self) -> None:
        await self.http.aclose()

    async def _tokens(self, *, fresh: bool = False) -> PageTokens:
        if not fresh and self.tokens is not None and time.time() - self.tokens.read_at < TOKEN_TTL:
            return self.tokens
        page = await self.http.get(f"{BASE}/project/{self.project_id}")
        await self._keep_new_login()
        if page.status_code != 200:
            raise DirectError(f"Flow's project page answered HTTP {page.status_code}.")
        self.tokens = page_tokens(page.text)
        return self.tokens

    async def call(self, rpc_id: str, args: list[Any]) -> Any:
        """One batchexecute call; the page tokens are re-read once if it is refused."""
        try:
            return await self._call(rpc_id, args)
        except httpx.HTTPError as exc:
            raise DirectError(f"Flow {rpc_id} did not answer: {type(exc).__name__}: {exc}") from exc

    async def _call(self, rpc_id: str, args: list[Any]) -> Any:
        for fresh in (False, True):
            tokens = await self._tokens(fresh=fresh)
            response = await self.http.post(
                BATCH_URL,
                params={"rpcids": rpc_id, "source-path": f"/project/{self.project_id}", "bl": tokens.bl,
                        "f.sid": tokens.sid, "hl": "en-GB", "_reqid": str(next(self._reqid)), "rt": "c"},
                data={"f.req": json.dumps([[[rpc_id, json.dumps(args), None, "generic"]]]), "at": tokens.at},
                headers={"x-same-domain": "1", "Origin": BASE, "Referer": BASE + "/",
                         "content-type": "application/x-www-form-urlencoded;charset=utf-8"},
            )
            await self._keep_new_login()
            if response.status_code in (400, 401, 403) and not fresh:
                continue  # stale `at`: read the page again, once
            if response.status_code != 200:
                raise DirectError(f"Flow refused {rpc_id}: HTTP {response.status_code} {response.text[:200]!r}")
            return payload(response.text, rpc_id)
        raise AssertionError("unreachable")

    async def credits(self) -> int | None:
        return parse_credits(await self.call("nzlxg", []))

    async def workflows(self) -> list[Workflow]:
        return parse_workflows(await self.call("Zzl0ze", [f"projects/{self.project_id}", None, None, None, [1]]))

    async def media(self, media_id: str, *, video: bool = False) -> list[str]:
        """The download URLs Flow has for `media_id` (empty while it renders).

        `[1]` answers with the thumbnail, `[2]` with a video's own clip.
        """
        return media_urls(await self.call("as29s", [media_id, None, [2] if video else [1]]))

    async def download(self, url: str) -> bytes:
        try:
            response = await self.http.get(url)
        except httpx.HTTPError as exc:
            raise DirectError(f"Flow's media did not download: {type(exc).__name__}: {exc}") from exc
        if response.status_code != 200:
            raise DirectError(f"Flow's media answered HTTP {response.status_code}.")
        return response.content
