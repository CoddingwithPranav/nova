"""Capture what Flow's page sends, so the same requests can be made without a browser.

Runs inside the gateway container (it needs Nova Browser and the account's
login), on a *copy* of the account's Nova profile so the live gateway's copy is
never touched. Google's login is never rotated from here (renew/rotate are
off); a newer `__Secure-1PSIDTS` the page is handed is still adopted into the
source profile, exactly as the gateway itself does, so no copy goes stale.

    docker cp gateway/scripts/flow_capture.py homelab-dev-gateway-1:/tmp/
    docker exec homelab-dev-gateway-1 uv run --no-sync python /tmp/flow_capture.py \
        profile-2 image "a red apple on a wooden table" /tmp/flowcap

Writes <out>/requests.jsonl (every batchexecute/upload request: url, method,
headers set by the page, body, response text) and <out>/har.json (the headers
the browser itself added). Both hold live session tokens: the directory is
0700, the files 0600, the scratch profile is deleted on exit - delete the
capture as soon as it has been read.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, "/app/src")

from core.accounts import discover_accounts
from wrappers.flow.client import FlowClient

TAG = "__NOVACAP__"
CHUNK = 6000

# Before any page script: record each XHR/fetch to Google's RPC endpoints as the
# page itself builds it. Console lines are the channel out, chunked because a
# single line may be cut.
HOOK = r"""
const TAG = '__NOVACAP__', CHUNK = 6000;
const WANT = /batchexecute|upload|aisandbox|\/v1\/|graphql/i;
let seq = 0;
const out = (rec) => {
  const text = JSON.stringify(rec), id = `${Date.now()}-${seq++}`;
  const n = Math.ceil(text.length / CHUNK) || 1;
  for (let i = 0; i < n; i++) console.debug(`${TAG}${id}|${i}|${n}|${text.slice(i * CHUNK, (i + 1) * CHUNK)}`);
};
const bodyText = (b) => {
  if (b == null) return null;
  if (typeof b === 'string') return b;
  if (b instanceof URLSearchParams) return b.toString();
  if (b instanceof FormData) { const o = []; for (const [k, v] of b) o.push([k, typeof v === 'string' ? v : `<file ${v.name} ${v.size} ${v.type}>`]); return JSON.stringify({formdata: o}); }
  if (b instanceof Blob) return `<blob ${b.size} ${b.type}>`;
  if (b instanceof ArrayBuffer || ArrayBuffer.isView(b)) return `<bytes ${b.byteLength}>`;
  return String(b);
};
const XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send, XH = XMLHttpRequest.prototype.setRequestHeader;
XMLHttpRequest.prototype.open = function (m, u) { this.__cap = {kind: 'xhr', method: m, url: String(u), headers: {}}; return XO.apply(this, arguments); };
XMLHttpRequest.prototype.setRequestHeader = function (k, v) { if (this.__cap) this.__cap.headers[k] = v; return XH.apply(this, arguments); };
XMLHttpRequest.prototype.send = function (b) {
  const c = this.__cap;
  if (c && WANT.test(c.url)) {
    c.body = bodyText(b); c.at = Date.now(); c.page = location.href;
    this.addEventListener('loadend', () => { c.status = this.status; try { c.response = String(this.responseText).slice(0, 400000); } catch (e) { c.response = `<${e}>`; } out(c); });
  }
  return XS.apply(this, arguments);
};
const F = window.fetch;
window.fetch = async function (input, init) {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  if (!WANT.test(url)) return F.apply(this, arguments);
  const c = {kind: 'fetch', method: (init && init.method) || (input && input.method) || 'GET', url, at: Date.now(), page: location.href,
             headers: Object.fromEntries(new Headers((init && init.headers) || (input && input.headers) || {})), body: bodyText(init && init.body)};
  if (c.body == null && input instanceof Request) { try { c.body = await input.clone().text(); } catch (e) { c.body = `<${e}>`; } }
  const r = await F.apply(this, arguments);
  try { c.status = r.status; c.response = (await r.clone().text()).slice(0, 400000); } catch (e) { c.response = `<${e}>`; }
  out(c);
  return r;
};
"""


def _private(path: Path, text: str) -> None:
    """Write `text` readable by this user only: it carries session tokens."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)


async def main(account_id: str, kind: str, prompt: str, out_dir: str) -> None:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(out, 0o700)
    accounts = discover_accounts(profile_root=Path("/data/profiles/flow"), cookie_domains=("labs.google", "google.com"),
                                 accounts_setting=None)
    real = next(a for a in accounts if a.id == account_id)
    scratch = Path(tempfile.mkdtemp(prefix=f"flowcap-{account_id}-")) / "profile"  # mkdtemp is 0700
    shutil.copytree(real.profile_dir, scratch)
    account = dataclasses.replace(real, profile_dir=scratch)
    client = FlowClient(account=account, output_dir=out / "media", timeout=300, video_timeout=900)

    async def no_renew() -> bool:
        return False

    client.renew = no_renew  # type: ignore[method-assign]
    client._rotate_session = no_renew  # type: ignore[method-assign]

    chunks: dict[str, dict[int, str]] = {}
    records: list[dict] = []

    def on_console(params: dict) -> None:
        text = params.get("text") or ""
        if not text.startswith(TAG):
            return
        ident, index, total, body = text[len(TAG):].split("|", 3)
        parts = chunks.setdefault(ident, {})
        parts[int(index)] = body
        if len(parts) == int(total):
            records.append(json.loads("".join(parts[i] for i in range(int(total)))))
            chunks.pop(ident, None)

    original_new_page = client._new_page

    async def new_page():
        page = await original_new_page()
        await client.context._browser.subscribe(["log.entryAdded"], page._id)
        await client.context._watch_network(page, force=True)
        return page

    client._new_page = new_page  # type: ignore[method-assign]

    await client.start(force=True, renew=False)
    await client.context.add_init_script(HOOK)
    client.context._browser.conn.on("log.entryAdded", on_console)
    started = time.time()
    try:
        if kind == "image":
            result = await client.generate_image(prompt)
        else:
            result = await client.generate_video(prompt, None)  # type: ignore[call-arg]
        print("RESULT", json.dumps(result))
    finally:
        await asyncio.sleep(2)
        _private(out / "requests.jsonl", "".join(json.dumps(rec) + "\n" for rec in records))
        _private(out / "har.json", json.dumps(client.context.log.har()))
        print(f"captured {len(records)} requests in {time.time() - started:.0f}s -> {out}")
        await client.close()
        shutil.rmtree(scratch.parent, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:5]))
