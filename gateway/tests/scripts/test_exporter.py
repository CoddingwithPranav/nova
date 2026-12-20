"""The lab's stdlib exporter (apps/api/src/gateway/exporter.py) produces a
bundle `core.bundle` installs, with nothing but provider cookies in it."""

import importlib.util
import json
import sqlite3
import tarfile
from pathlib import Path

import pytest

from core import bundle

EXPORTER = Path(__file__).resolve().parents[3] / "apps" / "api" / "src" / "gateway" / "exporter.py"

spec = importlib.util.spec_from_file_location("lab_exporter", EXPORTER)
exporter = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(exporter)

MOZ = (
    "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', "
    "name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER)"
)


def firefox_root(tmp_path: Path) -> Path:
    root = tmp_path / ".config" / "mozilla" / "firefox"
    (root / "abcd1234.default-release").mkdir(parents=True)
    (root / "efgh5678.profile-2").mkdir(parents=True)
    (root / "profiles.ini").write_text(
        "[Profile0]\nName=default-release\nIsRelative=1\nPath=abcd1234.default-release\nDefault=1\n"
    )
    with sqlite3.connect(root / "abcd1234.default-release" / "cookies.sqlite") as db:
        db.execute("PRAGMA journal_mode=WAL")  # as Firefox keeps it
        db.execute(MOZ)
        db.executemany(
            "INSERT INTO moz_cookies (name, value, host, path, expiry) VALUES (?, ?, ?, '/', 9999999999)",
            [
                ("SAPISID", "s", ".google.com"),
                ("__Secure-1PSID", "p", ".google.com"),
                ("__Secure-next-auth.session-token.0", "t", "chatgpt.com"),
                ("cf_clearance", "cf", "chatgpt.com"),
                ("session", "bank", ".mybank.example"),
            ],
        )
    # An unlisted profile with a Qwen login.
    qwen = root / "efgh5678.profile-2"
    with sqlite3.connect(qwen / "cookies.sqlite") as db:
        db.execute("PRAGMA journal_mode=WAL")  # as Firefox keeps it
        db.execute(MOZ)
        db.execute("INSERT INTO moz_cookies (name, value, host, path, expiry) VALUES ('cna', 'x', '.qwen.ai', '/', 9999999999)")
    storage = qwen / exporter.QWEN_STORAGE
    storage.parent.mkdir(parents=True)
    with sqlite3.connect(storage) as db:
        db.execute("CREATE TABLE data (key TEXT, utf16_length INTEGER, value BLOB)")
        db.execute("INSERT INTO data VALUES ('token', 6, ?)", (b"bearer",))
    # A profile with nothing of interest.
    (root / "empty").mkdir()
    with sqlite3.connect(root / "empty" / "cookies.sqlite") as db:
        db.execute("PRAGMA journal_mode=WAL")  # as Firefox keeps it
        db.execute(MOZ)
    return root


