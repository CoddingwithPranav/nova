"""Nova Browser against a real headless Firefox and a local page.

Every Playwright method the wrappers call is exercised here, on a page built to
trip the usual traps: a shadow root, a hidden twin of a visible button, a
React-style controlled input, a hidden file input behind a button, a JSON
fetch whose body is read back, and a request a route must refuse.
"""

from __future__ import annotations

import asyncio
import http.server
import json
import re
import shutil
import threading
import time
from collections.abc import AsyncIterator, Iterator
from pathlib import Path

import pytest

from core.nova_browser import NovaTimeoutError, launch_persistent_context, session_store
from core.nova_browser.page import parse_selector

pytestmark = [
    pytest.mark.browser,
    pytest.mark.slow,
    pytest.mark.skipif(not (shutil.which("firefox-esr") or shutil.which("firefox")), reason="no Firefox"),
]

@pytest.fixture(autouse=True)
def _close_with_the_last_account(monkeypatch: pytest.MonkeyPatch) -> None:
    """Each test gets its own browser: a warm one would carry over (warmth is tested in test_nova_lean)."""
    monkeypatch.setenv("NOVA_BROWSER_WARM_SECONDS", "0")


PAGE = """<!doctype html><html><head><title>Nova test</title></head><body>
<h1>Hello Nova</h1>
<button id="hidden-twin" style="display:none">Create</button>
<button id="create" aria-label="Create project">Create</button>
<div role="button" id="approve">Approve <span>now</span></div>
<div role="button" id="approve-ask">Approve, do not ask</div>
<label for="name">Your name</label><input id="name" placeholder="Type a name">
<div id="echo"></div>
<div id="clicks">0</div>
<input type="file" id="file" style="display:none">
<button id="pick" onclick="document.getElementById('file').click()">Upload</button>
<div id="files"></div>
<div id="host"></div>
<div id="late"></div>
<script>
  let n = 0;
  document.getElementById('create').addEventListener('click', () => { document.getElementById('clicks').textContent = ++n; });
  // A controlled input: the value only sticks through an input event.
  const name = document.getElementById('name');
  name.addEventListener('input', () => { document.getElementById('echo').textContent = 'hi ' + name.value; });
  document.getElementById('file').addEventListener('change', (e) => {
    document.getElementById('files').textContent = [...e.target.files].map((f) => f.name).join(',');
  });
  const root = document.getElementById('host').attachShadow({mode: 'open'});
  root.innerHTML = '<button id="deep">Deep button</button>';
  setTimeout(() => { document.getElementById('late').innerHTML = '<span class="late">Arrived</span>'; }, 400);
  window.pageSecret = 42;
  fetch('/api/data').then((r) => r.json()).then((d) => { document.title = 'loaded ' + d.items.length; });
  fetch('/blocked/thing').catch(() => { document.body.dataset.blocked = 'yes'; });
</script></body></html>"""


class _Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args: object) -> None:
        pass

    def do_GET(self) -> None:  # noqa: N802
        if self.path.startswith("/api/data"):
            body, kind = json.dumps({"items": [{"id": 1, "name": "a"}], "next": None}).encode(), "application/json"
        elif self.path.startswith("/blocked"):
            body, kind = b"should never arrive", "text/plain"
        elif self.path.startswith("/cookie"):
            self.send_response(200)
            self.send_header("Set-Cookie", "sess=abc123; Path=/")  # a session cookie: no expiry
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(b"ok")
            return
        elif self.path.startswith("/track.mp3"):
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Disposition", 'attachment; filename="track.mp3"')
            self.send_header("Content-Length", "11")
            self.end_headers()
            self.wfile.write(b"ID3fakeaudio"[:11])
            return
        elif self.path.startswith("/echo-cookie"):
            body, kind = (self.headers.get("Cookie") or "").encode(), "text/plain"
        else:
            body, kind = PAGE.encode(), "text/html"
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@pytest.fixture(scope="module")
def server() -> Iterator[str]:
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}"
    httpd.shutdown()


