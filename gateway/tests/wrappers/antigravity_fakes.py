"""Scripted stand-ins for the Antigravity wrapper's network edges."""

import asyncio
import json
import time
from collections.abc import AsyncIterator, Callable
from typing import Any

from wrappers.antigravity.oauth import Exchange, OAuthClient, Tokens
from wrappers.antigravity.transport import Response

Answer = tuple[int, Any] | tuple[int, Any, dict[str, str]] | Callable[..., Any]


def sse(*frames: dict[str, Any]) -> bytes:
    return "".join(f"data: {json.dumps({'response': frame})}\n\n" for frame in frames).encode()


def text_frame(text: str, *, finish: str | None = None, usage: dict[str, int] | None = None) -> dict[str, Any]:
    candidate: dict[str, Any] = {"index": 0, "content": {"role": "model", "parts": [{"text": text}]}}
    if finish:
        candidate["finishReason"] = finish
    frame: dict[str, Any] = {"candidates": [candidate]}
    if usage:
        frame["usageMetadata"] = usage
    return frame


async def _iter(chunks: list[bytes]) -> AsyncIterator[bytes]:
    for chunk in chunks:
        yield chunk


def make_response(status: int, body: Any, headers: dict[str, str] | None = None) -> Response:
    if isinstance(body, bytes):
        chunks = [body]
    elif isinstance(body, list):
        chunks = body
    elif isinstance(body, str):
        chunks = [body.encode()]
    else:
        chunks = [json.dumps(body).encode()]
    return Response(status, "", {k.lower(): v for k, v in (headers or {}).items()}, _iter(chunks))


class ScriptedSender:
    """Answers per URL substring; records every request it saw."""

    def __init__(self, answers: dict[str, Answer] | None = None) -> None:
        self.answers = answers or {}
        self.requests: list[dict[str, Any]] = []
        self.default: Answer = (200, sse(text_frame("PONG", finish="STOP", usage={"promptTokenCount": 3, "candidatesTokenCount": 1, "totalTokenCount": 4})))

    async def __call__(self, url: str, body: Any, headers: dict[str, str], **options: Any) -> Response:
        record = {
            "url": url,
            "body": json.loads(body) if isinstance(body, str | bytes) and body else body,
            "headers": dict(headers),
            "options": options,
        }
        self.requests.append(record)
        answer = next((value for key, value in self.answers.items() if key in url), self.default)
        if callable(answer):
            answer = await answer(record)
            if isinstance(answer, Response):
                return answer
        status, body, *rest = answer
        return make_response(status, body, rest[0] if rest else None)

    def generate_calls(self) -> list[dict[str, Any]]:
        return [r for r in self.requests if "streamGenerateContent" in r["url"]]


class FakeOAuth(OAuthClient):
    def __init__(self, *, fail: bool = False, email: str = "person@example.com") -> None:
        super().__init__(http=None)
        self.fail = fail
        self.email = email
        self.refreshes: list[str] = []
        self.exchanges: list[tuple[str, str]] = []
        self.counter = 0

    async def refresh(self, refresh_token: str) -> Tokens:
        self.refreshes.append(refresh_token)
        if self.fail:
            raise RuntimeError("invalid_grant")
        self.counter += 1
        return Tokens(access=f"access-{self.counter}", refresh=refresh_token, expires=time.time() + 3600)

    async def exchange(self, code: str, state: str, *, redirect_uri: str = "", discover_project: Any = None) -> Exchange:
        self.exchanges.append((code, state))
        if self.fail:
            raise RuntimeError("bad code")
        project = await discover_project("access-x") if discover_project else ""
        return Exchange(
            refresh=f"refresh-{code}|{project}", access="access-x", expires=time.time() + 3600,
            email=self.email, label="Person", project_id=project,
        )


class Clock:
    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self.now = start
        self.slept: list[float] = []

    def __call__(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.now += seconds
        await asyncio.sleep(0)
