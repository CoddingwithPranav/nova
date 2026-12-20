"""Session bundles: what travels, what is stripped, and how an import merges."""

import json
import sqlite3
import tarfile
from pathlib import Path

import pytest

from core import bundle

MOZ_COOKIES = (
    "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL "
    "DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER)"
)


def profile(root: Path, name: str, cookies: list[tuple[str, str, str]], *, qwen_token: str | None = None) -> Path:
    """A Firefox profile directory holding the given (name, value, host) cookies."""
    directory = root / name
    directory.mkdir(parents=True)
    with sqlite3.connect(directory / "cookies.sqlite") as db:
        db.execute("PRAGMA journal_mode=WAL")  # as Firefox keeps it
        db.execute(MOZ_COOKIES)
        db.executemany(
            "INSERT INTO moz_cookies (name, value, host, path, expiry) VALUES (?, ?, ?, '/', 9999999999)",
            cookies,
        )
    if qwen_token is not None:
        storage = directory / bundle.QWEN_STORAGE_FILE
        storage.parent.mkdir(parents=True)
        with sqlite3.connect(storage) as db:
            db.execute("CREATE TABLE data (key TEXT, utf16_length INTEGER, value BLOB)")
            db.execute("INSERT INTO data VALUES ('token', ?, ?)", (len(qwen_token), qwen_token.encode()))
    return directory


def cookie_names(cookie_file: Path) -> set[tuple[str, str]]:
    with sqlite3.connect(cookie_file) as db:
        return set(db.execute("SELECT name, host FROM moz_cookies").fetchall())


GOOGLE = [("SAPISID", "s", ".google.com"), ("__Secure-1PSID", "p", ".google.com")]
CHATGPT = [("__Secure-next-auth.session-token.0", "t", "chatgpt.com")]
YOUTUBE = [("LOGIN_INFO", "l", ".youtube.com")]
FACEBOOK = [("c_user", "1", ".facebook.com"), ("xs", "x", ".facebook.com")]
PRIVATE = [("session", "bank", ".mybank.example"), ("cf_clearance", "cf", "chatgpt.com"), ("__cf_bm", "bm", ".chatgpt.com")]


def test_export_keeps_only_provider_cookies_and_never_the_clearance(tmp_path: Path) -> None:
    source = profile(tmp_path / "ff", "abcd1234.default-release", GOOGLE + CHATGPT + PRIVATE)
    archive = tmp_path / "bundle.tar.gz"

    entries = bundle.write_bundle([("default-release", source)], archive)

    assert [entry.id for entry in entries] == ["default-release"]
    # The user's own profile is untouched.
    assert ("session", ".mybank.example") in cookie_names(source / "cookies.sqlite")
    extracted = tmp_path / "out"
    bundle.safe_extract(archive, extracted)
    kept = cookie_names(extracted / "profiles/default-release/cookies.sqlite")
    assert kept == {("SAPISID", ".google.com"), ("__Secure-1PSID", ".google.com"), ("__Secure-next-auth.session-token.0", "chatgpt.com")}
    manifest = json.loads((extracted / "manifest.json").read_text())
    assert manifest["format"] == bundle.BUNDLE_FORMAT
    assert manifest["profiles"][0]["files"] == ["cookies.sqlite"]
    assert "bank" not in json.dumps(manifest)


def test_qwen_token_travels_with_its_profile(tmp_path: Path) -> None:
    source = profile(tmp_path / "ff", "q", [("cna", "x", ".qwen.ai")], qwen_token="bearer-1")
    archive = tmp_path / "bundle.tar.gz"
    entries = bundle.write_bundle([("q", source)], archive)
    assert entries[0].files == ("cookies.sqlite", bundle.QWEN_STORAGE_FILE)
    installed = bundle.install_bundle(archive, tmp_path / "root")
    assert installed[0].providers == ("qwen",)


def test_detect_providers_reads_what_the_profile_holds(tmp_path: Path) -> None:
    both = profile(tmp_path, "both", GOOGLE + CHATGPT)
    nothing = profile(tmp_path, "nothing", PRIVATE)
    assert bundle.detect_providers(both) == ("flow", "gemini", "youtube", "chatgpt")
    assert bundle.detect_providers(nothing) == ()


