"""The agy CLI's HTTP/1.1 transport, byte for byte.

Why not httpx: the CLI writes a fixed header set in a fixed order, sends the
generation body as one chunked frame and advertises only gzip. A stock client
reorders headers, adds its own and negotiates HTTP/2 - a different fingerprint
from every other Antigravity CLI Google sees. This module writes the request
itself over a TLS socket and parses the answer (chunked and gzip aware), with a
headers timeout and an idle-body watchdog so a stalled stream cannot hold a
connection forever. `HTTPS_PROXY` / `NO_PROXY` are honoured with CONNECT.
"""

import asyncio
import base64
import os
import ssl
import zlib
from collections.abc import AsyncIterator, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

from . import constants

DEFAULT_HEADER_TIMEOUT = 180.0
DEFAULT_IDLE_TIMEOUT = 180.0


class TransportError(RuntimeError):
    """Connecting, writing or reading the socket failed."""


class TransportTimeout(TransportError):
    pass


@dataclass
class Response:
    status: int
    reason: str
    headers: dict[str, str]
    _body: AsyncIterator[bytes]
    _close: Callable[[], None] = field(default=lambda: None)

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    def header(self, name: str) -> str | None:
        return self.headers.get(name.lower())

    async def aiter_bytes(self) -> AsyncIterator[bytes]:
        try:
            async for chunk in self._body:
                yield chunk
        finally:
            self._close()

    async def read(self) -> bytes:
        return b"".join([chunk async for chunk in self.aiter_bytes()])

    async def text(self) -> str:
        return (await self.read()).decode("utf-8", "replace")

    async def json(self) -> Any:
        import json

        return json.loads(await self.text() or "null")

    def close(self) -> None:
        self._close()


# `send(url, body, headers, header_timeout=, idle_timeout=)`: the one dependency
# the gateway needs; tests substitute a scripted one.
Sender = Callable[..., Any]


def _chunked(url: str) -> bool:
    return ":streamGenerateContent" in urlsplit(url).path


def header_pairs(url: str, headers: Mapping[str, str], body: bytes) -> list[tuple[str, str]]:
    """Exactly the CLI's header set, in its order."""
    split = urlsplit(url)
    lowered = {key.lower(): value for key, value in headers.items()}
    host = split.hostname or ""
    if split.port:
        host = f"{host}:{split.port}"
    pairs = [("Host", host), ("User-Agent", lowered.get("user-agent") or constants.user_agent())]
    if _chunked(url):
        pairs.append(("Transfer-Encoding", "chunked"))
    else:
        pairs.append(("Content-Length", str(len(body))))
    if "authorization" in lowered:
        pairs.append(("Authorization", lowered["authorization"]))
    pairs.append(("Content-Type", lowered.get("content-type") or "application/json"))
    pairs.append(("Accept-Encoding", lowered.get("accept-encoding") or "gzip"))
    return pairs


def serialize_request(url: str, headers: Mapping[str, str], body: bytes, method: str = "POST") -> bytes:
    split = urlsplit(url)
    path = split.path + (f"?{split.query}" if split.query else "")
    lines = "".join(f"{key}: {value}\r\n" for key, value in header_pairs(url, headers, body))
    head = f"{method} {path} HTTP/1.1\r\n{lines}\r\n".encode()
    if not body:
        return head
    if not _chunked(url):
        return head + body
    return head + f"{len(body):x}\r\n".encode() + body + b"\r\n0\r\n\r\n"


@dataclass
class Head:
    status: int
    reason: str
    headers: dict[str, str]
    chunked: bool
    gzip: bool
    content_length: int | None


def parse_head(raw: bytes) -> Head:
    text = raw.decode("latin1")
    lines = text.split("\r\n")
    status_line = lines.pop(0) if lines else ""
    parts = status_line.split(" ", 2)
    if len(parts) < 2 or not parts[0].startswith("HTTP/1.") or not parts[1].isdigit():
        raise TransportError(f"Invalid HTTP response: {status_line!r}")
    head = Head(int(parts[1]), parts[2] if len(parts) > 2 else "", {}, False, False, None)
    for line in lines:
        key, sep, value = line.partition(":")
        if not sep:
            continue
        lower, value = key.strip().lower(), value.strip()
        if lower == "transfer-encoding" and "chunked" in value.lower():
            head.chunked = True
            continue
        if lower == "content-encoding" and "gzip" in value.lower():
            head.gzip = True
            continue
        if lower == "content-length":
            if value.isdigit():
                head.content_length = int(value)
            if head.gzip:
                continue
        head.headers[lower] = value
    if head.gzip:
        head.headers.pop("content-length", None)
    return head


class _Gunzip:
    def __init__(self) -> None:
        self._z = zlib.decompressobj(16 + zlib.MAX_WBITS)

    def feed(self, data: bytes) -> bytes:
        return self._z.decompress(data)

    def flush(self) -> bytes:
        return self._z.flush()