@pytest.fixture
async def context(tmp_path: Path) -> AsyncIterator[object]:
    ctx = await launch_persistent_context(tmp_path / "profile", headless=True, viewport={"width": 1280, "height": 800})
    ctx.set_default_timeout(10_000)
    try:
        yield ctx
    finally:
        await ctx.close()


def test_selector_parsing() -> None:
    assert parse_selector("xpath=//div") == [{"kind": "xpath", "value": "//div"}]
    assert parse_selector('text="Exact"') == [{"kind": "text", "value": "Exact", "exact": True}]
    assert parse_selector('button:has-text("Go")') == [{"kind": "css", "value": 'button:has-text("Go")'}]


async def test_page_basics(context, server: str) -> None:
    page = context.pages[0]
    started = time.monotonic()
    await page.goto(server + "/", wait_until="domcontentloaded")
    assert page.url.startswith(server)
    assert await page.evaluate("() => window.pageSecret") == 42
    assert await page.evaluate("document.querySelector('h1').textContent") == "Hello Nova"
    assert await page.evaluate("(x) => x * 2", 21) == 42
    # A person's browser: not webdriver, and the getter looks native.
    assert await page.evaluate("() => navigator.webdriver") is False
    assert await page.evaluate("() => 'webdriver' in navigator") is True
    getter = await page.evaluate("() => String(Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver').get)")
    assert "[native code]" in getter
    await page.wait_for_function("() => document.title.startsWith('loaded')")
    assert await page.title() == "loaded 1"
    assert "Hello Nova" in await page.content()
    assert (time.monotonic() - started) < 10


async def test_locators_and_actions(context, server: str) -> None:
    page = context.pages[0]
    await page.goto(server + "/")
    # Two "Create" buttons, one hidden: role lookup ignores the hidden one.
    assert await page.get_by_role("button", name="Create project").count() == 1
    assert await page.locator("button:has-text('Create')").count() == 2
    assert await page.locator("button:has-text('Create'):visible").count() == 1
    assert await page.locator("button").filter(visible=True).filter(has_text="Create").count() == 1
    # has / has_not, stacked as `_close_tips` writes them: a second filter adds, never replaces.
    await page.set_content(
        '<div role="dialog" id="tip"><button>Close</button></div>'
        '<div role="dialog" id="upload"><button>Close</button><button>Next</button></div>'
    )
    tips = (
        page.get_by_role("dialog")
        .filter(has=page.get_by_role("button", name="Close"))
        .filter(has_not=page.get_by_role("button", name="Next"))
    )
    assert await tips.count() == 1
    assert await tips.first.get_attribute("id") == "tip"
    assert await page.get_by_role("dialog").filter(has=page.get_by_role("button", name="Close")).filter(
        has=page.get_by_role("button", name="Next")).count() == 1
    await page.goto(server + "/")
    await page.get_by_role("button", name="Create project").click()
    await page.locator("#create").click()
    assert await page.locator("#clicks").inner_text() == "2"
    # :not(:has-text()) as the wrappers write it.
    approve = page.locator('[role="button"]:has-text("Approve"):not(:has-text("do not ask"))')
    assert await approve.count() == 1
    assert await approve.get_attribute("id") == "approve"
    assert await page.get_by_role("button", name=re.compile("^Approve now$")).count() == 1
    # Shadow DOM reaches through.
    assert await page.get_by_role("button", name="Deep button").count() == 1
    # Label, placeholder, controlled input.
    await page.get_by_label("Your name").fill("Nova")
    assert await page.locator("#echo").inner_text() == "hi Nova"
    await page.get_by_placeholder("Type a name").fill("")
    assert await page.locator("#name").input_value() == ""
    await page.locator("#name").type("ab")
    await page.keyboard.press("Backspace")
    assert await page.locator("#name").input_value() == "a"
    # Waiting for something that arrives later, and for something that never does.
    await page.locator(".late").wait_for(state="visible")
    assert await page.get_by_text("Arrived").is_visible()
    with pytest.raises(NovaTimeoutError):
        await page.locator(".never").wait_for(timeout=600)
    # nth / first / last / all
    assert await page.locator("button").nth(1).get_attribute("id") == "create"
    assert len(await page.locator("button").all()) == 4  # the hidden twin and the shadow button count
    box = await page.locator("#create").bounding_box()
    assert box and box["width"] > 0


