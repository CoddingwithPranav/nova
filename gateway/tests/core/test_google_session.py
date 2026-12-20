"""One Google login, rotated by one party, with Firefox kept signed in.

The bug these guard: three holders of one Firefox login (Firefox, Gemini's
auto-refresh, Flow's headless browser) each rotated `__Secure-1PSIDTS` on their
own, and the holder of the superseded value - usually the user's Firefox - was
signed out by Google.
"""

import json
import os
import sqlite3
from pathlib import Path

import pytest

from core import google_session


def jar(psidts: str = "old-ts", psid: str = "psid") -> list[dict]:
    return [
        {"name": "__Secure-1PSID", "value": psid, "domain": ".google.com", "path": "/"},
        {"name": "__Secure-1PSIDTS", "value": psidts, "domain": ".google.com", "path": "/"},
        {"name": "__Secure-3PSIDTS", "value": psidts, "domain": ".google.com", "path": "/"},
    ]


def firefox_profile(tmp_path: Path, psidts: str = "old-ts", psid: str = "psid") -> Path:
    """A cookies.sqlite with Firefox's own moz_cookies layout, as far as it matters."""
    cookie_file = tmp_path / "cookies.sqlite"
    with sqlite3.connect(cookie_file) as db:
        db.execute(
            "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT "
            "NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT)"
        )
        db.executemany(
            "INSERT INTO moz_cookies (name, value, host, path) VALUES (?, ?, ?, '/')",
            [
                ("__Secure-1PSID", psid, ".google.com"),
                ("__Secure-1PSIDTS", psidts, ".google.com"),
                ("__Secure-3PSIDTS", psidts, ".google.com"),
                ("NID", "nid", ".google.com"),
            ],
        )
    return cookie_file


def stored(cookie_file: Path) -> dict[str, str]:
    with sqlite3.connect(cookie_file) as db:
        return dict(db.execute("SELECT name, value FROM moz_cookies").fetchall())


def test_rotated_values_are_written_back_into_a_closed_firefox(tmp_path: Path) -> None:
    # This is what keeps the user's browser signed in: it opens holding the
    # value the gateway rotated to, not the one Google has superseded.
    cookie_file = firefox_profile(tmp_path)
    assert google_session.write_back(cookie_file, "psid", {"__Secure-1PSIDTS": "new-ts", "__Secure-3PSIDTS": "new-ts"}) == 2
    assert stored(cookie_file)["__Secure-1PSIDTS"] == "new-ts"
    assert stored(cookie_file)["NID"] == "nid"