def test_exporter_bundle_installs_through_core_bundle(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    root = firefox_root(tmp_path)
    monkeypatch.setattr(exporter.Path, "home", classmethod(lambda cls: tmp_path))
    dirs = [p for r in exporter.firefox_roots() for p in exporter.profiles_in(r)]
    assert [d.name for d in dirs] == ["abcd1234.default-release", "efgh5678.profile-2", "empty"]

    payload, entries = exporter.build(dirs, tmp_path / "scratch")
    assert [(e["id"], e["providers"]) for e in entries] == [
        ("default-release", ["flow", "gemini", "youtube", "chatgpt"]),
        ("profile-2", ["qwen"]),
    ]
    assert "skip empty" in capsys.readouterr().out
    # The user's jar is untouched.
    with sqlite3.connect(root / "abcd1234.default-release" / "cookies.sqlite") as db:
        assert db.execute("SELECT count(*) FROM moz_cookies").fetchone() == (5,)

    archive = tmp_path / "b.tar.gz"
    archive.write_bytes(payload)
    with tarfile.open(archive) as tar:
        manifest = json.load(tar.extractfile("manifest.json"))
        names = tar.getnames()
    assert manifest["format"] == bundle.BUNDLE_FORMAT and "providers" not in manifest["profiles"][0]
    assert "profiles/profile-2/" + str(exporter.QWEN_STORAGE) in names

    installed = bundle.install_bundle(archive, tmp_path / "dest")
    assert [(p.id, p.providers, p.action) for p in installed] == [
        ("default-release", ("flow", "gemini", "youtube", "chatgpt"), "added"),
        ("profile-2", ("qwen",), "added"),
    ]
    with sqlite3.connect(tmp_path / "dest" / "default-release" / "cookies.sqlite") as db:
        kept = {name for (name,) in db.execute("SELECT name FROM moz_cookies")}
    assert kept == {"SAPISID", "__Secure-1PSID", "__Secure-next-auth.session-token.0"}
    assert b"bank" not in payload and b"mybank" not in (tmp_path / "dest" / "default-release" / "cookies.sqlite").read_bytes()


def test_exporter_ids_match_the_gateways(tmp_path: Path) -> None:
    for name in ("abcd1234.default-release", "Profile 2", "xyz"):
        assert exporter.account_id_for(Path(name)) == bundle.account_id_for(Path(name))


SWITCHER = Path(__file__).resolve().parents[1] / "fixtures" / "youtube" / "account_switcher.json"


def jar(tmp_path: Path, cookies: list[tuple[str, str, str]]) -> Path:
    target = tmp_path / "cookies.sqlite"
    with sqlite3.connect(target) as db:
        db.execute(MOZ)
        db.executemany(
            "INSERT INTO moz_cookies (name, value, host, path, expiry) VALUES (?, ?, ?, '/', 9999999999)", cookies
        )
    return target


def test_identify_names_every_google_account_and_youtube_channel(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cookies = jar(tmp_path, [("SAPISID", "s", ".google.com"), ("LOGIN_INFO", "l", ".youtube.com")])
    list_accounts = json.dumps(
        ["gaia.l.a.r", [["gaia.l.a", 1, "Pranav", "a@example.com", "https://lh3/a.jpg", 1], ["gaia.l.a", 1, "Food", "b@example.com", "https://lh3/b.jpg", 1]]]
    )
    switcher = ")]}'\n" + json.dumps(json.loads(SWITCHER.read_text())["response"])
    asked: list[str] = []

    def fetch(url: str, jar: str, *, data: bytes | None = None, origin: str | None = None) -> str | None:
        asked.append(url)
        return list_accounts if "ListAccounts" in url else switcher

    monkeypatch.setattr(exporter, "_fetch", fetch)
    found = exporter.identify(cookies, ["flow", "gemini", "youtube"])
    assert [(g["name"], g["email"], g["authuser"]) for g in found["google"]] == [("Pranav", "a@example.com", 0), ("Food", "b@example.com", 1)]
    assert found["google"][0]["photo"] == "https://lh3/a.jpg"
    assert [(c["title"], c["channel_id"], c["authuser"]) for c in found["youtube"]] == [
        ("Pranav Mishra", "UCdemochannel03xxxxxxxxx", 0),
        ("Demo Kitchen", "UCdemochannel05xxxxxxxxx", 1),
    ]
    assert any(line.startswith("YouTube   Demo Kitchen") for line in exporter.describe(found))


def test_identify_reads_the_facebook_login_and_survives_offline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cookies = jar(tmp_path, [("c_user", "61594128428762", ".facebook.com"), ("xs", "x", ".facebook.com")])
    monkeypatch.setattr(exporter, "_fetch", lambda url, jar, data=None, origin=None: "<html><title>Pranav Mishra | Facebook</title></html>")
    found = exporter.identify(cookies, ["facebook"])
    assert found["facebook"]["user_id"] == "61594128428762"
    assert found["facebook"]["name"] == "Pranav Mishra"
    assert found["facebook"]["photo"].endswith("/61594128428762/picture?type=large")
    monkeypatch.setattr(exporter, "_fetch", lambda url, jar, data=None, origin=None: None)
    assert exporter.identify(cookies, ["facebook"])["facebook"]["name"] is None
