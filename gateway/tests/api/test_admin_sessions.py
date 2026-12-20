"""`/admin/sessions/*`: the roster, the import, and display sessions.

The display is a fake: nothing here starts Xvfb or a browser (conftest forbids
it). What is tested is the wiring - which profile a session opens, that a
runtime session suspends the account and a finish resumes it, that an import
of a known account is picked up live and an unknown one schedules a restart.
"""

from __future__ import annotations

import asyncio
import signal
import sqlite3
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx
import pytest

from core import bundle
from core.accounts import Account
from core.display import DisplayManager
from core.firefox import profiles
from core.identity import read_identity, write_identity
from core.pool import AccountPool
from gateway.admin import accounts as admin_accounts
from gateway.admin import routes as admin_routes
from gateway.main import ServiceRuntime, create_app
from gateway.openai.settings import GatewaySettings
from wrappers.chatgpt.config import Settings as ChatGptSettings
from wrappers.chatgpt.main import create_app as create_chatgpt_app

KEY = "test-key"
AUTH = {"Authorization": f"Bearer {KEY}"}
MOZ = (
    "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', "
    "name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER)"
)


def source_profile(root: Path, name: str, cookies: list[tuple[str, str, str]]) -> Path:
    directory = root / name
    directory.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(directory / "cookies.sqlite") as db:
        db.execute("PRAGMA journal_mode=WAL")  # as Firefox keeps it
        db.execute(MOZ)
        db.executemany(
            "INSERT INTO moz_cookies (name, value, host, path, expiry) VALUES (?, ?, ?, '/', 9999999999)", cookies
        )
    return directory


CHATGPT_COOKIES = [("__Secure-next-auth.session-token.0", "t", "chatgpt.com")]
GOOGLE_COOKIES = [("SAPISID", "s", ".google.com"), ("__Secure-1PSID", "p", ".google.com")]


class FakeProcess:
    """A Popen that is alive until told otherwise.

    It has a `pid` because a real one always does, and teardown signals the
    process *group* it leads: `start_new_session=True` makes every browser a
    group leader, and signalling the leader alone left a forking launcher's
    real Firefox holding the profile lock.
    """

    _next_pid = 4000

    def __init__(self, command: list[str]) -> None:
        self.command = command
        self.exit: int | None = None
        self.terminated = False
        self.signals: list[int] = []
        FakeProcess._next_pid += 1
        self.pid = FakeProcess._next_pid

    def poll(self) -> int | None:
        return self.exit

    def send_signal(self, sig: int) -> None:
        self.signals.append(sig)
        self.exit = 0 if sig == signal.SIGTERM else -9
        self.terminated = True

    def terminate(self) -> None:
        self.terminated = True
        self.exit = 0

    def kill(self) -> None:
        self.exit = -9

    def wait(self, timeout: float | None = None) -> int:
        return self.exit or 0


class FakeSpawn:
    def __init__(self) -> None:
        self.processes: list[FakeProcess] = []
        self.environments: list[dict[str, str]] = []

    def __call__(self, command: list[str], **kwargs: Any) -> FakeProcess:
        process = FakeProcess(command)
        self.processes.append(process)
        self.environments.append(dict(kwargs.get("env") or {}))
        return process

    def named(self, name: str) -> list[FakeProcess]:
        return [p for p in self.processes if Path(p.command[0]).name == name]


class FakeBrowser:
    """A ChatGPT-shaped client with a runtime profile and a source account."""

    start_error: str | None = None

    def __init__(self, account: Account, runtime_root: Path) -> None:
        # Read-only on purpose: Gemini's client exposes `account` as a
        # property over its session, and a roster that assigned a learned
        # email back onto the client raised on every read (found on nova,
        # 2026-09-19). Nothing may write to it.
        self._account = account
        self.id = account.id
        self.profile_dir = runtime_root / account.id
        self.closed = 0
        self.started = 0
        self.source_changes = 0

    @property
    def account(self) -> Account:
        return self._account

    async def start(self) -> None:
        self.started += 1

    async def close(self) -> None:
        self.closed += 1

    def note_source_changed(self) -> None:
        self.source_changes += 1

    def state(self) -> dict[str, Any]:
        return {"account": self.id, "email": self.account.email, "ready": True, "started": False, "detail": None}


def account(source_dir: Path, runtime_root: Path) -> Account:
    return Account(
        id=bundle.account_id_for(source_dir),
        label=source_dir.name,
        cookie_file=source_dir / "cookies.sqlite",
        profile_dir=runtime_root / bundle.account_id_for(source_dir),
    )


@asynccontextmanager
async def gateway(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *browsers: FakeBrowser) -> AsyncIterator[httpx.AsyncClient]:
    settings = GatewaySettings(
        _env_file=None, WRAPPER_API_KEY=KEY, CHAT_DB_PATH=tmp_path / "chat.sqlite", KEEPALIVE_INTERVAL=0, KEEPALIVE_TIMEOUT=5
    )
    monkeypatch.setenv("WARM_UP_ON_STARTUP", "0")
    # The roster learns an account's address from its cookies; the lookup is
    # HTTP and nothing here may reach the network. Tests that care about the
    # address override this.
    monkeypatch.setattr(admin_accounts, "learn_identity", lambda account, **_: account)
    monkeypatch.setenv("MOZ_HEADLESS", "0")  # what a headless-minded environment leaves lying around
    app = create_app(settings)
    spawn = FakeSpawn()
    app.state.display = DisplayManager(spawn=spawn, boot_timeout=1, port_open=lambda port: True)
    # The X socket "appears" at once: tmp_path stands in for /tmp/.X11-unix/X99.
    monkeypatch.setattr(DisplayManager, "_x_socket", lambda self: tmp_path)
    async with app.router.lifespan_context(app):
        pool = AccountPool.of(list(browsers), pacing=(0, 0))
        chatgpt = ChatGptSettings(_env_file=None, OUTPUT_DIR=tmp_path, WRAPPER_API_KEY=KEY)
        app.state.services["chatgpt"] = ServiceRuntime(create_chatgpt_app(chatgpt, pool=pool))
        # The other providers are not under test: a runtime that never starts.
        for slug in ("flow", "gemini", "qwen"):
            app.state.services.pop(slug, None)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://gateway", headers=AUTH, timeout=30) as client:
            client.app = app  # type: ignore[attr-defined]
            client.spawn = spawn  # type: ignore[attr-defined]
            client.pool = pool  # type: ignore[attr-defined]
            yield client