def test_a_running_firefox_is_never_written_to(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # It holds its own copy in memory and would overwrite ours anyway.
    cookie_file = firefox_profile(tmp_path)
    monkeypatch.setattr(google_session, "_lock_is_live", lambda _p: True)
    assert google_session.write_back(cookie_file, "psid", {"__Secure-1PSIDTS": "new-ts"}) == 0
    assert stored(cookie_file)["__Secure-1PSIDTS"] == "old-ts"


def test_a_new_sign_in_is_never_overwritten_with_the_old_session(tmp_path: Path) -> None:
    cookie_file = firefox_profile(tmp_path, psid="signed-in-again")
    assert google_session.write_back(cookie_file, "old-login", {"__Secure-1PSIDTS": "new-ts"}) == 0
    assert stored(cookie_file)["__Secure-1PSIDTS"] == "old-ts"


def test_remember_writes_what_gemini_webapi_reads() -> None:
    assert google_session.remember(jar("fresh"))
    path = Path(os.environ["GEMINI_COOKIE_PATH"]) / ".cached_cookies_psid.json"
    assert {c["name"]: c["value"] for c in json.loads(path.read_text())} == {
        "__Secure-1PSID": "psid",
        "__Secure-1PSIDTS": "fresh",
        "__Secure-3PSIDTS": "fresh",
    }
    assert not google_session.remember(jar("fresh"))


@pytest.mark.asyncio
async def test_nothing_rotates_while_firefox_holds_the_profile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Firefox is the rotator then; a second one is exactly what signed it out.
    monkeypatch.setattr(google_session, "_lock_is_live", lambda _p: True)
    assert await google_session.rotate(firefox_profile(tmp_path)) is None


@pytest.mark.asyncio
async def test_the_keeper_passes_on_firefoxs_rotation_and_does_not_add_its_own(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cookie_file = firefox_profile(tmp_path)
    monkeypatch.setattr(google_session, "read", lambda _f: jar(stored(cookie_file)["__Secure-1PSIDTS"]))
    monkeypatch.setattr(google_session, "_lock_is_live", lambda _p: True)

    async def refuse(_f):
        raise AssertionError("rotated while Firefox was running")

    monkeypatch.setattr(google_session, "rotate", refuse)
    keeper = google_session.SessionKeeper()
    seen: list[str | None] = []
    keeper._watched[cookie_file] = google_session._Watched(
        listeners=[lambda c: seen.append(google_session.psidts(c))]
    )

    await keeper.check(cookie_file, interval=0)
    with sqlite3.connect(cookie_file) as db:
        db.execute("UPDATE moz_cookies SET value = 'firefox-rotated' WHERE name = '__Secure-1PSIDTS'")
    await keeper.check(cookie_file, interval=0)

    assert seen == ["firefox-rotated"]


@pytest.mark.asyncio
async def test_the_keeper_rotates_a_closed_profile_once_the_interval_is_up(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cookie_file = firefox_profile(tmp_path)
    monkeypatch.setattr(google_session, "read", lambda _f: jar())
    monkeypatch.setattr(google_session, "_lock_is_live", lambda _p: False)
    rotations: list[Path] = []

    async def rotate(f):
        rotations.append(f)
        return jar("rotated")

    monkeypatch.setattr(google_session, "rotate", rotate)
    keeper = google_session.SessionKeeper()
    seen: list[str | None] = []
    keeper._watched[cookie_file] = google_session._Watched(
        listeners=[lambda c: seen.append(google_session.psidts(c))]
    )
    google_session._last_rotation.pop(cookie_file, None)

    await keeper.check(cookie_file, interval=600)
    assert rotations == []  # just started: the value read is as good as any
    google_session._last_rotation[cookie_file] -= 601
    await keeper.check(cookie_file, interval=600)
    assert rotations == [cookie_file]
    assert seen == ["rotated"]


def test_cookies_are_read_including_firefoxs_write_ahead_log(tmp_path: Path) -> None:
    # browser_cookie3 copies cookies.sqlite alone and so served the login as it
    # was before Firefox last rotated it - the superseded value that gets a
    # Google session signed out. Firefox's newest writes live in the WAL.
    from core.accounts import cookies_for

    cookie_file = tmp_path / "cookies.sqlite"
    writer = sqlite3.connect(cookie_file)
    writer.execute("PRAGMA journal_mode=WAL")
    writer.execute("PRAGMA wal_autocheckpoint=0")
    writer.execute(
        "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL "
        "DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, "
        "lastAccessed INTEGER, creationTime INTEGER, isSecure INTEGER, isHttpOnly INTEGER)"
    )
    writer.execute(
        "INSERT INTO moz_cookies (name, value, host, path, expiry, isSecure, isHttpOnly) "
        "VALUES ('__Secure-1PSIDTS', 'old', '.google.com', '/', 4102444800, 1, 1)"
    )
    writer.commit()
    writer.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    writer.execute("UPDATE moz_cookies SET value = 'rotated-by-firefox'")
    writer.commit()
    try:
        assert (tmp_path / "cookies.sqlite-wal").stat().st_size > 0
        values = {c["name"]: c["value"] for c in cookies_for(cookie_file, ("google.com",))}
        assert values["__Secure-1PSIDTS"] == "rotated-by-firefox"
    finally:
        writer.close()


class _RefusingGoogle:
    """curl_cffi's AsyncSession, answering RotateCookies with a fixed status."""

    calls = 0
    status = 401

    def __init__(self, **_kwargs) -> None:
        self.cookies = type("Jar", (), {"set": lambda *a, **k: None, "jar": []})()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc) -> None:
        return None

    async def post(self, *_a, **_k):
        type(self).calls += 1
        return type("Response", (), {"status_code": type(self).status})()


@pytest.mark.asyncio
async def test_a_refused_profile_is_not_asked_again_every_ten_minutes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # nova, 2026-10-18: sixteen refused profiles asked every ten minutes,
    # 2,300 refusals a day from one datacentre address.
    import curl_cffi.requests

    cookie_file = firefox_profile(tmp_path)
    monkeypatch.setattr(google_session, "read", lambda _f: jar(stored(cookie_file)["__Secure-1PSIDTS"]))
    monkeypatch.setattr(google_session, "_lock_is_live", lambda _p: False)
    monkeypatch.setattr(curl_cffi.requests, "AsyncSession", _RefusingGoogle)
    _RefusingGoogle.calls = 0
    google_session._last_rotation.pop(cookie_file, None)
    google_session._refused.pop(cookie_file, None)

    assert await google_session.rotate(cookie_file) is None
    assert _RefusingGoogle.calls == 1
    # Eleven minutes later the keep-alive would have asked again; refused once, it waits 10 min.
    google_session._last_rotation[cookie_file] -= 11 * 60
    await google_session.rotate(cookie_file)
    assert _RefusingGoogle.calls == 2
    # Refused twice: the next try waits 20 minutes, so eleven is not enough.
    google_session._last_rotation[cookie_file] -= 11 * 60
    await google_session.rotate(cookie_file)
    assert _RefusingGoogle.calls == 2


@pytest.mark.asyncio
async def test_a_changed_profile_is_asked_again_at_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import curl_cffi.requests

    cookie_file = firefox_profile(tmp_path)
    monkeypatch.setattr(google_session, "read", lambda _f: jar(stored(cookie_file)["__Secure-1PSIDTS"]))
    monkeypatch.setattr(google_session, "_lock_is_live", lambda _p: False)
    monkeypatch.setattr(curl_cffi.requests, "AsyncSession", _RefusingGoogle)
    _RefusingGoogle.calls = 0
    google_session._last_rotation.pop(cookie_file, None)
    google_session._refused[cookie_file] = ("old-ts", 5)
    with sqlite3.connect(cookie_file) as db:
        db.execute("UPDATE moz_cookies SET value = 'signed-in-again' WHERE name = '__Secure-1PSIDTS'")
    google_session._last_rotation[cookie_file] = 0.0
    await google_session.rotate(cookie_file)
    assert _RefusingGoogle.calls == 1


def test_a_newer_session_a_browser_was_handed_is_kept_in_the_profile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Flow's browser was handed a fresh PSIDTS and kept it in memory; Google
    # then refused the profile's copy and Gemini called the account signed out.
    cookie_file = firefox_profile(tmp_path)
    monkeypatch.setattr(google_session, "read", lambda _f: jar(stored(cookie_file)["__Secure-1PSIDTS"]))
    monkeypatch.setattr(google_session, "_lock_is_live", lambda _p: False)
    google_session._refused[cookie_file] = ("old-ts", 3)
    assert google_session.adopt(cookie_file, jar("browser-ts"), holder="Flow (p1)")
    assert stored(cookie_file)["__Secure-1PSIDTS"] == "browser-ts"
    assert stored(cookie_file)["__Secure-3PSIDTS"] == "browser-ts"
    assert cookie_file not in google_session._refused


def test_a_browsers_session_from_another_sign_in_is_never_kept(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cookie_file = firefox_profile(tmp_path)
    monkeypatch.setattr(google_session, "read", lambda _f: jar(stored(cookie_file)["__Secure-1PSIDTS"]))
    monkeypatch.setattr(google_session, "_lock_is_live", lambda _p: False)
    assert not google_session.adopt(cookie_file, jar("browser-ts", psid="someone-else"), holder="Flow (p1)")
    assert stored(cookie_file)["__Secure-1PSIDTS"] == "old-ts"


def test_the_same_session_is_not_rewritten(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cookie_file = firefox_profile(tmp_path)
    monkeypatch.setattr(google_session, "read", lambda _f: jar(stored(cookie_file)["__Secure-1PSIDTS"]))
    assert not google_session.adopt(cookie_file, jar("old-ts"), holder="Flow (p1)")


def test_google_listing_a_valid_account_is_signed_in() -> None:
    assert google_session.login_state_of([["gaia.l.a", 1, "A", "a@x", "", 1, 0]]) == "signed_in"


def test_google_listing_only_signed_out_accounts_is_signed_out() -> None:
    # What nova's sixteen refused profiles answered: the account, state 0.
    assert google_session.login_state_of([["gaia.l.a", 1, "A", "a@x", "", 0, 0]]) == "signed_out"
    assert google_session.login_state_of([]) == "signed_out"


def test_an_unknown_answer_is_no_verdict() -> None:
    assert google_session.login_state_of(None) is None
    assert google_session.login_state_of("oops") is None
