"""Measure Flow lite against the normal page: time, browser CPU, memory.

    docker exec homelab-dev-gateway-1 uv run --no-sync python /tmp/flow_lite_bench.py profile-2 page
    docker exec homelab-dev-gateway-1 uv run --no-sync python /tmp/flow_lite_bench.py profile-2 features [image t2v i2v frames ingredients]
    docker exec homelab-dev-gateway-1 uv run --no-sync python /tmp/flow_lite_bench.py profile-2 credits

`page`  (free): open the project page in a fresh Firefox, normal then lite;
        time to the prompt box, CPU-seconds and peak RSS of the browser's
        processes during the load, then CPU burnt by 30 s of the page just
        sitting open (what the old path pays for the whole render).
`video` (one clip): a full text-to-video in one mode; total time, seconds a
        page was open, browser CPU-seconds, peak RSS.

Runs on a copy of the account's Nova profile; Google's login is never rotated
from here (renew/rotate off), and a newer session the page is handed is
adopted into the source profile as the gateway itself does. Set
SRC=/tmp/newsrc to run code that is not in the image yet.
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
from typing import Self

sys.path.insert(0, os.getenv("SRC", "/app/src"))

from core.accounts import discover_accounts
from wrappers.flow import grid
from wrappers.flow.client import PROMPT_BOX, FlowClient

TICK = os.sysconf("SC_CLK_TCK")


def group_usage(pid: int | None) -> tuple[float, int]:
    """(CPU-seconds, RSS MB) of every process in `pid`'s process group."""
    if pid is None:
        return 0.0, 0
    cpu, rss = 0, 0
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            fields = (entry / "stat").read_text().rsplit(")", 1)[1].split()
            if int(fields[2]) != pid:
                continue
            cpu += int(fields[11]) + int(fields[12])
            for line in (entry / "status").read_text().splitlines():
                if line.startswith("VmRSS:"):
                    rss += int(line.split()[1])
        except (OSError, ValueError, IndexError):
            continue
    return cpu / TICK, rss // 1024