@pytest.fixture
def firefox(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    binary = tmp_path / "firefox"
    binary.write_text("#!/bin/sh\n")
    monkeypatch.setenv("FIREFOX_BINARY", str(binary))
    # Playwright's build lives elsewhere; a runtime session must open that one.
    playwright = tmp_path / "ms-playwright" / "firefox"
    playwright.parent.mkdir()
    playwright.write_text("#!/bin/sh\n")
    monkeypatch.setenv("PLAYWRIGHT_FIREFOX_BINARY", str(playwright))
    root = tmp_path / "firefox-source"
    root.mkdir()
    monkeypatch.setenv(profiles.PROFILE_ROOTS_ENV, str(root))
    return root


async def test_routes_need_the_api_key(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path) -> None:
    async with gateway(tmp_path, monkeypatch) as client:
        assert (await client.get("/admin/sessions/accounts", headers={"Authorization": ""})).status_code == 401


async def test_roster_lists_pool_accounts_and_pending_imports(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path) -> None:
    loaded = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    source_profile(firefox, "profile-2", CHATGPT_COOKIES)  # imported after the pool was built
    browser = FakeBrowser(account(loaded, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        body = (await client.get("/admin/sessions/accounts")).json()
    chatgpt = body["providers"]["chatgpt"]
    assert chatgpt["loaded"] and [a["id"] for a in chatgpt["accounts"]] == ["profile-1"]
    assert chatgpt["accounts"][0]["source_dir"] == str(loaded)
    assert chatgpt["accounts"][0]["runtime_dir"] == str(tmp_path / "rt" / "profile-1")
    assert {(p["id"], tuple(p["pending"])) for p in body["imported"]} == {("profile-1", ()), ("profile-2", ("chatgpt",))}
    assert body["restart_required"] is True
    assert body["session"] is None


async def test_the_roster_learns_an_address_without_writing_to_the_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """An account's `email` is a lookup on its own cookies, and the answer
    reaches the roster by being returned - never by assignment onto the
    client, whose `account` is a read-only property (Gemini's is its
    session's). Assigning raised on every roster read on nova."""
    loaded = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(loaded, tmp_path / "rt"), tmp_path / "rt")
    asked: list[str] = []

    def learn(found: Account, *, provider: str = "google") -> Account:
        asked.append(provider)
        return replace(found, email="someone@example.com")

    async with gateway(tmp_path, monkeypatch, browser) as client:
        monkeypatch.setattr(admin_accounts, "learn_identity", learn)
        monkeypatch.setattr(admin_accounts, "_learned", {})
        monkeypatch.setattr(admin_accounts, "_learning", None)
        # The lookup runs behind the roster, never inside it: the address
        # arrives on the next read.
        await client.get("/admin/sessions/accounts")
        await admin_accounts._learning
        body = (await client.get("/admin/sessions/accounts")).json()

    assert asked == ["chatgpt"]
    assert body["providers"]["chatgpt"]["accounts"][0]["email"] == "someone@example.com"
    assert browser.account.email is None, "the client was not written to"


def make_bundle(tmp_path: Path, name: str, cookies: list[tuple[str, str, str]]) -> bytes:
    src = source_profile(tmp_path / "desktop", name, cookies)
    archive = tmp_path / f"{name}.tar.gz"
    bundle.write_bundle([(bundle.account_id_for(src), src)], archive)
    return archive.read_bytes()


async def test_import_of_a_known_account_is_live_and_of_a_new_one_restarts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    known = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(known, tmp_path / "rt"), tmp_path / "rt")
    restarts: list[int] = []
    monkeypatch.setattr(admin_routes, "_schedule_restart", lambda **_: restarts.append(1))
    async with gateway(tmp_path, monkeypatch, browser) as client:
        response = await client.post("/admin/sessions/import", content=make_bundle(tmp_path, "profile-1", CHATGPT_COOKIES))
        assert response.status_code == 200, response.text
        assert response.json() == {
            "profiles": [
                {"id": "profile-1", "providers": ["chatgpt"], "action": "replaced", "email": None, "same_account_as": []}
            ],
            "restart_required": False,
        }
        assert browser.source_changes == 1 and restarts == []

        response = await client.post("/admin/sessions/import", content=make_bundle(tmp_path, "profile-9", GOOGLE_COOKIES))
        assert response.json()["restart_required"] is True and restarts == [1]
        assert (firefox / "profile-9" / "cookies.sqlite").is_file()

        assert (await client.post("/admin/sessions/import", content=b"not a tarball")).status_code == 422
        assert (await client.post("/admin/sessions/import", content=b"")).status_code == 400


async def test_an_import_names_the_profile_already_holding_that_address(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """Two laptops signed into one Gmail import as two profiles. Nothing on
    the page would say they are the same account, so the import result names
    the one that was already there."""
    known = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    write_identity(known, chatgptEmail="someone@example.com")
    browser = FakeBrowser(account(known, tmp_path / "rt"), tmp_path / "rt")
    monkeypatch.setattr(admin_routes, "_schedule_restart", lambda **_: None)
    async with gateway(tmp_path, monkeypatch, browser) as client:
        archive = tmp_path / "other.tar.gz"
        other = source_profile(tmp_path / "desktop", "profile-7", CHATGPT_COOKIES)
        bundle.write_bundle(
            [("profile-7", other)], archive, identities={"profile-7": {"email": "someone@example.com"}}
        )
        body = (await client.post("/admin/sessions/import", content=archive.read_bytes())).json()

    imported = body["profiles"][0]
    assert imported["id"] == "profile-7" and imported["email"] == "someone@example.com"
    assert imported["same_account_as"] == ["profile-1"]


async def test_a_source_session_opens_the_source_profile_and_a_finish_reports_the_login(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(source, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        response = await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "profile-1"})
        assert response.status_code == 201, response.text
        session = response.json()
        assert session["target"] == "source" and session["token"]
        firefox_cmd = client.spawn.named("firefox")[0].command
        assert firefox_cmd[1:3] == ["--profile", str(source)] and firefox_cmd[-1] == "https://chatgpt.com/"
        # A sign-in opens the stock Firefox: Google refuses Playwright's build.
        assert firefox_cmd[0] == str(tmp_path / "firefox")
        # ...which is older than the build that last touched the profile, so
        # Firefox's downgrade dialog must be waved through.
        assert "--allow-downgrade" in firefox_cmd
        assert [Path(p.command[0]).name for p in client.spawn.processes] == ["Xvfb", "x11vnc", "firefox"]
        # Firefox treats MOZ_HEADLESS as a flag whatever its value: it must be
        # absent, or the display shows a black screen with no window on it.
        firefox_env = client.spawn.environments[-1]
        assert firefox_env["DISPLAY"] == client.app.state.display.display
        assert "MOZ_HEADLESS" not in firefox_env
        assert (source / "user.js").exists()
        # The account keeps serving: a source sign-in never closes the runtime browser.
        assert browser.closed == 0 and not client.pool.states["profile-1"].suspended

        second = await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "profile-1"})
        assert second.status_code == 409

        current = (await client.get("/admin/sessions/current")).json()["session"]
        assert current["id"] == session["id"]

        verdict = (await client.post(f"/admin/sessions/{session['id']}/finish")).json()
        assert verdict["finished"] and verdict["signed_in"] is True and verdict["providers"] == ["chatgpt"]
        assert verdict["restart_required"] is False
        # A second press is not an error: the session is gone, as asked.
        again = await client.post(f"/admin/sessions/{session['id']}/finish")
        assert again.status_code == 200 and again.json()["finished"] is True
        assert all(p.terminated for p in client.spawn.processes)
        # Signalled as a group, not one pid: `start_new_session=True` makes
        # each browser a group leader, and a launcher that forks rather than
        # execs left the real Firefox holding the profile lock.
        assert all(p.signals == [signal.SIGTERM] for p in client.spawn.processes)
        assert browser.source_changes == 1
        assert (await client.get("/admin/sessions/current")).json() == {"session": None}