async def _read_chunked(reader: asyncio.StreamReader, idle: float) -> AsyncIterator[bytes]:
    while True:
        line = await asyncio.wait_for(reader.readline(), idle)
        if not line:
            raise TransportError("Connection closed inside a chunked body")
        size_text = line.split(b";", 1)[0].strip()
        try:
            size = int(size_text, 16)
        except ValueError as exc:
            raise TransportError(f"Invalid chunk size: {line!r}") from exc
        if size == 0:
            # Trailers, then the blank line.
            while True:
                trailer = await asyncio.wait_for(reader.readline(), idle)
                if trailer in (b"\r\n", b"\n", b""):
                    break
            return
        data = await asyncio.wait_for(reader.readexactly(size), idle)
        await asyncio.wait_for(reader.readexactly(2), idle)
        yield data


async def _read_length(reader: asyncio.StreamReader, length: int, idle: float) -> AsyncIterator[bytes]:
    remaining = length
    while remaining > 0:
        data = await asyncio.wait_for(reader.read(min(65536, remaining)), idle)
        if not data:
            raise TransportError("Connection closed before the declared body length")
        remaining -= len(data)
        yield data


async def _read_until_close(reader: asyncio.StreamReader, idle: float) -> AsyncIterator[bytes]:
    while True:
        data = await asyncio.wait_for(reader.read(65536), idle)
        if not data:
            return
        yield data


async def _body(reader: asyncio.StreamReader, head: Head, idle: float) -> AsyncIterator[bytes]:
    if head.chunked:
        source = _read_chunked(reader, idle)
    elif head.content_length is not None:
        source = _read_length(reader, head.content_length, idle)
    else:
        source = _read_until_close(reader, idle)
    gunzip = _Gunzip() if head.gzip else None
    try:
        async for chunk in source:
            data = gunzip.feed(chunk) if gunzip else chunk
            if data:
                yield data
        if gunzip:
            tail = gunzip.flush()
            if tail:
                yield tail
    except TimeoutError as exc:
        raise TransportTimeout(f"Antigravity response stalled: no data for {idle:g}s") from exc


def _proxy_for(hostname: str) -> str | None:
    no_proxy = os.environ.get("NO_PROXY") or os.environ.get("no_proxy") or ""
    host = hostname.lower()
    for entry in (item.strip().lower() for item in no_proxy.split(",")):
        if not entry:
            continue
        if entry == "*" or host == entry or host.endswith(f".{entry.lstrip('.')}"):
            return None
    return (
        os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
        or os.environ.get("ALL_PROXY") or os.environ.get("all_proxy") or None
    )


async def _connect(url: str, timeout: float) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    split = urlsplit(url)
    if split.scheme != "https":
        raise TransportError(f"agy transport only supports https URLs: {url}")
    host, port = split.hostname or "", split.port or 443
    context = ssl.create_default_context()
    proxy = _proxy_for(host)
    try:
        if not proxy:
            return await asyncio.wait_for(
                asyncio.open_connection(host, port, ssl=context, server_hostname=host), timeout
            )
        proxy_url = urlsplit(proxy)
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(proxy_url.hostname, proxy_url.port or 8080), timeout
        )
        auth = ""
        if proxy_url.username:
            token = base64.b64encode(
                f"{proxy_url.username}:{proxy_url.password or ''}".encode()
            ).decode()
            auth = f"Proxy-Authorization: Basic {token}\r\n"
        writer.write(f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n{auth}\r\n".encode())
        await writer.drain()
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout)
        if not head.split(b" ", 2)[1:2] or not head.split(b" ", 2)[1].startswith(b"2"):
            writer.close()
            raise TransportError(f"Proxy CONNECT failed: {head.splitlines()[0]!r}")
        await writer.start_tls(context, server_hostname=host)
        return reader, writer
    except TimeoutError as exc:
        raise TransportTimeout(f"Antigravity request timed out connecting after {timeout:g}s") from exc
    except OSError as exc:
        raise TransportError(f"Antigravity connection failed: {exc}") from exc


async def send(
    url: str,
    body: bytes | str,
    headers: Mapping[str, str],
    *,
    method: str = "POST",
    header_timeout: float = DEFAULT_HEADER_TIMEOUT,
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
) -> Response:
    payload = body.encode() if isinstance(body, str) else body
    request = serialize_request(url, headers, payload, method)
    reader, writer = await _connect(url, header_timeout)

    def close() -> None:
        if not writer.is_closing():
            writer.close()

    try:
        writer.write(request)
        await writer.drain()
        try:
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), header_timeout)
        except TimeoutError as exc:
            raise TransportTimeout(
                f"Antigravity request timed out waiting for response headers after {header_timeout:g}s"
            ) from exc
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError) as exc:
            raise TransportError("Connection closed before response headers") from exc
        head = parse_head(raw_head[:-4])
    except BaseException:
        close()
        raise
    return Response(head.status, head.reason, head.headers, _body(reader, head, idle_timeout), close)


__all__ = [
    "DEFAULT_HEADER_TIMEOUT", "DEFAULT_IDLE_TIMEOUT", "Head", "Response", "Sender",
    "TransportError", "TransportTimeout", "header_pairs", "parse_head", "send", "serialize_request",
]
