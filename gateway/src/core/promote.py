"""Carry a login made in a *runtime* profile back to its *source* profile.

The wrappers treat the source jar as the truth: every launch re-injects its
session cookies into the runtime browser (`_install_session`). So a sign-in an
operator completes inside the runtime profile - through Settings → Gateway →
Fix challenge, which is where a Cloudflare challenge has to be cleared and
where ChatGPT's login page therefore appears - would be overwritten by the
stale source cookies on the very next launch. This copies the provider's
cookies the other way once the display session ends, and only when the
runtime jar actually holds the login.

Both jars are Firefox `cookies.sqlite` files, possibly from different Firefox
versions (the source came from the operator's desktop, the runtime from
Playwright's build), so rows are copied over the columns the two schemas
share and matched on (name, host, path).
"""

from __future__ import annotations

import shutil
import sqlite3
import tempfile
from collections.abc import Sequence
from contextlib import closing
from pathlib import Path

from gemini_webapi import logger


def _host_matches(host: str, domains: Sequence[str]) -> bool:
    bare = host.lstrip(".")
    return any(bare == domain or bare.endswith("." + domain) for domain in domains)


def _snapshot(jar: Path) -> Path:
    """A readable copy with its WAL folded in - the live jar may be locked."""
    scratch = Path(tempfile.mkdtemp(prefix="promote-"))
    copy = scratch / "cookies.sqlite"
    shutil.copyfile(jar, copy)
    wal = jar.with_name(jar.name + "-wal")
    if wal.is_file():
        shutil.copyfile(wal, copy.with_name("cookies.sqlite-wal"))
    return copy


def promote_login(
    runtime_jar: Path,
    source_jar: Path,
    *,
    domains: Sequence[str],
    login_cookies: Sequence[str],
) -> int:
    """Copy `domains`' cookies from the runtime jar into the source jar.

    Returns how many rows were written; zero when the runtime jar holds no
    login for the provider (nothing worth promoting) or either jar is missing.
    """
    if not runtime_jar.is_file() or not source_jar.is_file():
        return 0
    copy = _snapshot(runtime_jar)
    try:
        with closing(sqlite3.connect(copy)) as src:
            src.row_factory = sqlite3.Row
            rows = [
                dict(row)
                for row in src.execute("SELECT * FROM moz_cookies")
                if _host_matches(str(row["host"]), domains)
            ]
    finally:
        shutil.rmtree(copy.parent, ignore_errors=True)
    if not any(row["name"] in login_cookies for row in rows):
        return 0

    with closing(sqlite3.connect(source_jar, timeout=10)) as dst, dst:
        columns = [info[1] for info in dst.execute("PRAGMA table_info(moz_cookies)")]
        shared = [column for column in columns if column != "id" and column in rows[0]]
        # Replace by *name* across the domain's host spellings: a desktop
        # Firefox keeps a host-only `chatgpt.com` row where the injected one is
        # `.chatgpt.com`, and two rows of one name leave the wrapper picking
        # whichever the query returned first.
        stale = [
            (row_id, name)
            for row_id, name, host in dst.execute("SELECT id, name, host FROM moz_cookies")
            if _host_matches(str(host), domains) and name in {row["name"] for row in rows}
        ]
        dst.executemany("DELETE FROM moz_cookies WHERE id = ?", [(row_id,) for row_id, _ in stale])
        written = 0
        for row in rows:
            dst.execute(
                f"INSERT INTO moz_cookies ({', '.join(shared)}) VALUES ({', '.join('?' * len(shared))})",
                [row[column] for column in shared],
            )
            written += 1
        dst.commit()
    logger.info(f"Promoted {written} {'/'.join(domains)} cookie(s) from {runtime_jar.parent.name} to {source_jar.parent}")
    return written