async def test_a_runtime_session_suspends_the_account_until_finished(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(source, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        response = await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "profile-1", "target": "runtime"})
        assert response.status_code == 201, response.text
        firefox_cmd = client.spawn.named("firefox")[0].command
        assert firefox_cmd[2] == str(tmp_path / "rt" / "profile-1")
        # A challenge is cleared in the stock Firefox: Cloudflare would not let
        # a person through in Playwright's build (nova, 2026-09-29). The profile
        # was last opened by Playwright's newer build, hence the downgrade flag.
        assert firefox_cmd[0] == str(tmp_path / "firefox")
        assert "--allow-downgrade" in firefox_cmd
        assert browser.closed == 1 and client.pool.states["profile-1"].suspended
        with pytest.raises(Exception, match="open for a sign-in"):
            await client.pool.acquire("profile-1")
        # A runtime profile is Playwright's: no first-run prefs are written into it.
        assert not (tmp_path / "rt" / "profile-1" / "user.js").exists()

        # The operator signed in inside the runtime browser: its jar now holds a
        # fresh session the source does not have.
        runtime_jar = tmp_path / "rt" / "profile-1" / "cookies.sqlite"
        source_profile(tmp_path / "rt", "profile-1", [("__Secure-next-auth.session-token.0", "fresh", ".chatgpt.com")])
        assert runtime_jar.is_file()

        verdict = (await client.post(f"/admin/sessions/{response.json()['id']}/finish")).json()
        assert verdict["signed_in"] is None
        assert not client.pool.states["profile-1"].suspended
        with sqlite3.connect(source / "cookies.sqlite") as db:
            assert db.execute("SELECT value FROM moz_cookies WHERE name = '__Secure-next-auth.session-token.0'").fetchone() == ("fresh",)
        assert browser.source_changes == 1, "the pool was told the source changed, after the copy"


async def test_a_new_account_can_be_created_by_signing_in(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path) -> None:
    restarts: list[int] = []
    monkeypatch.setattr(admin_routes, "_schedule_restart", lambda **_: restarts.append(1))
    async with gateway(tmp_path, monkeypatch) as client:
        # Creating is now said outright: `display.open` mkdirs whatever it is
        # handed, so without the flag a typo or a down wrapper silently became
        # a new empty profile - and then restarted the gateway for it.
        response = await client.post(
            "/admin/sessions", json={"provider": "gemini", "account": "work", "create": True}
        )
        assert response.status_code == 201, response.text
        assert client.spawn.named("firefox")[0].command[2] == str(firefox / "work")
        verdict = (await client.post(f"/admin/sessions/{response.json()['id']}/finish")).json()
        assert verdict["signed_in"] is False  # nobody actually signed in
        assert restarts == [], "nothing to load: no restart"
        assert (await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "nope", "target": "runtime"})).status_code == 404

        # This time the person signs in: the profile now holds a login no pool
        # has loaded, and the gateway restarts itself to load it.
        response = await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "fresh", "create": True})
        source_profile(firefox, "fresh", CHATGPT_COOKIES)
        verdict = (await client.post(f"/admin/sessions/{response.json()['id']}/finish")).json()
        assert verdict["signed_in"] is True and verdict["restart_required"] is True
        assert restarts == [1]


