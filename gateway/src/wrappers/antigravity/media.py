"""Attachments: uploaded or fetched images, kept as files and served at /files.

Bytes decide the type (magic numbers), never the declared MIME - a spoofed data
URL is refused. Remote fetches are SSRF-guarded: http(s) only, no credentials,
every resolved address public, at most three redirects.
"""

import asyncio
import base64
import ipaddress
import json
import os
import re
import socket
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urljoin, urlsplit

import httpx

from core.media import image_extension

from .errors import InvalidImageError, NotFoundError

DATA_URL = re.compile(r"^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$", re.DOTALL)
MAX_REDIRECTS = 3
REMOTE_TIMEOUT = 15.0
MIME_BY_EXTENSION = {".png": "image/png", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}


def is_public_address(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if isinstance(ip, ipaddress.IPv4Address):
        blocked = (
            "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
            "192.0.0.0/24", "192.0.2.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
            "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
        )
        return not any(ip in ipaddress.ip_network(net) for net in blocked)
    return not (
        ip.is_loopback or ip.is_unspecified or ip.is_private or ip.is_link_local
        or ip.is_multicast or ip in ipaddress.ip_network("2001:db8::/32")
    )


class MediaStore:
    def __init__(self, output_dir: Path, *, max_bytes: int, now: Callable[[], float] = time.time) -> None:
        self.dir = output_dir / "media"
        self.max_bytes = max_bytes
        self._now = now

    def initialize(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)

    def public_url(self, filename: str) -> str:
        return f"/files/media/{filename}"

    def store_data_url(self, name: str, data_url: str) -> dict[str, Any]:
        match = DATA_URL.match(data_url.strip())
        if not match:
            raise InvalidImageError("Image must be a base64 data URL")
        try:
            data = base64.b64decode(match.group(2), validate=True)
        except ValueError as exc:
            raise InvalidImageError("Image is not valid base64") from exc
        return self.store_bytes(name, data, match.group(1).lower())

    def store_bytes(self, name: str, data: bytes, declared_mime: str | None = None) -> dict[str, Any]:
        if not data:
            raise InvalidImageError("Image is empty")
        if len(data) > self.max_bytes:
            raise InvalidImageError(f"Image exceeds the {self.max_bytes} byte limit")
        extension = image_extension(data)
        if extension is None:
            raise InvalidImageError("Unsupported image type")
        mime = MIME_BY_EXTENSION[extension]
        if declared_mime and declared_mime.lower() != mime and not (
            declared_mime.lower() == "image/jpg" and mime == "image/jpeg"
        ):
            raise InvalidImageError(f"Image content is {mime}, not {declared_mime}")
        image_id = str(uuid.uuid4())
        filename = f"{image_id}{extension}"
        target = self.dir / filename
        temporary = self.dir / f"{filename}.{uuid.uuid4().hex}.tmp"
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(temporary, target)
        metadata = {
            "id": image_id,
            "name": (Path(name.strip() or "image").name)[:160],
            "mime_type": mime,
            "size": len(data),
            "created_at": self._now(),
            "url": self.public_url(filename),
        }
        (self.dir / f"{image_id}.json").write_text(json.dumps(metadata) + "\n")
        return metadata

    def get(self, image_id: str) -> tuple[dict[str, Any], Path]:
        if not re.match(r"^[0-9a-f-]{36}$", image_id, re.IGNORECASE):
            raise NotFoundError("Invalid image id")
        try:
            metadata = json.loads((self.dir / f"{image_id}.json").read_text())
        except FileNotFoundError as exc:
            raise NotFoundError("Image not found") from exc
        return metadata, self.dir / Path(metadata["url"]).name

    def resolve_reference(self, reference: str, files_root: Path) -> tuple[bytes, str]:
        """A `/files/...` (or `/antigravity/files/...`) URL -> bytes, extension."""
        path = reference
        for prefix in ("/antigravity/files/", "/files/"):
            if path.startswith(prefix):
                path = path[len(prefix):]
                break
        target = (files_root / path).resolve()
        if not str(target).startswith(str(files_root.resolve())) or not target.is_file():
            raise InvalidImageError("Unknown file reference")
        data = target.read_bytes()
        extension = image_extension(data)
        if extension is None:
            raise InvalidImageError("The referenced file is not an image")
        return data, extension


async def _public_addresses(hostname: str) -> list[str]:
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(hostname, None, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise InvalidImageError("Remote image host could not be resolved") from exc
    addresses = [info[4][0] for info in infos]
    if not addresses or not all(is_public_address(address) for address in addresses):
        raise InvalidImageError("Remote image host does not resolve to a public address")
    return addresses


async def import_remote_image(
    media: MediaStore, value: str, *, http: httpx.AsyncClient | None = None
) -> dict[str, Any]:
    url = value.strip()
    split = urlsplit(url)
    if split.scheme not in ("http", "https") or not split.hostname:
        raise InvalidImageError("Remote image URL must use HTTP or HTTPS")
    if split.username or split.password:
        raise InvalidImageError("Remote image URL must not contain credentials")
    client = http or httpx.AsyncClient(timeout=REMOTE_TIMEOUT, follow_redirects=False)
    try:
        for _ in range(MAX_REDIRECTS + 1):
            split = urlsplit(url)
            await _public_addresses(split.hostname or "")
            try:
                response = await client.get(
                    url,
                    headers={
                        "accept": "image/png,image/jpeg,image/gif,image/webp",
                        "user-agent": "Antigravity-Local/1.0",
                    },
                )
            except httpx.TimeoutException as exc:
                raise InvalidImageError("Remote image request timed out") from exc
            except httpx.HTTPError as exc:
                raise InvalidImageError(f"Remote image request failed: {exc}") from exc
            if 300 <= response.status_code < 400 and response.headers.get("location"):
                url = urljoin(url, response.headers["location"])
                if urlsplit(url).scheme not in ("http", "https"):
                    raise InvalidImageError("Remote image redirect must use HTTP or HTTPS")
                continue
            if response.status_code != 200:
                raise InvalidImageError(f"Remote image returned HTTP {response.status_code}")
            if len(response.content) > media.max_bytes:
                raise InvalidImageError(f"Remote image exceeds the {media.max_bytes} byte limit")
            name = Path(unquote(urlsplit(url).path)).name or "remote-image"
            mime = (response.headers.get("content-type") or "").split(";", 1)[0].strip().lower() or None
            return media.store_bytes(name, response.content, mime)
        raise InvalidImageError("Remote image redirected too many times")
    finally:
        if http is None:
            await client.aclose()


__all__ = ["MediaStore", "import_remote_image", "is_public_address"]