def test_youtube_and_facebook_sessions_travel_beside_google(tmp_path: Path) -> None:
    source = profile(tmp_path / "ff", "abcd1234.profile-2", GOOGLE + YOUTUBE + FACEBOOK + PRIVATE)
    archive = tmp_path / "bundle.tar.gz"
    bundle.write_bundle([("profile-2", source)], archive)
    extracted = tmp_path / "out"
    bundle.safe_extract(archive, extracted)
    kept = cookie_names(extracted / "profiles" / "profile-2" / "cookies.sqlite")
    assert ("LOGIN_INFO", ".youtube.com") in kept
    assert {("c_user", ".facebook.com"), ("xs", ".facebook.com")} <= kept
    assert ("session", ".mybank.example") not in kept
    assert bundle.detect_providers(source) == ("flow", "gemini", "youtube", "facebook")


def test_a_facebook_user_id_without_its_session_is_not_a_login(tmp_path: Path) -> None:
    leftover = profile(tmp_path, "leftover", [("c_user", "1", ".facebook.com")])
    assert bundle.detect_providers(leftover) == ()


def test_import_merges_and_reports_added_or_replaced(tmp_path: Path) -> None:
    root = tmp_path / "firefox-source"
    profile(root, "keep-me", GOOGLE)
    profile(root, "profile-1", CHATGPT)
    desktop = tmp_path / "desktop"
    archive = tmp_path / "bundle.tar.gz"
    bundle.write_bundle(
        [("profile-1", profile(desktop, "xyz.profile-1", GOOGLE + CHATGPT)), ("profile-2", profile(desktop, "p2", GOOGLE))],
        archive,
    )

    installed = bundle.install_bundle(archive, root)

    assert [(p.id, p.action, p.providers) for p in installed] == [
        ("profile-1", "replaced", ("flow", "gemini", "youtube", "chatgpt")),
        ("profile-2", "added", ("flow", "gemini", "youtube")),
    ]
    assert sorted(bundle.installed_profiles(root)) == ["keep-me", "profile-1", "profile-2"]
    assert not [p for p in root.iterdir() if p.name.startswith(".")], "no incoming/backup dirs left behind"
    assert (root / "profile-1").stat().st_mode & 0o777 == 0o700


def test_replace_all_removes_profiles_the_bundle_does_not_name(tmp_path: Path) -> None:
    root = tmp_path / "root"
    profile(root, "old", GOOGLE)
    archive = tmp_path / "bundle.tar.gz"
    bundle.write_bundle([("new", profile(tmp_path / "d", "new", GOOGLE))], archive)
    bundle.install_bundle(archive, root, replace_all=True)
    assert sorted(bundle.installed_profiles(root)) == ["new"]


def test_import_strips_a_bundle_that_was_not_sanitised(tmp_path: Path) -> None:
    """Defence in depth: a hand-made bundle full of unrelated cookies loses them here."""
    src = profile(tmp_path / "d", "p", GOOGLE + PRIVATE)
    root = tmp_path / "plain"
    (root / "profiles" / "p").mkdir(parents=True)
    bundle.snapshot_sqlite(src / "cookies.sqlite", root / "profiles/p/cookies.sqlite")
    (root / "manifest.json").write_text(
        json.dumps({"format": bundle.BUNDLE_FORMAT, "version": 2, "profiles": [{"id": "p", "path": "profiles/p", "files": ["cookies.sqlite"]}]})
    )
    archive = tmp_path / "b.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(root / "manifest.json", arcname="manifest.json")
        tar.add(root / "profiles", arcname="profiles")
    bundle.install_bundle(archive, tmp_path / "dest")
    assert cookie_names(tmp_path / "dest/p/cookies.sqlite") == {("SAPISID", ".google.com"), ("__Secure-1PSID", ".google.com")}


def test_legacy_v1_bundles_still_install(tmp_path: Path) -> None:
    src = profile(tmp_path / "d", "p", GOOGLE)
    root = tmp_path / "plain"
    (root / "profiles" / "p").mkdir(parents=True)
    bundle.snapshot_sqlite(src / "cookies.sqlite", root / "profiles/p/cookies.sqlite")
    (root / "manifest.json").write_text(
        json.dumps({"format": bundle.LEGACY_FORMAT, "version": 1, "profiles": [{"id": "p", "path": "profiles/p", "providers": ["flow"]}]})
    )
    archive = tmp_path / "b.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(root / "manifest.json", arcname="manifest.json")
        tar.add(root / "profiles", arcname="profiles")
    assert bundle.install_bundle(archive, tmp_path / "dest")[0].providers == ("flow", "gemini", "youtube")