async def test_the_session_reaper_ends_a_closed_browser(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path) -> None:
    async with gateway(tmp_path, monkeypatch) as client:
        client.app.state.display.reap_interval = 0
        await client.post("/admin/sessions", json={"provider": "gemini", "account": "work", "create": True})
        client.spawn.named("firefox")[0].exit = 0  # the user closed the window
        for _ in range(50):
            await asyncio.sleep(0)
            if client.app.state.display.current is None:
                break
        assert client.app.state.display.current is None


async def test_the_vnc_bridge_needs_the_session_token(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path) -> None:
    from starlette.testclient import TestClient
    from starlette.websockets import WebSocketDisconnect

    settings = GatewaySettings(_env_file=None, WRAPPER_API_KEY=KEY, CHAT_DB_PATH=tmp_path / "chat.sqlite", KEEPALIVE_INTERVAL=0, KEEPALIVE_TIMEOUT=5)
    monkeypatch.setenv("WARM_UP_ON_STARTUP", "0")
    # The roster learns an account's address from its cookies; the lookup is
    # HTTP and nothing here may reach the network. Tests that care about the
    # address override this.
    monkeypatch.setattr(admin_accounts, "learn_identity", lambda account, **_: account)
    app = create_app(settings)
    app.state.display = DisplayManager(spawn=FakeSpawn(), boot_timeout=1, port_open=lambda port: True)
    with TestClient(app, headers=AUTH) as client:
        with pytest.raises(WebSocketDisconnect) as refused, client.websocket_connect("/admin/sessions/nope/vnc?token=x"):
            pass
        assert refused.value.code == 4403
        with (
            pytest.raises(WebSocketDisconnect) as unkeyed,
            client.websocket_connect("/admin/sessions/nope/vnc?token=x", headers={"Authorization": ""}),
        ):
            pass
        assert unkeyed.value.code == 4403


async def test_the_vnc_bridge_pipes_bytes_both_ways(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path) -> None:
    """An echo server stands in for x11vnc: what the browser sends comes back."""
    import socketserver
    import threading

    from starlette.testclient import TestClient

    class Echo(socketserver.BaseRequestHandler):
        def handle(self) -> None:
            while data := self.request.recv(65536):
                self.request.sendall(data)

    server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Echo)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]

    settings = GatewaySettings(_env_file=None, WRAPPER_API_KEY=KEY, CHAT_DB_PATH=tmp_path / "chat.sqlite", KEEPALIVE_INTERVAL=0, KEEPALIVE_TIMEOUT=5)
    monkeypatch.setenv("WARM_UP_ON_STARTUP", "0")
    # The roster learns an account's address from its cookies; the lookup is
    # HTTP and nothing here may reach the network. Tests that care about the
    # address override this.
    monkeypatch.setattr(admin_accounts, "learn_identity", lambda account, **_: account)
    app = create_app(settings)
    display = DisplayManager(spawn=FakeSpawn(), vnc_port=port, boot_timeout=1, port_open=lambda p: True)
    monkeypatch.setattr(DisplayManager, "_x_socket", lambda self: tmp_path)
    app.state.display = display
    try:
        with TestClient(app, headers=AUTH) as client:
            for slug in ("flow", "gemini", "qwen", "chatgpt"):
                app.state.services.pop(slug, None)
            opened = client.post("/admin/sessions", json={"provider": "gemini", "account": "work", "create": True}).json()
            with client.websocket_connect(f"{opened['vnc_path']}?token={opened['token']}") as ws:
                ws.send_bytes(b"RFB 003.008\n")
                assert ws.receive_bytes() == b"RFB 003.008\n"
                assert display.current.viewers == 1
            client.post(f"/admin/sessions/{opened['id']}/finish")
    finally:
        server.shutdown()


async def test_an_oauth_session_opens_the_stock_firefox_and_catches_the_redirect(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """The deployed lab's only way to sign an OAuth account in.

    Google's Antigravity client fixes its redirect at localhost:51121, so it
    can be caught on no machine but the one running the browser — and that
    browser has to be the stock Firefox, because Google answers Playwright's
    build with "this browser or app may not be secure" every time.
    """
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(source, tmp_path / "rt"), tmp_path / "rt")
    consent = "https://accounts.google.com/o/oauth2/auth?client_id=x&state=abc"
    async with gateway(tmp_path, monkeypatch, browser) as client:
        response = await client.post(
            "/admin/sessions/oauth", json={"url": consent, "account": "profile-1"}
        )
        assert response.status_code == 201, response.text
        session = response.json()
        assert session["provider"] == "oauth" and session["token"]
        # Nothing captured yet, and the page is the consent page.
        assert session["captured_callback"] is None

        firefox_cmd = client.spawn.named("firefox")[0].command
        assert firefox_cmd[-1] == consent
        assert firefox_cmd[0] == str(tmp_path / "firefox")  # stock, not Playwright's
        assert firefox_cmd[1:3] == ["--profile", str(source)]

        # Google redirects to the listener beside the browser.
        capture = client.app.state.display.current.capture
        assert capture is not None
        capture.captured = "http://localhost:51121/oauth-callback?code=c0de&state=abc"

        current = (await client.get("/admin/sessions/current")).json()["session"]
        assert current["captured_callback"] == "http://localhost:51121/oauth-callback?code=c0de&state=abc"

        # Finishing reports no provider sign-in: the consent was the result.
        verdict = (await client.post(f"/admin/sessions/{session['id']}/finish")).json()
        assert verdict["finished"] and verdict["signed_in"] is None
        assert verdict["providers"] == [] and verdict["restart_required"] is False