async def test_file_chooser(context, server: str, tmp_path: Path) -> None:
    page = context.pages[0]
    await page.goto(server + "/")
    upload = tmp_path / "clip.mp4"
    upload.write_bytes(b"\x00" * 16)
    async with page.expect_file_chooser() as info:
        await page.get_by_role("button", name="Upload").click()
    chooser = await info.value
    assert chooser.is_multiple() is False  # Flow's upload asks before it sets several files
    await chooser.set_files(upload)
    await page.locator("#files").wait_for()
    assert await page.locator("#files").inner_text() == "clip.mp4"
    other = tmp_path / "b.txt"
    other.write_text("x")
    await page.locator("#file").set_input_files([other])
    assert await page.locator("#files").inner_text() == "b.txt"
    await page.evaluate("() => { document.getElementById('file').multiple = true; }")
    async with page.expect_file_chooser() as info:
        await page.get_by_role("button", name="Upload").click()
    assert (await info.value).is_multiple() is True


async def test_network_listener_route_and_request(context, server: str) -> None:
    page = context.pages[0]
    bodies: list[object] = []

    async def on_response(response) -> None:
        if "/api/data" in response.url:
            bodies.append(await response.json())

    await context.route(re.compile(r"^http://127\.0\.0\.1:\d+/blocked"), lambda route: route.abort())
    page.on("response", on_response)
    await asyncio.sleep(0.2)  # the subscription is set up in the background
    await page.goto(server + "/")
    await page.wait_for_function("() => document.body.dataset.blocked === 'yes'")
    for _ in range(50):
        if bodies:
            break
        await asyncio.sleep(0.05)
    assert bodies == [{"items": [{"id": 1, "name": "a"}], "next": None}]
    assert any("/api/data" in e["url"] and e["status"] == 200 for e in context.log.entries)
    # context.request carries the browser's cookies.
    await context.add_cookies([{"name": "k", "value": "v", "domain": "127.0.0.1", "path": "/"}])
    echoed = await context.request.get(server + "/echo-cookie")
    assert echoed.ok and "k=v" in await echoed.text()


async def test_screenshot_snapshot_memory(context, server: str) -> None:
    page = context.pages[0]
    await page.goto(server + "/")
    png = await page.screenshot()
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    tree = await page.aria_snapshot()
    assert 'button "Create project"' in tree
    memory = context.memory()
    assert memory["processes"] >= 1 and memory["rss"] > 50 * 1024 * 1024


async def test_session_survives_restart(tmp_path: Path, server: str) -> None:
    """A session cookie (no expiry) is gone after a plain Firefox restart; Nova keeps it."""
    profile = tmp_path / "keep"
    first = await launch_persistent_context(profile)
    page = first.pages[0]
    await page.goto(server + "/cookie")
    await first.add_cookies([{"name": "SID", "value": "long", "domain": "127.0.0.1", "path": "/",
                              "expires": time.time() + 86400, "httpOnly": True, "secure": False, "sameSite": "Lax"}])
    names = {c["name"] for c in await first.cookies()}
    assert {"sess", "SID"} <= names
    await first.close()
    assert {c["name"] for c in session_store.load(profile)} >= {"sess", "SID"}

    second = await launch_persistent_context(profile)
    try:
        names = {c["name"]: c["value"] for c in await second.cookies()}
        assert names.get("sess") == "abc123"
        assert names.get("SID") == "long"
        page = second.pages[0]
        await page.goto(server + "/echo-cookie")
        assert "sess=abc123" in await page.locator("body").inner_text()
    finally:
        await second.close()


