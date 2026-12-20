"""Can Flow be read with plain HTTP? One page GET for the tokens, then RPCs.

    docker exec homelab-dev-gateway-1 uv run --no-sync python /tmp/flow_http_probe.py profile-2 [media_id]

Reads the account's cookies from its source profile (read-only), fetches the
project page for `at` / `f.sid` / `bl`, then calls the credit balance, the
project's media list and one media item. Prints which cookies Google set back.
"""

from __future__ import annotations

import asyncio
import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, "/app/src")

import httpx

from core.accounts import discover_accounts
from wrappers.flow.session import session_for

UA = "Mozilla/5.0 (X11; Linux x86_64; rv:153.0) Gecko/20100101 Firefox/153.0"
BASE = "https://flow.google.com"
RPC = BASE + "/_/AiSandboxAngularFrontend/data/batchexecute"


def wiz(html: str, key: str) -> str | None:
    m = re.search(rf'"{re.escape(key)}":"((?:[^"\\]|\\.)*)"', html)
    return m.group(1) if m else None


def frames(text: str) -> list:
    out = []
    for line in text.splitlines():
        if line.startswith("[["):
            try:
                out.extend(json.loads(line))
            except json.JSONDecodeError:
                pass
    return out


async def main(account_id: str, media_id: str | None = None) -> None:
    account = next(a for a in discover_accounts(profile_root=Path("/data/profiles/flow"),
                                                cookie_domains=("labs.google", "google.com"), accounts_setting=None)
                   if a.id == account_id)
    session = session_for(account.cookie_file)
    jar = httpx.Cookies()
    for c in session.cookies:
        jar.set(str(c["name"]), str(c["value"]), domain=str(c.get("domain", "")), path=str(c.get("path", "/")))
    project = account.project_url.rsplit("/", 1)[1]
    headers = {"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"}
    async with httpx.AsyncClient(cookies=jar, headers=headers, follow_redirects=True, timeout=30) as http:
        t = time.monotonic()
        page = await http.get(f"{BASE}/project/{project}")
        html = page.text
        print("page", page.status_code, str(page.url)[:90], len(html), f"{time.monotonic() - t:.2f}s")
        tokens = {k: wiz(html, k) for k in ("SNlM0e", "FdrFJe", "cfb2h", "S06Grb", "qwAQke")}
        print("tokens", {k: (v[:14] + "…") if v else None for k, v in tokens.items()})
        if not tokens["SNlM0e"]:
            Path("/tmp/flow_page.html").write_text(html)
            print("no at token; page saved to /tmp/flow_page.html")
            return
        reqid = 100000 + int(time.time()) % 900000

        async def call(rpc: str, payload: list) -> tuple[int, list]:
            nonlocal reqid
            reqid += 100000
            params = {"rpcids": rpc, "source-path": f"/project/{project}", "bl": tokens["cfb2h"],
                      "f.sid": tokens["FdrFJe"], "hl": "en-GB", "_reqid": str(reqid), "rt": "c"}
            body = {"f.req": json.dumps([[[rpc, json.dumps(payload), None, "generic"]]]), "at": tokens["SNlM0e"]}
            r = await http.post(RPC, params=params, data=body, headers={
                "x-same-domain": "1", "Origin": BASE, "Referer": BASE + "/",
                "content-type": "application/x-www-form-urlencoded;charset=utf-8"})
            got = [f for f in frames(r.text) if isinstance(f, list) and f and f[0] == "wrb.fr" and f[1] == rpc]
            return r.status_code, [json.loads(f[2]) if f[2] else f for f in got] or [r.text[:300]]

        for rpc, payload in (("nzlxg", []), ("Zzl0ze", [f"projects/{project}", None, None, None, [1]])):
            t = time.monotonic()
            status, out = await call(rpc, payload)
            print(rpc, status, f"{time.monotonic() - t:.2f}s", json.dumps(out)[:400])
        if media_id:
            status, out = await call("as29s", [media_id, None, [1]])
            text = json.dumps(out); print("as29s raw", text[:900])
            urls = re.findall(r"https://flow-content\.google/[^\"\\]+", text)
            print("as29s", status, "urls:", [u[:80] for u in urls][:2])
            if urls:
                media = await http.get(urls[0].encode().decode("unicode_escape"))
                print("download", media.status_code, media.headers.get("content-type"), len(media.content))
        print("cookies Google set:", sorted({c.name for c in http.cookies.jar} - {str(c["name"]) for c in session.cookies}),
              "| PSIDTS changed:", http.cookies.get("__Secure-1PSIDTS", domain=".google.com") not in
              (None, next((c["value"] for c in session.cookies if c["name"] == "__Secure-1PSIDTS"), None)))


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:3]))