async def test_an_oauth_session_refuses_a_profile_that_does_not_exist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(source, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        response = await client.post(
            "/admin/sessions/oauth", json={"url": "https://accounts.google.com/", "account": "no-such"}
        )
        # Naming a profile that is not there is a mistake, not a licence to
        # invent an empty one and sign a different account into it.
        assert response.status_code == 404
        assert not client.spawn.processes


async def test_finish_closes_the_session_that_is_open_when_the_id_is_stale(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """Reporting success while a browser kept running is what made "Finish
    does not close it" true — and then every later open a 409, with the right
    id already discarded by the page."""
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(source, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        opened = (await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "profile-1"})).json()

        verdict = (await client.post("/admin/sessions/a-stale-id/finish")).json()
        assert verdict["finished"] is True
        # The live one is what closed, and it says so.
        assert verdict["id"] == opened["id"]
        assert (await client.get("/admin/sessions/current")).json() == {"session": None}
        assert all(p.terminated for p in client.spawn.processes)

        # And the display is free again, which is the point.
        again = await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "profile-1"})
        assert again.status_code == 201


async def test_signing_into_a_profile_that_is_not_there_creates_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """"Sign in" and "make a new profile" used to be the same request.

    `display.open` mkdirs whatever it is handed, so a typo, a wrapper that
    failed to start, or an id whose real directory lives under another root
    quietly became a new empty profile — which then looks signed out, and
    restarts the gateway to load it.
    """
    source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    async with gateway(tmp_path, monkeypatch) as client:
        response = await client.post("/admin/sessions", json={"provider": "gemini", "account": "typo"})
        assert response.status_code == 404
        assert "Add account" in response.json()["detail"]
        assert not (firefox / "typo").exists(), "a mistyped id must not leave a profile behind"
        assert not client.spawn.processes

        # And the other way: Add account on a name that is taken is refused
        # rather than opening someone else's jar.
        taken = await client.post(
            "/admin/sessions", json={"provider": "gemini", "account": "profile-1", "create": True}
        )
        assert taken.status_code == 409


async def test_a_finished_sign_in_reports_every_google_account_in_the_jar(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """One Firefox profile keeps one cookie jar, and Google's multi-login puts
    several accounts in it — which is what "I signed one in and it changed the
    others" is. The verdict names them so it stops being invisible."""
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    monkeypatch.setattr(
        admin_routes,
        "google_accounts_from_cookies",
        lambda *_args, **_kwargs: ["first@example.com", "second@example.com"],
    )
    monkeypatch.setattr(admin_routes, "cookies_for", lambda *_args, **_kwargs: [{"name": "SAPISID", "value": "x"}])
    async with gateway(tmp_path, monkeypatch) as client:
        opened = (await client.post("/admin/sessions", json={"provider": "gemini", "account": "profile-1"})).json()
        verdict = (await client.post(f"/admin/sessions/{opened['id']}/finish")).json()
        assert verdict["google_accounts"] == ["first@example.com", "second@example.com"]
        # The cache is rewritten from what the jar really holds, so a profile
        # that changed hands stops advertising the address it was imported with.
        assert read_identity(source)["googleEmail"] == "first@example.com"


async def test_a_google_sign_in_google_still_calls_signed_out_is_not_reported_saved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """A signed-out profile keeps every cookie, so the jar said "saved" of
    logins Google had ended (nova, 2026-10-18). Finish asks Google."""
    source_profile(firefox, "profile-1", GOOGLE_COOKIES)
    monkeypatch.setattr(admin_routes, "login_state", await _google_says("signed_out"))
    async with gateway(tmp_path, monkeypatch) as client:
        opened = (await client.post("/admin/sessions", json={"provider": "gemini", "account": "profile-1"})).json()
        verdict = (await client.post(f"/admin/sessions/{opened['id']}/finish")).json()
    assert verdict["signed_in"] is False
    assert not {"flow", "gemini", "youtube"} & set(verdict["providers"])


async def test_an_account_can_be_named_and_the_name_unset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """The id is the profile directory and can never change — renaming it
    would break every pool state and the import's `same_account_as` — so the
    operator's own name lives beside the detected address."""
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    async with gateway(tmp_path, monkeypatch) as client:
        named = await client.patch("/admin/sessions/accounts/profile-1", json={"label": "  Work Google  "})
        assert named.status_code == 200 and named.json()["label"] == "Work Google"
        assert read_identity(source)["label"] == "Work Google"

        roster = (await client.get("/admin/sessions/accounts")).json()
        assert next(p for p in roster["imported"] if p["id"] == "profile-1")["label"] == "Work Google"

        # Empty puts it back to whatever was detected.
        cleared = await client.patch("/admin/sessions/accounts/profile-1", json={"label": ""})
        assert cleared.json()["label"] is None
        assert "label" not in read_identity(source)

        assert (await client.patch("/admin/sessions/accounts/nope", json={"label": "x"})).status_code == 404


async def test_a_display_left_by_a_previous_gateway_is_adopted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """The gateway restarts itself after a new account is signed in, and the
    Xvfb it started outlives it. Raising "Xvfb exited at once" for that made
    every open after such a restart a 503, with nothing to fix but a shell."""
    source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    async with gateway(tmp_path, monkeypatch) as client:
        # Xvfb exits immediately — the number is taken — but the socket is there.
        original = client.spawn.__call__

        def spawn(command: list[str], **kwargs: Any) -> Any:
            process = original(command, **kwargs)
            if Path(command[0]).name == "Xvfb":
                process.exit = 1
            return process

        monkeypatch.setattr(client.app.state.display, "spawn", spawn)
        opened = await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "profile-1"})
        assert opened.status_code == 201, opened.text
        assert [Path(p.command[0]).name for p in client.spawn.processes] == ["Xvfb", "x11vnc", "firefox"]