def test_session_merge_newest_wins() -> None:
    now = time.time()
    old = {"name": "SID", "value": "old", "domain": ".google.com", "path": "/", "expires": now + 100, "_seen": now - 50}
    new = {"name": "SID", "value": "new", "domain": "google.com", "path": "/", "expires": now + 100, "_seen": now}
    gone = {"name": "X", "value": "x", "domain": "google.com", "path": "/", "expires": now - 1}
    merged = session_store.merge([new], [old, gone], now=now)
    assert [c["value"] for c in merged] == ["new"]


async def test_accounts_share_one_browser_with_sealed_jars(tmp_path: Path, server: str) -> None:
    """One platform browser, two accounts: one process, two jars that never meet, both pages live."""
    a = await launch_persistent_context(tmp_path / "acct-a", share="test-platform")
    b = await launch_persistent_context(tmp_path / "acct-b", share="test-platform")
    try:
        assert a.pid == b.pid
        assert a.memory()["accounts"] == 2
        await a.add_cookies([{"name": "who", "value": "a", "domain": "127.0.0.1", "path": "/"}])
        await b.add_cookies([{"name": "who", "value": "b", "domain": "127.0.0.1", "path": "/"}])
        pa, pb = a.pages[0], b.pages[0]
        await asyncio.gather(pa.goto(server + "/echo-cookie"), pb.goto(server + "/echo-cookie"))
        assert await pa.locator("body").inner_text() == "who=a"
        assert await pb.locator("body").inner_text() == "who=b"
        # Each account's page is its own window, so both are visible and animate.
        check = "() => new Promise(r => requestAnimationFrame(() => r(document.visibilityState)))"
        assert await asyncio.gather(pa.evaluate(check), pb.evaluate(check)) == ["visible", "visible"]
        await a.close()
        assert b.memory()["accounts"] == 1 and not b.is_closed()
        assert {c["value"] for c in session_store.load(tmp_path / "acct-a") if c["name"] == "who"} == {"a"}
    finally:
        await b.close()
    assert b.browser.closed


def test_netwatch_names_new_changed_and_failing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from core.nova_browser import netwatch

    monkeypatch.setenv(netwatch.DIR_ENV, str(tmp_path))
    netwatch._baselines.clear()
    t0 = 1_000_000.0
    sig = netwatch.endpoint("POST", "https://labs.google/fx/api/trpc/project.12345678901/media?rpcids=abc&x=1")
    assert sig == "POST labs.google/fx/api/trpc/project.12345678901/media?rpcids=abc" or ":id" in sig
    assert netwatch.compare("flow", sig, 200, {"items": ["string"]}, now=t0) is None  # learning
    later = t0 + netwatch.LEARNING_SECONDS + 1
    assert netwatch.compare("flow", sig, 200, {"items": ["string"]}, now=later) is None
    changed = netwatch.compare("flow", sig, 200, {"results": ["string"]}, now=later)
    assert changed and changed["kind"] == "changed"
    failing = netwatch.compare("flow", sig, 404, None, now=later)
    assert failing and failing["kind"] == "failing"
    new = netwatch.compare("flow", "GET labs.google/fx/api/new", 200, {}, now=later)
    assert new and new["kind"] == "new"
    assert netwatch._parse_json(")]}'\n[[\"wrb.fr\"]]") == [["wrb.fr"]]


