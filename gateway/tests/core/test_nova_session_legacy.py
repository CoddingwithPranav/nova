"""An account Playwright's Firefox signed in stays signed in under Nova Browser."""

import json
import sqlite3
from contextlib import closing

from core.nova_browser import session_store

NOW = 1_800_000_000.0


def _profile(tmp_path, rows):
    with closing(sqlite3.connect(tmp_path / "cookies.sqlite")) as db:
        db.execute(
            "CREATE TABLE moz_cookies (originAttributes TEXT, name TEXT, value TEXT, host TEXT, path TEXT,"
            " expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER)"
        )
        db.executemany("INSERT INTO moz_cookies VALUES (?,?,?,?,?,?,?,?,?)", rows)
        db.commit()
    return tmp_path


def test_a_profile_without_a_snapshot_loads_its_old_jar(tmp_path):
    profile = _profile(tmp_path, [
        ("", "SID", "live", ".google.com", "/", int((NOW + 3600) * 1000), 1, 1, 0),
        ("", "OLD", "gone", ".google.com", "/", int(NOW - 10), 1, 0, 1),
        ("^userContextId=2", "OTHER", "x", ".google.com", "/", 0, 0, 0, 1),
    ])
    cookies = session_store.legacy(profile, now=NOW)
    assert [c["name"] for c in cookies] == ["SID"]
    assert cookies[0]["expires"] == NOW + 3600
    assert cookies[0]["httpOnly"] is True and cookies[0]["sameSite"] == "None"
    assert [c["name"] for c in session_store.load(profile) if c["name"] == "SID"] == ["SID"]


def test_a_snapshot_wins_over_the_old_jar(tmp_path):
    profile = _profile(tmp_path, [("", "SID", "old", ".google.com", "/", 0, 1, 1, 1)])
    (profile / session_store.SNAPSHOT).write_text(json.dumps({"cookies": [{"name": "SID", "value": "new", "domain": ".google.com"}]}))
    assert [c["value"] for c in session_store.load(profile)] == ["new"]


def test_no_profile_no_cookies(tmp_path):
    assert session_store.load(tmp_path) == []