class Meter:
    """Samples the browser's group; CPU is summed over processes as they come and go."""

    def __init__(self, client: FlowClient) -> None:
        self.client = client
        self.peak_rss = 0
        self.cpu = 0.0
        self._last: dict[int, float] = {}
        self.page_open_s = 0.0
        self._task: asyncio.Task | None = None

    def _pid(self) -> int | None:
        ctx = self.client.context
        return ctx._browser.pid if ctx is not None and ctx._browser is not None else None

    def sample(self) -> None:
        pid = self._pid()
        if pid is None:
            return
        per: dict[int, float] = {}
        rss = 0
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                fields = (entry / "stat").read_text().rsplit(")", 1)[1].split()
                if int(fields[2]) != pid:
                    continue
                per[int(entry.name)] = (int(fields[11]) + int(fields[12])) / TICK
                for line in (entry / "status").read_text().splitlines():
                    if line.startswith("VmRSS:"):
                        rss += int(line.split()[1])
            except (OSError, ValueError, IndexError):
                continue
        for p, used in per.items():
            self.cpu += max(0.0, used - self._last.get(p, 0.0))
        self._last = per
        self.peak_rss = max(self.peak_rss, rss // 1024)
        if self.client.use.open > 0:
            self.page_open_s += 0.5

    async def _run(self) -> None:
        while True:
            self.sample()
            await asyncio.sleep(0.5)

    def __enter__(self) -> Self:
        self._task = asyncio.ensure_future(self._run())
        return self

    def __exit__(self, *_: object) -> None:
        self.sample()
        if self._task:
            self._task.cancel()


GRACE = float(os.getenv("GRACE", "5"))
POLL = float(os.getenv("POLL", "5"))
START = Path(os.getenv("START", "/data/output/a72667a876394b6c90ee4f70cef7bab8.jpeg"))
END = Path(os.getenv("END", "/data/output/31f0ef93655f418c8728a6d45cddb79e.jpeg"))

# feature -> (kind, prompt, generate kwargs)
FEATURES = {
    "image": ("image", "a lighthouse on a rocky cliff at dusk, warm window light", {}),
    "t2v": ("video", "a paper boat drifting on a calm pond at sunrise, gentle ripples", {}),
    "i2v": ("video", "the camera slowly pushes in, soft morning light moves across the scene", {"image": START}),
    "frames": ("video", "a smooth transition from the first scene to the second", {"image": START, "last_frame": END}),
    "ingredients": ("video", "these objects arranged together on a sunny kitchen table, slow orbit", {"images": [START, END]}),
}


def make_client(account_id: str, lite_mode: bool) -> tuple[FlowClient, Path]:
    real = next(a for a in discover_accounts(profile_root=Path("/data/profiles/flow"),
                                             cookie_domains=("labs.google", "google.com"), accounts_setting=None)
                if a.id == account_id)
    scratch = Path(tempfile.mkdtemp(prefix="flowbench-")) / "profile"
    shutil.copytree(real.profile_dir, scratch)
    client = FlowClient(account=dataclasses.replace(real, profile_dir=scratch), output_dir=Path("/data/output"),
                        timeout=300, video_timeout=900, lite_mode=lite_mode, submit_concurrency=1,
                        lite_grace=GRACE, lite_poll=POLL)

    async def no() -> bool:
        return False

    client.renew = no  # type: ignore[method-assign]
    client._rotate_session = no  # type: ignore[method-assign]
    return client, scratch


async def page_round(account_id: str, lite_mode: bool) -> dict:
    client, scratch = make_client(account_id, lite_mode)
    try:
        await client.start(force=True, renew=False)
        await asyncio.sleep(3)
        with Meter(client) as load:
            t = time.monotonic()
            page = await client._new_page()
            await client._open_project(page)
            await page.locator(PROMPT_BOX).first.wait_for(state="visible", timeout=120_000)
            ready = time.monotonic() - t
        with Meter(client) as idle:
            await asyncio.sleep(30)
        await page.close()
        return {"mode": "lite" if lite_mode else "normal", "ready_s": round(ready, 1),
                "load_cpu_s": round(load.cpu, 1), "peak_rss_mb": max(load.peak_rss, idle.peak_rss),
                "open_cpu_per_min_s": round(idle.cpu * 2, 1)}
    finally:
        await client.close()
        shutil.rmtree(scratch.parent, ignore_errors=True)


async def feature_round(account_id: str, lite_mode: bool, feature: str) -> dict:
    kind, prompt, extra = FEATURES[feature]
    client, scratch = make_client(account_id, lite_mode)
    out: dict = {"feature": feature, "mode": "lite" if lite_mode else "normal"}
    try:
        await client.start(force=True, renew=False)
        with Meter(client) as m:
            t = time.monotonic()
            try:
                if kind == "image":
                    result = await client.generate_image(prompt, output_count=1)
                else:
                    result = await client.generate_video(prompt, output_count=1, duration=10, **extra)
                out["ok"] = bool(result.get("videos"))
                out["note"] = result.get("note")
            except Exception as exc:  # noqa: BLE001 - a benchmark reports, it does not stop
                out["ok"], out["error"] = False, f"{type(exc).__name__}: {str(exc)[:200]}"
            total = time.monotonic() - t
        out.update(total_s=round(total, 1), page_open_s=round(m.page_open_s, 1),
                   browser_cpu_s=round(m.cpu, 1), peak_rss_mb=m.peak_rss)
        return out
    finally:
        await client.close()
        shutil.rmtree(scratch.parent, ignore_errors=True)


async def credits_round(account_id: str, lite_mode: bool) -> dict:
    client, scratch = make_client(account_id, lite_mode)
    try:
        await client.start(force=True, renew=False)
        await asyncio.sleep(3)
        with Meter(client) as m:
            t = time.monotonic()
            if lite_mode:
                balance = await client._credits_http()
            else:
                page = await client._new_page()
                await client._open_project(page)
                balance = await grid.credits(page)
                await page.close()
            total = time.monotonic() - t
        return {"feature": "credits", "mode": "lite" if lite_mode else "normal", "balance": balance,
                "total_s": round(total, 2), "browser_cpu_s": round(m.cpu, 1)}
    finally:
        await client.close()
        shutil.rmtree(scratch.parent, ignore_errors=True)


async def main(account_id: str, what: str, *features: str) -> None:
    if what == "page":
        for lite_mode in (False, True, False, True):
            print("PAGE", json.dumps(await page_round(account_id, lite_mode)), flush=True)
    elif what == "credits":
        for lite_mode in (False, True, False, True):
            print("RUN", json.dumps(await credits_round(account_id, lite_mode)), flush=True)
    else:  # features, each normal then lite
        for feature in features or FEATURES:
            for lite_mode in (False, True):
                print("RUN", json.dumps(await feature_round(account_id, lite_mode, feature)), flush=True)


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:]))