async def test_agent_devtool_api(tmp_path: Path, server: str) -> None:
    """The dev tool as an agent uses it: list, read the page as text, act on a ref, read the network."""
    import re as _re

    from gateway.admin import nova as devtool

    ctx = await launch_persistent_context(tmp_path / "agent", share="devtool-test", label="agent-a")
    try:
        await devtool.watch("agent-a")
        page = ctx.pages[0]
        await page.goto(server + "/")
        listed = await devtool.index()
        assert any(a["label"] == "agent-a" for b in listed["browsers"] for a in b["accounts"])
        text = (await devtool.snapshot("agent-a", text=False, limit=1500)).body.decode()
        assert text.startswith("url: ")
        ref = _re.search(r'button "Create project" \[ref=(e\d+)\]', text).group(1)
        assert (await devtool.act("agent-a", devtool.Act(do="click", ref=ref)))["ok"]
        assert (await devtool.act("agent-a", devtool.Act(do="text", selector="#clicks")))["result"] == "1"
        field = _re.search(r'textbox "Your name" \[ref=(e\d+)\]', text).group(1)
        assert (await devtool.act("agent-a", devtool.Act(do="fill", ref=field, value="Claude")))["ok"]
        assert (await devtool.act("agent-a", devtool.Act(do="eval", js="() => document.getElementById('echo').textContent")))["result"] == "hi Claude"
        missing = await devtool.act("agent-a", devtool.Act(do="click", ref="e9999", timeout_ms=300))
        assert missing["ok"] is False and "not found" in missing["error"]
        # The DOM carries no trace of the refs.
        assert await page.evaluate("() => [...document.querySelectorAll('*')].some(e => [...e.attributes].some(a => a.name.includes('nova') || a.value.includes('ref=')))") is False
        lines = (await devtool.network("agent-a", since=0, match="/api/data", errors=False, limit=200))["lines"]
        assert lines and " 200 " in lines[0]
        assert (await devtool.screenshot("agent-a", full=False)).body[:4] == b"\x89PNG"
    finally:
        await ctx.close()


async def test_every_wrapper_shares_one_browser_by_default(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, server: str) -> None:
    """One running Nova Browser for the gateway: each account is just a jar loaded into it."""
    from core.nova_browser import launcher

    monkeypatch.delenv(launcher.GROUPING_ENV, raising=False)

    class Client:
        pass

    flow, studio = Client(), Client()
    a = await launcher.open_context(flow, "flow", tmp_path / "flow-1")
    b = await launcher.open_context(studio, "youtube", tmp_path / "yt-1")
    try:
        assert a.pid == b.pid and flow.browser_driver == "nova"
        assert (a.platform, b.platform) == ("flow", "youtube")
        assert launcher.headroom_for("youtube") == launcher.ACCOUNT_HEADROOM_MB * 1024 * 1024
        monkeypatch.setenv(launcher.GROUPING_ENV, "platform")
        assert launcher.share_key("flow") == "flow"
    finally:
        await a.close()
        await b.close()
    with pytest.raises(launcher.NovaError):
        await launcher.open_context(Client(), "flow", tmp_path / "x", engine="chromium")


async def _pid_of_page(context, url_part: str) -> int:
    import json as _json

    browser = context.browser
    result = await browser.conn.send("script.evaluate", {
        "expression": "JSON.stringify([...Services.wm.getEnumerator('navigator:browser')].flatMap(w => "
                      "w.gBrowser.browsers.map(b => [b.currentURI.spec, b.browsingContext.currentWindowGlobal?.osPid])))",
        "target": {"context": browser.chrome}, "awaitPromise": False})
    return next(pid for url, pid in _json.loads(result["result"]["value"]) if url_part in url)


async def test_a_crashed_page_heals_and_spares_the_other_accounts(tmp_path: Path, server: str) -> None:
    import os
    import signal

    a = await launch_persistent_context(tmp_path / "a", share="crash-test")
    b = await launch_persistent_context(tmp_path / "b", share="crash-test")
    try:
        pa, pb = a.pages[0], b.pages[0]
        await asyncio.gather(pa.goto(server + "/?who=a"), pb.goto(server + "/?who=b"))
        os.kill(await _pid_of_page(a, "who=a"), signal.SIGKILL)
        await asyncio.sleep(1)
        assert await pb.locator("h1").inner_text() == "Hello Nova"  # the other account never noticed
        assert await pa.crashed()
        # The next wait finds the crash, reloads the page and carries on.
        await pa.locator("#create").wait_for(timeout=15_000)
        assert not await pa.crashed() and "who=a" in pa.url
        assert await pa.get_by_role("button", name="Create project").count() == 1
    finally:
        await a.close()
        await b.close()


