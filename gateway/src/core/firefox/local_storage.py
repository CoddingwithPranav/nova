"""Read localStorage values out of a Firefox profile.

Some sites keep the credential that matters in localStorage rather than in a
cookie - Qwen's bearer token and Perchance's `userKey` are both stored that way -
so reusing a browser session means reading this database as well as the cookie
jar.
"""

import sqlite3
from pathlib import Path

from .profiles import logger

# Firefox keeps one database per origin, with `https://a.b` mapped to `https+++a.b`.
STORAGE_ROOT = Path("storage/default")


def _decode(value: bytes | str, utf16_length: int | None) -> str:
    """Decode one stored value.

    `utf16_length` is the value's *character count*, not an encoding flag, so the
    encoding is decided by comparing it to the byte length: a UTF-16 payload is
    exactly twice as long. Branching on the field's truthiness instead silently
    halves every UTF-8 value.
    """
    if isinstance(value, str):
        return value
    if utf16_length and len(value) == 2 * utf16_length:
        return value.decode("utf-16-le", errors="ignore")
    return value.decode(errors="ignore")


def read_local_storage(profile_dir: Path, origin: str, key: str) -> str | None:
    """Return one localStorage value for `origin`, or None when it is absent."""
    database = profile_dir / STORAGE_ROOT / f"https+++{origin}" / "ls" / "data.sqlite"
    if not database.is_file():
        return None
    try:
        # Read-only and immutable, so a running Firefox holding the write lock
        # cannot block the read.
        con = sqlite3.connect(f"file:{database}?immutable=1", uri=True)
    except sqlite3.Error as exc:
        logger.debug(f"Could not open {origin} localStorage: {exc}")
        return None
    try:
        row = con.execute(
            "SELECT value, utf16_length FROM data WHERE key = ?", (key,)
        ).fetchone()
    except sqlite3.Error as exc:
        logger.debug(f"Could not read {key!r} from {origin} localStorage: {exc}")
        return None
    finally:
        con.close()

    if not row:
        return None
    decoded = _decode(row[0], row[1]).strip()
    return decoded or None
