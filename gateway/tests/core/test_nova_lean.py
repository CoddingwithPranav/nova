"""Nova Browser's lean start: process count, the profile template, staying warm."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from core.nova_browser import browser


def test_processes_follow_the_cores(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(browser.PROCESSES_ENV, raising=False)
    monkeypatch.setattr(browser.os, "sched_getaffinity", lambda _: {0})
    assert browser.processes_per_browser() == 2  # one core: one spare, never six
    monkeypatch.setattr(browser.os, "sched_getaffinity", lambda _: set(range(16)))
    assert browser.processes_per_browser() == browser.PROCESSES_PER_BROWSER
    monkeypatch.setenv(browser.PROCESSES_ENV, "1")
    assert browser.processes_per_browser() == 1


def test_warm_seconds(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(browser.WARM_ENV, raising=False)
    assert browser.warm_seconds() == browser.DEFAULT_WARM_SECONDS
    monkeypatch.setenv(browser.WARM_ENV, "0")
    assert browser.warm_seconds() == 0
    monkeypatch.setenv(browser.WARM_ENV, "soon")
    assert browser.warm_seconds() == browser.DEFAULT_WARM_SECONDS


def test_the_template_keeps_caches_and_never_an_accounts_data(tmp_path: Path) -> None:
    source = tmp_path / "profile"
    for rel in ("startupCache/startupCache.8.little", "places.sqlite", "prefs.js", "storage/permanent/chrome/x",
                "cookies.sqlite", "cookies.sqlite-wal", "sessionstore.jsonlz4", "sessionstore-backups/recovery.jsonlz4",
                "storage/default/https+++flow.google.com/ls/data.sqlite", "webappsstore.sqlite", "cache2/entries/a",
                "nova-session.json", "lock", "user.js"):
        (source / rel).parent.mkdir(parents=True, exist_ok=True)
        (source / rel).write_text("x")
    copy = tmp_path / "copy"
    shutil.copytree(source, copy, ignore=browser.TEMPLATE_SKIP)
    kept = {str(p.relative_to(copy)) for p in copy.rglob("*") if p.is_file()}

    assert kept == {"startupCache/startupCache.8.little", "places.sqlite", "prefs.js", "storage/permanent/chrome/x"}


async def test_templates_can_be_switched_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(browser.TEMPLATE_ENV, "off")
    assert await browser.profile_template("/bin/true") is None


async def test_the_last_account_leaving_keeps_the_browser_warm(monkeypatch: pytest.MonkeyPatch) -> None:
    b = browser.NovaBrowser("k", "/bin/true", headless=True, block_media=True, extra_prefs=None, env=None)
    closed: list[bool] = []

    async def close() -> None:
        closed.append(True)

    b.close = close  # type: ignore[method-assign]
    account = type("Ctx", (), {"user_context": "u1"})()
    b.contexts["u1"] = account  # type: ignore[assignment]

    monkeypatch.delenv(browser.WARM_ENV, raising=False)
    await b.release(account)  # type: ignore[arg-type]
    assert not closed and b.emptied_at is not None

    b.contexts["u1"] = account  # type: ignore[assignment]
    monkeypatch.setenv(browser.WARM_ENV, "0")
    await b.release(account)  # type: ignore[arg-type]
    assert closed == [True]


async def test_open_context_holds_the_launch_gate_for_the_open_alone(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import contextlib

    from core.nova_browser import context as nova_context
    from core.nova_browser import launcher

    events: list[str] = []

    @contextlib.asynccontextmanager
    async def slot(_client):
        events.append("gate")
        yield
        events.append("ungate")

    async def opened(*_a, **_k):
        events.append("open")
        return type("Ctx", (), {"route": None})()

    monkeypatch.setattr("core.idle.browser_slot", slot)
    monkeypatch.setattr(nova_context, "launch_persistent_context", opened)
    client = type("C", (), {})()

    await launcher.open_context(client, "chatgpt", tmp_path)
    assert events == ["gate", "open", "ungate"]  # the probe that follows runs ungated

    events.clear()
    await launcher.open_context(client, "flow", tmp_path, gated=False)
    assert events == ["open"]  # Flow holds the gate itself around its lease


async def test_a_flow_first_start_uses_the_saved_session_without_firefox(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from core.accounts import Account
    from wrappers.flow import client as flow_client
    from wrappers.flow.session import FlowSession

    session = FlowSession(cookies=[{"name": "SID", "value": "x", "domain": ".google.com"}], profile_path=tmp_path)
    monkeypatch.setattr(flow_client, "session_for", lambda _f: session)

    async def no_firefox(*_a, **_k):
        raise AssertionError("a first start with a readable session must not open Firefox")

    monkeypatch.setattr(flow_client, "warm_up", no_firefox)
    account = Account(id="p", label="p", cookie_file=tmp_path / "cookies.sqlite", profile_dir=tmp_path / "nova")
    client = flow_client.FlowClient(account=account, output_dir=tmp_path / "out")

    assert await client._load_session() is session


def test_a_slow_answer_is_both_a_nova_error_and_a_timeout() -> None:
    from core.nova_browser.errors import (
        CommandTimeoutError,
        NovaError,
        NovaTimeoutError,
    )

    exc = CommandTimeoutError("Firefox did not answer script.callFunction within 9s")
    assert isinstance(exc, NovaError) and isinstance(exc, NovaTimeoutError) and isinstance(exc, TimeoutError)
    assert str(exc) == "Firefox did not answer script.callFunction within 9s"


async def test_a_silent_firefox_raises_a_named_timeout() -> None:
    import asyncio

    from core.nova_browser.bidi import Connection
    from core.nova_browser.errors import CommandTimeoutError

    class SilentSocket:
        async def send(self, _text: str) -> None:
            return None

        def __aiter__(self):
            return self

        async def __anext__(self):
            await asyncio.Event().wait()  # never a reply

    conn = Connection.__new__(Connection)
    Connection.__init__(conn, SilentSocket())
    with pytest.raises(CommandTimeoutError, match="script.callFunction within 0.05s"):
        await conn.send("script.callFunction", {}, timeout=0.05)
    conn._reader.cancel()
