"""Delete generated media the lab has already taken.

Every clip, image and track a wrapper makes lands in `OUTPUT_DIR` and is
served once at `/<wrapper>/files/<name>`; the lab copies it into its own store
the moment the job completes. Nothing reads the file after that, and nothing
used to delete it either - the directory grew without bound on the server.
Files older than `OUTPUT_RETENTION_DAYS` (default 7) go, on boot and once a
day. A week is far longer than any poll deadline, so a job still running or
retrying never loses its result; only the copies nobody will ask for again.
"""

from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path

from gemini_webapi import logger

RETENTION_ENV = "OUTPUT_RETENTION_DAYS"
DEFAULT_RETENTION_DAYS = 7
SWEEP_INTERVAL_SECONDS = 24 * 60 * 60


def retention_days() -> float:
    raw = os.getenv(RETENTION_ENV, "")
    try:
        return max(0.0, float(raw)) if raw.strip() else float(DEFAULT_RETENTION_DAYS)
    except ValueError:
        return float(DEFAULT_RETENTION_DAYS)


def sweep(output_dir: Path, *, older_than_days: float | None = None, now: float | None = None) -> tuple[int, int]:
    """Remove files under `output_dir` untouched for `older_than_days`.

    Returns `(files_removed, bytes_freed)`. Zero days disables the sweep;
    directories, symlinks and anything that vanishes mid-walk are skipped.
    """
    days = retention_days() if older_than_days is None else older_than_days
    if days <= 0 or not output_dir.is_dir():
        return (0, 0)
    cutoff = (time.time() if now is None else now) - days * 86_400
    removed = freed = 0
    for path in output_dir.rglob("*"):
        try:
            if not path.is_file() or path.is_symlink():
                continue
            stat = path.stat()
            if stat.st_mtime >= cutoff:
                continue
            path.unlink()
            removed += 1
            freed += stat.st_size
        except OSError as exc:
            logger.debug(f"Sweep skipped {path}: {exc}")
    if removed:
        logger.info(f"Swept {removed} generated file(s), {freed // (1024 * 1024)} MB, older than {days:g} days from {output_dir}")
    return (removed, freed)


async def sweep_forever(output_dir: Path) -> None:
    """The lifespan task: once now, then daily."""
    while True:
        await asyncio.to_thread(sweep, output_dir)
        await asyncio.sleep(SWEEP_INTERVAL_SECONDS)