@pytest.mark.parametrize(
    "member, message",
    [("../outside", "unsafe path"), ("profiles/p/history.sqlite", "undeclared file")],
)
def test_bundles_that_reach_outside_or_carry_extra_files_are_refused(tmp_path: Path, member: str, message: str) -> None:
    src = profile(tmp_path / "d", "p", GOOGLE)
    root = tmp_path / "plain"
    (root / "profiles" / "p").mkdir(parents=True)
    bundle.snapshot_sqlite(src / "cookies.sqlite", root / "profiles/p/cookies.sqlite")
    (root / "manifest.json").write_text(
        json.dumps({"format": bundle.BUNDLE_FORMAT, "version": 2, "profiles": [{"id": "p", "path": "profiles/p", "files": ["cookies.sqlite"]}]})
    )
    extra = tmp_path / "extra"
    extra.write_text("x")
    archive = tmp_path / "b.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(root / "manifest.json", arcname="manifest.json")
        tar.add(root / "profiles", arcname="profiles")
        tar.add(extra, arcname=member)
    with pytest.raises(bundle.BundleError, match=message):
        bundle.install_bundle(archive, tmp_path / "dest")


def test_account_ids_match_the_pools(tmp_path: Path) -> None:
    assert bundle.account_id_for(Path("abcd1234.default-release")) == "default-release"
    assert bundle.account_id_for(Path("Profile 2")) == "profile-2"


def test_an_email_in_the_manifest_lands_beside_the_profile(tmp_path: Path) -> None:
    from core.identity import read_identity

    src = profile(tmp_path / "d", "p", GOOGLE)
    archive = tmp_path / "b.tar.gz"
    bundle.write_bundle([("p", src)], archive, identities={"p": {"email": "me@gmail.com", "label": "Work"}})
    installed = bundle.install_bundle(archive, tmp_path / "dest")
    assert installed[0].email == "me@gmail.com"
    assert read_identity(tmp_path / "dest" / "p") == {**read_identity(tmp_path / "dest" / "p"), "googleEmail": "me@gmail.com", "label": "Work"}


def test_a_malformed_email_in_a_manifest_is_refused(tmp_path: Path) -> None:
    src = profile(tmp_path / "d", "p", GOOGLE)
    root = tmp_path / "plain"
    (root / "profiles" / "p").mkdir(parents=True)
    bundle.snapshot_sqlite(src / "cookies.sqlite", root / "profiles/p/cookies.sqlite")
    (root / "manifest.json").write_text(
        json.dumps({"format": bundle.BUNDLE_FORMAT, "version": 2, "profiles": [{"id": "p", "path": "profiles/p", "files": ["cookies.sqlite"], "email": "<script>"}]})
    )
    archive = tmp_path / "b.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(root / "manifest.json", arcname="manifest.json")
        tar.add(root / "profiles", arcname="profiles")
    with pytest.raises(bundle.BundleError, match="malformed email"):
        bundle.install_bundle(archive, tmp_path / "dest")


def test_the_accounts_a_profile_holds_travel_with_it_and_reach_the_identity(tmp_path: Path) -> None:
    source = profile(tmp_path / "ff", "p2", GOOGLE + FACEBOOK)
    archive = tmp_path / "bundle.tar.gz"
    held = {"google": [{"email": "a@example.com", "name": "A"}], "facebook": {"user_id": "1", "name": "A"}}
    bundle.write_bundle([("p2", source)], archive)
    # The exporter writes the same manifest with `accounts` beside each profile.
    extracted = tmp_path / "x"
    bundle.safe_extract(archive, extracted)
    manifest = json.loads((extracted / "manifest.json").read_text())
    manifest["profiles"][0]["accounts"] = held
    (extracted / "manifest.json").write_text(json.dumps(manifest))
    rebuilt = tmp_path / "rebuilt.tar.gz"
    with tarfile.open(rebuilt, "w:gz") as tar:
        for item in extracted.iterdir():
            tar.add(item, arcname=item.name)
    root = tmp_path / "root"
    bundle.install_bundle(rebuilt, root)
    from core.identity import read_identity

    assert json.loads(read_identity(root / "p2")["accounts"]) == held


def test_an_account_list_naming_an_unknown_provider_is_refused(tmp_path: Path) -> None:
    with pytest.raises(bundle.BundleError, match="malformed account list"):
        bundle._check_accounts("p", {"bank": {}})