async def test_deleting_a_profile_removes_the_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """A profile is a live Google session, so leaving an unwanted one on disk
    leaves an account signed in on this server — and until this route existed
    there was no way to remove one. `oauth-signin`, the scratch profile the
    Antigravity consent flow leaves behind, was the first to need it."""
    keep = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    scratch = source_profile(firefox, "oauth-signin", CHATGPT_COOKIES)
    browser = FakeBrowser(account(keep, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        answer = await client.delete("/admin/sessions/accounts/oauth-signin")

    assert answer.status_code == 200, answer.text
    assert answer.json() == {"id": "oauth-signin", "deleted": True, "restart_required": False}
    # The bytes, not just the row: that is the whole point.
    assert not scratch.exists()
    assert keep.exists()


async def test_deleting_refuses_an_id_that_is_not_a_profile_in_the_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """The id becomes a filesystem path and this route deletes recursively, so
    anything that is not a plain directory name inside the import root is a
    404 before any path is built."""
    keep = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    outside = keep.parent.parent / "not-a-profile"
    outside.mkdir(parents=True, exist_ok=True)
    browser = FakeBrowser(account(keep, tmp_path / "rt"), tmp_path / "rt")

    async with gateway(tmp_path, monkeypatch, browser) as client:
        for bad in ("Not-Lower", "-leading", "nope", "..%2fnot-a-profile"):
            answer = await client.delete(f"/admin/sessions/accounts/{bad}")
            assert answer.status_code == 404, f"{bad} → {answer.status_code} {answer.text}"

    assert outside.exists()
    assert keep.exists()


async def test_deleting_refuses_a_profile_with_a_browser_open_on_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """Deleting the directory a live session is using is the browser deleting
    the ground under itself."""
    profile = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(profile, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        opened = await client.post(
            "/admin/sessions",
            json={"provider": "chatgpt", "account": "profile-1", "target": "source"},
        )
        assert opened.status_code == 201, opened.text
        answer = await client.delete("/admin/sessions/accounts/profile-1")

    assert answer.status_code == 409
    assert "Finish that session first" in answer.text
    assert profile.exists()


async def test_a_scheduled_restart_arms_an_exit_backstop(monkeypatch: pytest.MonkeyPatch) -> None:
    """A shutdown stuck joining worker threads must still end the process."""
    events: list[str] = []
    monkeypatch.setattr(admin_routes, "RESTART_DELAY", 0)
    monkeypatch.setattr(admin_routes, "RESTART_QUIET", 0)
    monkeypatch.setattr(admin_routes, "_exit_backstop", lambda: events.append("backstop"))
    monkeypatch.setattr(admin_routes.os, "kill", lambda pid, sig: events.append(f"kill {sig == signal.SIGINT}"))
    admin_routes._schedule_restart()
    await asyncio.sleep(0.05)
    assert events == ["backstop", "kill True"]


def test_the_exit_backstop_is_a_daemon_timer(monkeypatch: pytest.MonkeyPatch) -> None:
    exits: list[int] = []
    monkeypatch.setattr(admin_routes, "EXIT_BACKSTOP_SECONDS", 0.01)
    monkeypatch.setattr(admin_routes.os, "_exit", exits.append)
    timer = admin_routes._exit_backstop()
    timer.join(1)
    assert timer.daemon and exits == [0]


class _Probed:
    """A pool state whose client's probe answers, or hangs."""

    def __init__(self, answer: dict[str, Any] | None) -> None:
        self.answer = answer
        self.suspended = self.busy = self.signed_out = False
        self.verdict: str | None = None
        self.verdict_at = 0.0
        self.last_error: str | None = None
        self.launched = False
        parent = self

        class Client:
            async def probe(self) -> dict[str, Any]:
                parent.launched = True
                if parent.answer is None:
                    await asyncio.sleep(3600)
                return dict(parent.answer or {})

        self.client = Client()


async def test_check_reads_a_browser_providers_jar_before_opening_anything(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(admin_routes, "detect_providers", lambda _: ("flow", "gemini"))
    state = _Probed({"verdict": "ok"})
    answer = await admin_routes.check_account("chatgpt", "p15", state, tmp_path)
    assert answer["verdict"] == "signed_out" and not state.launched and state.signed_out


async def test_a_check_whose_page_hangs_answers_signed_in_in_time(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(admin_routes, "detect_providers", lambda _: ("chatgpt",))
    monkeypatch.setattr(admin_routes, "PROBE_SECONDS", 0.05)
    state = _Probed(None)
    answer = await admin_routes.check_account("chatgpt", "p15", state, tmp_path)
    assert answer["verdict"] == "signed_in" and state.verdict == "signed_in" and not state.signed_out


async def test_a_check_that_finishes_keeps_the_probes_verdict(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(admin_routes, "detect_providers", lambda _: ("chatgpt",))
    answer = await admin_routes.check_account("chatgpt", "p15", _Probed({"verdict": "ok", "detail": None}), tmp_path)
    assert answer["verdict"] == "ok"


async def test_a_hanging_google_probe_is_an_error_not_a_hang(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(admin_routes, "PROBE_SECONDS", 0.05)
    monkeypatch.setattr(admin_routes, "login_state", await _google_says(None))
    answer = await admin_routes.check_account("gemini", "p15", _Probed(None), tmp_path)
    assert answer["verdict"] == "error"


async def _google_says(answer: str | None):
    async def login_state(_cookie_file: Path) -> str | None:
        return answer

    return login_state


async def test_a_slow_flow_start_google_vouches_for_is_signed_in_not_a_strike(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # nova, 2026-10-17: a cold Flow browser outlasted the 75 s probe and five
    # accounts reached "needs a person" on three such timeouts.
    monkeypatch.setattr(admin_routes, "PROBE_SECONDS", 0.05)
    monkeypatch.setattr(admin_routes, "login_state", await _google_says("signed_in"))
    answer = await admin_routes.check_account("flow", "p15", _Probed(None), tmp_path)
    assert answer["verdict"] == "signed_in"


async def test_a_slow_flow_start_google_could_not_vouch_for_is_an_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(admin_routes, "PROBE_SECONDS", 0.05)
    monkeypatch.setattr(admin_routes, "login_state", await _google_says(None))
    answer = await admin_routes.check_account("flow", "p15", _Probed(None), tmp_path)
    assert answer["verdict"] == "error"


async def test_a_login_google_lists_as_signed_out_is_signed_out_without_a_browser(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # nova, 2026-10-18: sixteen full jars Google listed as signed out (state 0).
    monkeypatch.setattr(admin_routes, "login_state", await _google_says("signed_out"))
    probed = _Probed({"verdict": "ok"})
    answer = await admin_routes.check_account("gemini", "p15", probed, tmp_path)
    assert answer["verdict"] == "signed_out" and not probed.launched


async def test_a_second_check_waits_its_turn_and_answers_busy_rather_than_open_a_second_browser(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Check now on two accounts at once: one Firefox, never two in the 4 GiB container."""
    monkeypatch.setattr(admin_routes, "detect_providers", lambda _: ("chatgpt",))
    monkeypatch.setattr(admin_routes, "PROBE_WAIT_SECONDS", 0.05)
    monkeypatch.setattr(admin_routes, "PROBE_SECONDS", 0.3)
    first, second = _Probed(None), _Probed({"verdict": "ok"})
    slow = asyncio.create_task(admin_routes.check_account("chatgpt", "p1", first, tmp_path))
    await asyncio.sleep(0.01)
    answer = await admin_routes.check_account("chatgpt", "p2", second, tmp_path)
    assert answer["verdict"] == "busy" and not second.launched
    await slow
    # The gate is free again once the first has answered.
    assert (await admin_routes.check_account("chatgpt", "p2", second, tmp_path))["verdict"] == "ok"


async def test_a_check_under_memory_pressure_answers_busy_without_launching(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(admin_routes, "detect_providers", lambda _: ("chatgpt",))
    monkeypatch.setattr(admin_routes, "memory_ratio", lambda: 0.97)

    async def reaped(**_: Any) -> list[str]:
        return []

    monkeypatch.setattr(admin_routes, "reap", reaped)
    state = _Probed({"verdict": "ok"})
    answer = await admin_routes.check_account("chatgpt", "p1", state, tmp_path)
    assert answer["verdict"] == "busy" and "memory" in answer["detail"] and not state.launched


async def test_a_restart_for_a_deleted_account_waits_for_renders_to_finish(monkeypatch: pytest.MonkeyPatch) -> None:
    events: list[str] = []
    busy = ["Flow (p1)"]
    monkeypatch.setattr(admin_routes, "RESTART_DELAY", 0)
    monkeypatch.setattr(admin_routes, "RESTART_QUIET", 0)
    monkeypatch.setattr(admin_routes, "busy_browsers", lambda: list(busy))
    monkeypatch.setattr(admin_routes, "_exit_backstop", lambda: events.append("backstop"))
    monkeypatch.setattr(admin_routes.os, "kill", lambda pid, sig: events.append("kill"))
    real_sleep = asyncio.sleep

    async def quick(seconds: float) -> None:
        await real_sleep(0.01 if seconds else 0)

    monkeypatch.setattr(admin_routes.asyncio, "sleep", quick)
    admin_routes._schedule_restart(wait_for_idle=True)
    await real_sleep(0.05)
    assert events == []  # still rendering
    busy.clear()
    await real_sleep(0.05)
    assert events == ["backstop", "kill"]


def test_a_sign_in_clears_the_verdict_it_replaces() -> None:
    pool = AccountPool.__new__(AccountPool)
    state = _Probed({"verdict": "ok"})
    state.verdict, state.verdict_at, state.signed_out = "signed_out", 123.0, True
    state.cooldown_until = state.demoted_until = 0.0
    pool.states = {"p1": state}
    pool.note_source_changed("p1")
    assert state.verdict is None and state.verdict_at == 0.0 and not state.signed_out


class OwnProfileBrowser(FakeBrowser):
    """Qwen's shape: one `default` session in the provider's own profile, no import."""

    def __init__(self, profile_dir: Path) -> None:
        self._account = None  # type: ignore[assignment]
        self.id = "default"
        self.profile_dir = profile_dir
        self.closed = 0
        self.started = 0
        self.source_changes = 0

    def state(self) -> dict[str, Any]:
        return {"account": self.id, "email": None, "ready": False, "started": False, "detail": "signed out"}


async def test_signing_in_an_account_with_only_its_own_profile_opens_that_profile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """nova, 2026-09-29: Qwen's `default` has no imported profile, and Sign in
    answered "No profile 'default' to sign into" - it could never be signed in."""
    own = tmp_path / "profiles" / "qwen"
    own.mkdir(parents=True)
    browser = OwnProfileBrowser(own)
    async with gateway(tmp_path, monkeypatch, browser) as client:
        response = await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "default", "target": "source"})
        assert response.status_code == 201, response.text
        assert response.json()["target"] == "runtime"
        assert client.spawn.named("firefox")[0].command[2] == str(own)


async def test_removing_an_account_with_only_its_own_profile_signs_it_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """The wrapper always has that one account, so Remove clears its profile
    (a sign-out) and restarts, instead of a 404 for a profile never imported."""
    own = tmp_path / "profiles" / "qwen"
    (own / "storage").mkdir(parents=True)
    (own / "cookies.sqlite").write_text("session")
    restarts: list[bool] = []
    monkeypatch.setattr(admin_routes, "_schedule_restart", lambda **kw: restarts.append(kw.get("wait_for_idle", False)))
    browser = OwnProfileBrowser(own)
    async with gateway(tmp_path, monkeypatch, browser) as client:
        answer = await client.delete("/admin/sessions/accounts/default")

    assert answer.status_code == 200, answer.text
    assert answer.json()["signed_out"] is True
    assert own.is_dir() and list(own.iterdir()) == []
    assert browser.closed >= 1  # its browser let go before the files went
    assert restarts == [True]


async def test_no_display_session_ever_opens_playwrights_firefox(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """Sign in, Fix challenge, an own-profile account: every session a person
    sees is the stock Firefox. A ChatGPT challenge opened in Playwright's build
    could never be cleared (nova, 2026-09-29)."""
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(source, tmp_path / "rt"), tmp_path / "rt")
    playwright = str(tmp_path / "ms-playwright" / "firefox")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        for target in ("source", "runtime"):
            opened = await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "profile-1", "target": target})
            assert opened.status_code == 201, opened.text
            await client.post(f"/admin/sessions/{opened.json()['id']}/finish")
        commands = [spawned.command for spawned in client.spawn.named("firefox")]
    assert len(commands) == 2
    assert all(command[0] != playwright for command in commands)
    assert all(command[0] == str(tmp_path / "firefox") for command in commands)


async def test_signing_out_of_chatgpt_keeps_the_profiles_google_login(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    """Remove took the whole profile; signing out of one provider takes only
    its cookies and its own browser copy, and the account is held until the
    restart drops it."""
    source = source_profile(firefox, "profile-1", [*CHATGPT_COOKIES, ("oai-did", "d", ".openai.com"), *GOOGLE_COOKIES])
    browser = FakeBrowser(account(source, tmp_path / "rt"), tmp_path / "rt")
    (tmp_path / "rt" / "profile-1").mkdir(parents=True)
    (tmp_path / "rt" / "profile-1" / "cookies.sqlite").write_text("runtime copy")
    restarts: list[bool] = []
    monkeypatch.setattr(admin_routes, "_schedule_restart", lambda **kw: restarts.append(kw.get("wait_for_idle", False)))
    async with gateway(tmp_path, monkeypatch, browser) as client:
        answer = await client.post("/admin/sessions/accounts/profile-1/sign-out", json={"provider": "chatgpt"})
        assert answer.status_code == 200, answer.text
        assert client.pool.states["profile-1"].suspended, "held, so nothing writes the login back before the restart"

    assert answer.json() == {"id": "profile-1", "signed_out": ["chatgpt"], "cookies_removed": 2, "restart_required": True}
    with sqlite3.connect(source / "cookies.sqlite") as db:
        hosts = {row[0] for row in db.execute("SELECT host FROM moz_cookies")}
    assert hosts == {".google.com"}
    assert not (tmp_path / "rt" / "profile-1").exists()
    assert source.exists()
    assert restarts == [True]


async def test_signing_out_refuses_an_unknown_profile_and_an_open_browser(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(source, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        missing = await client.post("/admin/sessions/accounts/nope/sign-out", json={"provider": "chatgpt"})
        assert missing.status_code == 404
        opened = await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "profile-1", "target": "source"})
        assert opened.status_code == 201, opened.text
        busy = await client.post("/admin/sessions/accounts/profile-1/sign-out", json={"provider": "chatgpt"})
    assert busy.status_code == 409
    with sqlite3.connect(source / "cookies.sqlite") as db:
        assert db.execute("SELECT count(*) FROM moz_cookies").fetchone() == (1,)


async def test_idle_says_why_not(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path) -> None:
    source = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(source, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        monkeypatch.setattr(admin_routes, "memory_ratio", lambda: 0.1)
        body = (await client.get("/admin/idle")).json()
        assert body["idle"] is True and body["reasons"] == []

        await client.post("/admin/sessions", json={"provider": "chatgpt", "account": "profile-1", "target": "runtime"})
        body = (await client.get("/admin/idle")).json()
        assert body["idle"] is False
        assert body["display_open"] is True
        assert any("display" in reason for reason in body["reasons"])


async def test_the_roster_marks_what_an_account_cannot_make_until_the_operator_clears_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, firefox: Path
) -> None:
    loaded = source_profile(firefox, "profile-1", CHATGPT_COOKIES)
    browser = FakeBrowser(account(loaded, tmp_path / "rt"), tmp_path / "rt")
    async with gateway(tmp_path, monkeypatch, browser) as client:
        client.pool.mark_missing("profile-1", "image", "did not invoke its image generation tool")
        row = (await client.get("/admin/sessions/accounts")).json()["providers"]["chatgpt"]["accounts"][0]
        assert [entry["kind"] for entry in row["missing"]] == ["image"]
        assert row["missing"][0]["since"].endswith("+00:00")

        cleared = await client.post("/admin/sessions/accounts/profile-1/capable", params={"provider": "chatgpt", "kind": "image"})
        assert cleared.json()["cleared"] is True
        row = (await client.get("/admin/sessions/accounts")).json()["providers"]["chatgpt"]["accounts"][0]
        assert row["missing"] == []
        missing = await client.post("/admin/sessions/accounts/nobody/capable", params={"provider": "chatgpt", "kind": "image"})
        assert missing.status_code == 404


async def test_a_restart_waits_until_nobody_is_signing_accounts_in(monkeypatch: pytest.MonkeyPatch) -> None:
    """Next in Settings → Gateway closes one sign-in browser and opens the
    next a few seconds later; a restart in that gap cut the queue off."""
    events: list[str] = []
    signing = [True]
    monkeypatch.setattr(admin_routes, "RESTART_DELAY", 0)
    monkeypatch.setattr(admin_routes, "RESTART_QUIET", 0.05)
    monkeypatch.setattr(admin_routes, "_signing_in", lambda: signing[0])
    monkeypatch.setattr(admin_routes, "_exit_backstop", lambda: events.append("backstop"))
    monkeypatch.setattr(admin_routes.os, "kill", lambda pid, sig: events.append("kill"))
    admin_routes._schedule_restart()
    await asyncio.sleep(0.2)
    assert events == []
    signing[0] = False
    for _ in range(50):
        await asyncio.sleep(0.02)
        if events:
            break
    assert events == ["backstop", "kill"]