async def test_a_killed_browser_comes_back_signed_in(tmp_path: Path, server: str) -> None:
    import os
    import signal

    from core.nova_browser import context as nova_context

    profile = tmp_path / "killed"
    first = await launch_persistent_context(profile, share="kill-test")
    closed: list[object] = []
    first.on("close", lambda ctx: closed.append(ctx))
    await first.pages[0].goto(server + "/cookie")  # the site sets a session cookie
    await asyncio.sleep(nova_context.SAVE_AFTER_LOAD + 1.5)  # saved after the load, not on close
    os.killpg(first.pid, signal.SIGKILL)  # no close, no goodbye: an OOM kill
    for _ in range(50):
        if first.is_closed():
            break
        await asyncio.sleep(0.1)
    assert first.is_closed() and closed  # the wrapper is told, as Playwright tells it
    second = await launch_persistent_context(profile, share="kill-test")
    try:
        assert second.pid != first.pid
        await second.pages[0].goto(server + "/echo-cookie")
        assert "sess=abc123" in await second.pages[0].locator("body").inner_text()
    finally:
        await second.close()



async def test_or_and_downloads(context, server: str, tmp_path: Path) -> None:
    page = context.pages[0]
    await page.goto(server + "/")
    either = page.get_by_role("button", name="No such button").or_(page.get_by_role("button", name="Create project"))
    assert await either.count() == 1
    assert await either.first.get_attribute("id") == "create"
    await page.set_content(f'<a id=dl href="{server}/track.mp3">Download track</a>')
    async with page.expect_download(timeout=15_000) as caught:
        await page.get_by_role("link", name="Download track").click()
    download = await caught.value
    assert download.suggested_filename == "track.mp3"
    target = tmp_path / "saved.mp3"
    await download.save_as(target)
    assert target.read_bytes() == b"ID3fakeaudi"


async def test_an_open_firefox_never_answers_is_abandoned(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An unanswered `browsingContext.create` held the gateway's launch gate for good (nova, 2026-10-31)."""
    from core.nova_browser import context as nova_context

    first = await launch_persistent_context(tmp_path / "ok", share="hang-test")
    try:
        monkeypatch.setenv(nova_context.OPEN_TIMEOUT_ENV, "1")
        monkeypatch.setattr(nova_context.NovaContext, "_start", lambda self: asyncio.Event().wait())
        with pytest.raises(NovaTimeoutError, match="did not open"):
            await launch_persistent_context(tmp_path / "stuck", share="hang-test")
        # Firefox still answers, so only the stuck account was dropped.
        assert not first.browser.closed
        assert list(first.browser.contexts) == [first.user_context]

        async def deaf(_: object) -> bool:
            return False

        monkeypatch.setattr(nova_context, "_answers", deaf)
        with pytest.raises(NovaTimeoutError, match="stopped answering"):
            await launch_persistent_context(tmp_path / "stuck", share="hang-test")
        assert first.browser.closed
        assert first.is_closed()
    finally:
        await first.close()


async def test_a_locator_handler_dismisses_an_overlay_before_the_click(context, server: str) -> None:
    """Facebook's notification prompt: it appears whenever it likes and blocks every click."""
    page = context.pages[0]
    await page.goto(server + "/")
    await page.evaluate("""() => {
        const veil = document.createElement('div');
        veil.setAttribute('role', 'alertdialog'); veil.setAttribute('aria-label', 'Push notifications request');
        veil.style.cssText = 'position:fixed;inset:0;background:#000a;z-index:9';
        const close = document.createElement('button'); close.textContent = 'Close';
        close.onclick = () => veil.remove(); veil.appendChild(close); document.body.appendChild(veil);
    }""")
    seen: list[str] = []

    async def dismiss(dialog) -> None:
        seen.append("dialog")
        await dialog.get_by_role("button", name="Close").click(timeout=5_000)

    await page.add_locator_handler(page.get_by_role("alertdialog", name=re.compile("notification", re.I)), dismiss)
    await page.locator("#create").click(timeout=10_000)

    assert seen == ["dialog"]
    assert await page.locator("[role=alertdialog]").count() == 0
