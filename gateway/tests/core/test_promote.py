"""A login made in a runtime profile reaches the source profile the wrappers read."""

import sqlite3
from contextlib import closing
from pathlib import Path

from core.promote import promote_login

RUNTIME_SCHEMA = (
    "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', "
    "name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, lastAccessed INTEGER, creationTime INTEGER, "
    "isSecure INTEGER, isHttpOnly INTEGER, inBrowserElement INTEGER DEFAULT 0, sameSite INTEGER DEFAULT 0, "
    "schemeMap INTEGER DEFAULT 0, isPartitionedAttributeSet INTEGER DEFAULT 0)"
)
# An older desktop Firefox: fewer columns.
SOURCE_SCHEMA = (
    "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', "
    "name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, lastAccessed INTEGER, creationTime INTEGER, "
    "isSecure INTEGER, isHttpOnly INTEGER, inBrowserElement INTEGER DEFAULT 0, sameSite INTEGER DEFAULT 0)"
)


def jar(path: Path, schema: str, rows: list[tuple[str, str, str]]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute(schema)
        db.executemany(
            "INSERT INTO moz_cookies (name, value, host, path, expiry, isSecure, isHttpOnly) VALUES (?, ?, ?, '/', 9999999999, 1, 1)",
            rows,
        )
    return path


def cookies(path: Path) -> dict[tuple[str, str], str]:
    with closing(sqlite3.connect(path)) as db:
        return {(name, host): value for name, host, value in db.execute("SELECT name, host, value FROM moz_cookies")}


LOGIN = "__Secure-next-auth.session-token.0"


def test_a_fresh_login_replaces_the_stale_source_session(tmp_path: Path) -> None:
    runtime = jar(tmp_path / "rt/cookies.sqlite", RUNTIME_SCHEMA, [
        (LOGIN, "fresh", ".chatgpt.com"),
        ("cf_clearance", "cf", ".chatgpt.com"),
        ("unrelated", "x", ".example.com"),
    ])
    source = jar(tmp_path / "src/cookies.sqlite", SOURCE_SCHEMA, [
        # Host-only, as a desktop Firefox stores it; the runtime's is `.chatgpt.com`.
        (LOGIN, "stale", "chatgpt.com"),
        ("SAPISID", "google", ".google.com"),
    ])

    written = promote_login(runtime, source, domains=("chatgpt.com",), login_cookies=(LOGIN,))

    assert written == 2
    after = cookies(source)
    assert after[(LOGIN, ".chatgpt.com")] == "fresh"
    assert (LOGIN, "chatgpt.com") not in after, "one row per cookie name, whatever the host spelling"
    assert after[("cf_clearance", ".chatgpt.com")] == "cf"
    assert after[("SAPISID", ".google.com")] == "google", "other providers' cookies are untouched"
    assert ("unrelated", ".example.com") not in after


def test_nothing_is_promoted_without_a_login(tmp_path: Path) -> None:
    runtime = jar(tmp_path / "rt/cookies.sqlite", RUNTIME_SCHEMA, [("cf_clearance", "cf", ".chatgpt.com")])
    source = jar(tmp_path / "src/cookies.sqlite", SOURCE_SCHEMA, [(LOGIN, "stale", ".chatgpt.com")])
    assert promote_login(runtime, source, domains=("chatgpt.com",), login_cookies=(LOGIN,)) == 0
    assert cookies(source)[(LOGIN, ".chatgpt.com")] == "stale"


def test_missing_jars_are_a_no_op(tmp_path: Path) -> None:
    assert promote_login(tmp_path / "nope", tmp_path / "nope2", domains=("a",), login_cookies=("b",)) == 0
