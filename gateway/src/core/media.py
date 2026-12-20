"""Resolve a caller-supplied image into bytes.

Video routes accept a source image in three forms so a generated image can be
animated without leaving the gateway: a `/files/<name>` reference to an asset this
gateway already produced, an http(s) URL, or inline base64 (with or without a
`data:` prefix).
"""

import base64
import binascii
import os
import shutil
from pathlib import Path

import httpx

# Generous, but stops a hostile or mistaken URL from filling memory.
MAX_IMAGE_BYTES = 32 * 1024 * 1024
FILES_PREFIX = "/files/"


class ImageInputError(ValueError):
    """The supplied image could not be resolved into usable image bytes."""


def image_extension(data: bytes) -> str | None:
    """Identify an image from its magic bytes.

    Providers mislabel their content types (JPEG served as `image/png` is common
    here), so the bytes decide, never the declared type.
    """
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"GIF8"):
        return ".gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    return None


def _from_files(reference: str, output_dir: Path) -> bytes:
    output_dir = output_dir.resolve()
    target = (output_dir / reference.removeprefix(FILES_PREFIX)).resolve()
    # Same containment guard the /files download routes use.
    if not target.is_relative_to(output_dir) or not target.is_file():
        raise ImageInputError(f"No such generated file: {reference}")
    return target.read_bytes()


def _from_url(url: str, timeout: float) -> bytes:
    try:
        with httpx.Client(timeout=timeout, follow_redirects=True) as client:
            response = client.get(url)
            response.raise_for_status()
    except httpx.HTTPError as exc:
        raise ImageInputError(f"Could not fetch the image URL: {exc}") from exc
    if len(response.content) > MAX_IMAGE_BYTES:
        raise ImageInputError("The image URL returned more than 32 MB.")
    return response.content


def _from_base64(value: str) -> bytes:
    encoded = value.partition(",")[2] if value.startswith("data:") else value
    try:
        return base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ImageInputError("The image is not valid base64.") from exc


def resolve_image(
    image: str, output_dir: Path, *, timeout: float = 60
) -> tuple[bytes, str]:
    """Return `(bytes, extension)` for a caller-supplied image.

    Raises `ImageInputError` when the reference cannot be resolved or the payload
    is not actually an image.
    """
    value = image.strip()
    if not value:
        raise ImageInputError("No image was supplied.")

    if value.startswith(FILES_PREFIX):
        data = _from_files(value, output_dir)
    elif value.startswith(("http://", "https://")):
        data = _from_url(value, timeout)
    else:
        data = _from_base64(value)

    if len(data) > MAX_IMAGE_BYTES:
        raise ImageInputError("The image is larger than 32 MB.")
    extension = image_extension(data)
    if extension is None:
        raise ImageInputError(
            "The supplied data is not a PNG, JPEG, GIF, or WebP image."
        )
    return data, extension


# ── Video ────────────────────────────────────────────────────────────────────
#
# An upload route takes a whole film, so a video is never held in memory: a URL
# streams to disk, and base64 - kept for small clips and tests - is capped where
# an image is. The lab sends a signed link to its own artifact route, because
# the gateway's proxy buffers every body it forwards.

MAX_VIDEO_BYTES = 4 * 1024 * 1024 * 1024
_STREAM_CHUNK = 1024 * 1024


class VideoInputError(ValueError):
    """The supplied video could not be resolved into a usable file."""


def video_extension(head: bytes) -> str | None:
    """Identify a video container from its first bytes."""
    if head[4:8] == b"ftyp":
        brand = head[8:12]
        return ".mov" if brand == b"qt  " else ".mp4"
    if head.startswith(b"\x1a\x45\xdf\xa3"):
        return ".webm"
    if head[:4] == b"RIFF" and head[8:12] == b"AVI ":
        return ".avi"
    return None


def resolve_video(
    video: str,
    output_dir: Path,
    *,
    files_root: Path | None = None,
    timeout: float = 600,
    max_bytes: int = MAX_VIDEO_BYTES,
) -> Path:
    """Write a caller-supplied video into `output_dir` and return its path.

    A `/files/<name>` reference resolves under `files_root` (the wrapper's
    output directory; `output_dir` when not given). The caller owns the
    returned file and deletes it when the upload is done.
    """
    files_root = (files_root or output_dir).resolve()
    value = video.strip()
    if not value:
        raise VideoInputError("No video was supplied.")
    output_dir.mkdir(parents=True, exist_ok=True)
    partial = output_dir / f"incoming_{base64.urlsafe_b64encode(os.urandom(9)).decode()}.part"
    try:
        if value.startswith(FILES_PREFIX):
            source = (files_root / value.removeprefix(FILES_PREFIX)).resolve()
            if not source.is_relative_to(files_root) or not source.is_file():
                raise VideoInputError(f"No such file: {value}")
            if source.stat().st_size > max_bytes:
                raise VideoInputError("The video is larger than the upload cap.")
            shutil.copyfile(source, partial)
        elif value.startswith(("http://", "https://")):
            _stream_to(value, partial, timeout=timeout, max_bytes=max_bytes)
        else:
            try:
                data = _from_base64(value)
            except ImageInputError as exc:
                raise VideoInputError("The video is not valid base64.") from exc
            if len(data) > MAX_IMAGE_BYTES:
                raise VideoInputError("Inline base64 video is capped at 32 MB; send a URL instead.")
            partial.write_bytes(data)
        with partial.open("rb") as handle:
            extension = video_extension(handle.read(16))
        if extension is None:
            raise VideoInputError("The supplied file is not an MP4, MOV, WebM or AVI video.")
        target = partial.with_suffix(extension)
        partial.replace(target)
        return target
    except BaseException:
        partial.unlink(missing_ok=True)
        raise


def _stream_to(url: str, target: Path, *, timeout: float, max_bytes: int) -> None:
    written = 0
    try:
        with (
            httpx.Client(timeout=timeout, follow_redirects=True) as client,
            client.stream("GET", url) as response,
        ):
            response.raise_for_status()
            with target.open("wb") as handle:
                for chunk in response.iter_bytes(_STREAM_CHUNK):
                    written += len(chunk)
                    if written > max_bytes:
                        raise VideoInputError("The video URL returned more than the upload cap.")
                    handle.write(chunk)
    except httpx.HTTPError as exc:
        raise VideoInputError(f"Could not fetch the video URL: {exc}") from exc
