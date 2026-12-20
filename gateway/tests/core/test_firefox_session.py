from pathlib import Path

import pytest

from core.firefox import profiles
from core.firefox.profiles import (
    PROFILE_DIR_ENV,
    discover_firefox_profiles,
    load_cookies,
)


def make_profile(root: Path, name: str) -> Path:
    profile = root / name
    profile.mkdir(parents=True)
    (profile / "cookies.sqlite").write_bytes(b"")
    return profile


def write_ini(root: Path, body: str) -> None:
    root.mkdir(parents=True, exist_ok=True)
    (root / "profiles.ini").write_text(body)


@pytest.fixture
def no_roots(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(PROFILE_DIR_ENV, raising=False)
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", ())


def test_install_default_wins_over_default_flag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(PROFILE_DIR_ENV, raising=False)
    make_profile(tmp_path, "aaa.default")
    make_profile(tmp_path, "bbb.default-release")
    write_ini(
        tmp_path,
        "[Install01]\nDefault=bbb.default-release\n\n"
        "[Profile0]\nPath=aaa.default\nIsRelative=1\nDefault=1\n\n"
        "[Profile1]\nPath=bbb.default-release\nIsRelative=1\n",
    )
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", (tmp_path,))

    found = discover_firefox_profiles()

    assert [path.parent.name for path in found] == ["bbb.default-release", "aaa.default"]


def test_absolute_profile_path_is_not_joined_to_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(PROFILE_DIR_ENV, raising=False)
    root = tmp_path / "root"
    elsewhere = make_profile(tmp_path / "elsewhere", "abs.default")
    write_ini(root, f"[Profile0]\nPath={elsewhere}\nIsRelative=0\n")
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", (root,))

    assert discover_firefox_profiles() == [elsewhere / "cookies.sqlite"]


def test_roots_without_profiles_ini_are_skipped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(PROFILE_DIR_ENV, raising=False)
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", (tmp_path / "missing", tmp_path))

    assert discover_firefox_profiles() == []


def test_env_override_is_exclusive(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "root"
    make_profile(root, "ini.default")
    write_ini(root, "[Profile0]\nPath=ini.default\nIsRelative=1\nDefault=1\n")
    override = make_profile(tmp_path, "override")
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", (root,))
    monkeypatch.setenv(PROFILE_DIR_ENV, str(override))

    assert discover_firefox_profiles() == [override / "cookies.sqlite"]


def test_a_bad_env_override_does_not_fall_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "root"
    make_profile(root, "ini.default")
    write_ini(root, "[Profile0]\nPath=ini.default\nIsRelative=1\nDefault=1\n")
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", (root,))
    monkeypatch.setenv(PROFILE_DIR_ENV, str(tmp_path / "nope"))

    assert discover_firefox_profiles() == []


def test_env_override_accepts_a_cookie_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_roots: None
) -> None:
    override = make_profile(tmp_path, "override")
    monkeypatch.setenv(PROFILE_DIR_ENV, str(override / "cookies.sqlite"))

    assert discover_firefox_profiles() == [override / "cookies.sqlite"]


def test_imported_roots_come_first_and_need_no_profiles_ini(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A server has no Firefox: the lab imports profiles under one root, and every
    directory there holding a cookies.sqlite is an account, listed by name."""
    monkeypatch.delenv(PROFILE_DIR_ENV, raising=False)
    imported = tmp_path / "firefox-source"
    for name in ("profile-2", "default-release", "empty"):
        (imported / name).mkdir(parents=True)
    (imported / "profile-2" / "cookies.sqlite").write_bytes(b"")
    (imported / "default-release" / "cookies.sqlite").write_bytes(b"")
    desktop = tmp_path / "desktop"
    desktop.mkdir()
    (desktop / "profiles.ini").write_text(
        "[Profile0]\nName=default\nIsRelative=1\nPath=abc.default\nDefault=1\n"
    )
    (desktop / "abc.default").mkdir()
    (desktop / "abc.default" / "cookies.sqlite").write_bytes(b"")
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", (desktop,))
    monkeypatch.setenv(profiles.PROFILE_ROOTS_ENV, f"{tmp_path / 'missing'}:{imported}")

    assert discover_firefox_profiles() == [
        imported / "default-release" / "cookies.sqlite",
        imported / "profile-2" / "cookies.sqlite",
        desktop / "abc.default" / "cookies.sqlite",
    ]


class FakeCookie:
    def __init__(self, name: str, value: str, expired: bool = False) -> None:
        self.name = name
        self.value = value
        self._expired = expired

    def is_expired(self) -> bool:
        return self._expired


def fake_bc3(monkeypatch: pytest.MonkeyPatch, behaviour: dict) -> None:
    import browser_cookie3 as bc3

    def firefox(cookie_file: str, domain_name: str = "") -> list:
        result = behaviour[Path(cookie_file).parent.name]
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(bc3, "firefox", firefox)


def test_load_skips_unreadable_and_signed_out_profiles(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_roots: None
) -> None:
    import browser_cookie3 as bc3

    for name in ("locked", "signed-out", "signed-in"):
        make_profile(tmp_path, name)
    monkeypatch.setattr(
        profiles,
        "discover_firefox_profiles",
        lambda: [tmp_path / name / "cookies.sqlite" for name in ("locked", "signed-out", "signed-in")],
    )
    fake_bc3(
        monkeypatch,
        {
            "locked": bc3.BrowserCookieError("db is locked"),
            "signed-out": [FakeCookie("NID", "n")],
            "signed-in": [
                FakeCookie("__Secure-1PSID", "psid"),
                FakeCookie("__Secure-1PSIDTS", "psidts"),
            ],
        },
    )

    found = load_cookies("google.com", "__Secure-1PSID")

    assert found is not None
    assert found.values["__Secure-1PSID"] == "psid"
    assert found.get("__Secure-1PSIDTS") == "psidts"
    assert found.profile_path.parent.name == "signed-in"
    assert "signed-in" in found.source


def test_load_ignores_expired_cookies(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_roots: None
) -> None:
    make_profile(tmp_path, "stale")
    monkeypatch.setattr(
        profiles, "discover_firefox_profiles", lambda: [tmp_path / "stale" / "cookies.sqlite"]
    )
    fake_bc3(monkeypatch, {"stale": [FakeCookie("__Secure-1PSID", "psid", expired=True)]})

    assert load_cookies("google.com", "__Secure-1PSID") is None


def test_load_returns_none_without_any_profile(
    monkeypatch: pytest.MonkeyPatch, no_roots: None
) -> None:
    monkeypatch.setattr(profiles, "discover_firefox_profiles", list)

    assert load_cookies("google.com", "__Secure-1PSID") is None


def test_load_cookies_requires_the_named_login_cookie(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_roots: None
) -> None:
    # A profile that merely visited the site must not count as a signed-in one.
    make_profile(tmp_path, "visited")
    monkeypatch.setattr(
        profiles, "discover_firefox_profiles", lambda: [tmp_path / "visited" / "cookies.sqlite"]
    )
    fake_bc3(monkeypatch, {"visited": [FakeCookie("__Host-next-auth.csrf-token", "c")]})

    assert load_cookies("chatgpt.com", "__Secure-next-auth.session-token.0") is None


# -- localStorage ----------------------------------------------------------


def write_local_storage(
    profile: Path, origin: str, key: str, value: bytes, utf16_length: int
) -> None:
    import sqlite3

    database = profile / "storage" / "default" / f"https+++{origin}" / "ls" / "data.sqlite"
    database.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(database)
    con.execute("CREATE TABLE IF NOT EXISTS data (key TEXT, value BLOB, utf16_length INTEGER)")
    con.execute("INSERT INTO data VALUES (?, ?, ?)", (key, value, utf16_length))
    con.commit()
    con.close()


def test_utf8_values_are_not_truncated(tmp_path: Path) -> None:
    from core.firefox import read_local_storage

    # Firefox stores utf16_length as a CHARACTER COUNT, not an encoding flag.
    # Treating it as a flag UTF-16-decodes this UTF-8 value and halves it, which
    # silently corrupted the Qwen token and every Perchance userKey.
    key = "f" * 64
    write_local_storage(tmp_path, "example.org", "userKey-0", key.encode(), 64)

    assert read_local_storage(tmp_path, "example.org", "userKey-0") == key


def test_genuine_utf16_values_are_decoded(tmp_path: Path) -> None:
    from core.firefox import read_local_storage

    # A real UTF-16 payload is exactly twice its character count in bytes.
    write_local_storage(
        tmp_path, "example.org", "token", "jwt.abc".encode("utf-16-le"), 7
    )

    assert read_local_storage(tmp_path, "example.org", "token") == "jwt.abc"


def test_missing_database_or_key_returns_none(tmp_path: Path) -> None:
    from core.firefox import read_local_storage

    assert read_local_storage(tmp_path, "example.org", "token") is None

    write_local_storage(tmp_path, "example.org", "other", b"value", 5)
    assert read_local_storage(tmp_path, "example.org", "token") is None
