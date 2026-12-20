#!/usr/bin/env python3
"""Every generation feature of a running gateway, end to end, with real credits.

    GATEWAY=http://127.0.0.1:8000 KEY=... python3 gateway/scripts/e2e_gateway.py [feature ...]

Features: health, flow-image, t2v, i2v, frames, ingredients, gemini-image,
gemini-music, chatgpt-image, burst (three videos submitted at once, as a person
clicking Run three times), messy (bad input, a cancel, rapid status checks).
Stdlib only, so it runs on the server as it is. Prints one JSON line per
feature: ok, seconds, what came back, and why not.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

BASE = os.environ.get("GATEWAY", "http://127.0.0.1:8000").rstrip("/")
KEY = os.environ.get("KEY", "")
VIDEO_DEADLINE = float(os.environ.get("VIDEO_DEADLINE", "1500"))
PROMPTS = {
    "flow-image": "a lighthouse on a rocky cliff at dusk, warm light in its windows, painterly",
    "t2v": "a paper boat drifting on a calm pond at sunrise, gentle ripples, soft mist",
    "i2v": "the camera slowly pushes in while soft morning light moves across the scene",
    "frames": "a smooth, natural transition from the first scene into the second",
    "ingredients": "these two subjects together on a sunny wooden table, slow camera orbit",
    "gemini-image": "a cozy reading nook with a cat asleep on a stack of books, watercolor",
    "gemini-music": "a calm lo-fi piano loop for studying, warm vinyl crackle, 80 bpm",
    "chatgpt-image": "a friendly robot watering plants on a balcony, flat illustration",
}
state: dict[str, str] = {}  # a picture made earlier in the run, reused as an input


def call(method: str, path: str, body: dict | None = None, timeout: float = 120) -> tuple[int, dict | bytes]:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"X-API-Key": KEY, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            status = r.status
    except urllib.error.HTTPError as e:
        raw, status = e.read(), e.code
    try:
        return status, json.loads(raw)
    except ValueError:
        return status, raw


def asset_urls(payload: dict) -> list[str]:
    found: list[str] = []
    for key in ("assets", "videos", "data", "images"):
        for item in payload.get(key) or []:
            url = item.get("url") if isinstance(item, dict) else item
            if isinstance(url, str):
                found.append(url)
    result = payload.get("result")
    if isinstance(result, dict):
        found += asset_urls(result)
    return found


def fetch_size(url: str, wrapper: str) -> int:
    path = url if url.startswith("/" + wrapper + "/") or url.startswith("http") else f"/{wrapper}{url}"
    if path.startswith("http"):
        return -1
    status, raw = call("GET", path, timeout=300)
    return len(raw) if status == 200 and isinstance(raw, bytes) else -status


def as_input(url: str, wrapper: str = "flow") -> str:
    """A gateway file as base64 (the shape every image field takes)."""
    path = url if url.startswith("/" + wrapper + "/") else f"/{wrapper}{url}"
    status, raw = call("GET", path, timeout=120)
    if status != 200 or not isinstance(raw, bytes):
        raise RuntimeError(f"could not read {path}: {status}")
    return base64.b64encode(raw).decode()


def video(body: dict) -> dict:
    t = time.monotonic()
    status, job = call("POST", "/flow/v1/video", {"output_count": 1, "duration": 10, **body})
    if status != 202 or not isinstance(job, dict):
        return {"ok": False, "why": f"submit HTTP {status}: {str(job)[:300]}"}
    job_id, last = job["id"], ""
    while time.monotonic() - t < VIDEO_DEADLINE:
        time.sleep(10)
        status, job = call("GET", f"/flow/v1/video/{job_id}")
        if not isinstance(job, dict):
            continue
        if job.get("status") != last:
            last = job.get("status", "")
            print(f"   {job_id[:8]} {last} @{time.monotonic() - t:.0f}s acct={job.get('account')}", flush=True)
        if last in ("completed", "failed", "timed_out", "cancelled"):
            break
    urls = asset_urls(job) if isinstance(job, dict) else []
    sizes = [fetch_size(u, "flow") for u in urls[:1]]
    return {"ok": last == "completed" and bool(sizes) and sizes[0] > 10_000,
            "seconds": round(time.monotonic() - t), "status": last, "account": job.get("account"),
            "bytes": sizes, "why": (job.get("error") or "")[:300] if isinstance(job, dict) else ""}


def run(feature: str) -> dict:
    t = time.monotonic()
    if feature == "health":
        status, body = call("GET", "/health")
        lim_status, limits = call("GET", "/flow/v1/limits", timeout=60)
        usable = limits.get("usable_accounts") if isinstance(limits, dict) else None
        return {"ok": status == 200 and lim_status == 200, "flow_usable": usable,
                "providers": {k: v.get("ready") for k, v in (body.get("providers") or {}).items()} if isinstance(body, dict) else body}
    if feature == "flow-image":
        status, body = call("POST", "/flow/v1/images/generations", {"prompt": PROMPTS[feature], "output_count": 1}, timeout=600)
        urls = asset_urls(body) if isinstance(body, dict) else []
        if urls:
            state["picture"] = urls[0]
        return {"ok": status == 200 and bool(urls), "seconds": round(time.monotonic() - t),
                "bytes": [fetch_size(u, "flow") for u in urls[:1]], "why": "" if urls else str(body)[:300]}
    if feature in ("t2v",):
        return video({"prompt": PROMPTS[feature]})
    if feature in ("i2v", "frames", "ingredients"):
        if "picture" not in state:
            run("flow-image")
        if "picture2" not in state:
            status, body = call("POST", "/flow/v1/images/generations",
                                {"prompt": "a red bicycle leaning on a blue wall, sunny", "output_count": 1}, timeout=600)
            urls = asset_urls(body) if isinstance(body, dict) else []
            state["picture2"] = urls[0] if urls else state.get("picture", "")
        first, second = as_input(state["picture"]), as_input(state["picture2"])
        extra = {"i2v": {"image": first}, "frames": {"image": first, "last_frame": second},
                 "ingredients": {"images": [first, second]}}[feature]
        return video({"prompt": PROMPTS[feature], **extra})
    if feature == "gemini-image":
        status, body = call("POST", "/gemini/v1/image", {"prompt": PROMPTS[feature]}, timeout=900)
        urls = asset_urls(body) if isinstance(body, dict) else []
        return {"ok": status == 200 and bool(urls), "seconds": round(time.monotonic() - t),
                "bytes": [fetch_size(u, "gemini") for u in urls[:1]], "why": "" if urls else str(body)[:300]}
    if feature == "gemini-music":
        status, body = call("POST", "/gemini/v1/music", {"prompt": PROMPTS[feature]}, timeout=1000)
        urls = asset_urls(body) if isinstance(body, dict) else []
        return {"ok": status == 200 and bool(urls), "seconds": round(time.monotonic() - t),
                "bytes": [fetch_size(u, "gemini") for u in urls[:1]], "why": "" if urls else str(body)[:300]}
    if feature == "chatgpt-image":
        status, body = call("POST", "/chatgpt/v1/images/generations", {"prompt": PROMPTS[feature]}, timeout=900)
        urls = asset_urls(body) if isinstance(body, dict) else []
        return {"ok": status == 200 and bool(urls), "seconds": round(time.monotonic() - t),
                "bytes": [fetch_size(u, "chatgpt") for u in urls[:1]], "why": "" if urls else str(body)[:300]}
    if feature == "burst":
        results: list[dict] = []
        prompts = ["a hot air balloon rising over green hills at dawn",
                   "rain drops falling on a window with city lights behind, cozy",
                   "a small sailboat on a turquoise sea, gentle waves"]
        threads = [threading.Thread(target=lambda p=p: results.append(video({"prompt": p}))) for p in prompts]
        for th in threads:
            th.start()
            time.sleep(1.5)  # three clicks, a person's pace
        for th in threads:
            th.join()
        return {"ok": all(r["ok"] for r in results), "seconds": round(time.monotonic() - t), "each": results}
    if feature == "messy":
        notes: dict[str, object] = {}
        status, _ = call("POST", "/flow/v1/video", {"prompt": ""})
        notes["empty_prompt"] = status
        status, _ = call("POST", "/flow/v1/video", {"prompt": "x", "duration": "forever"})
        notes["bad_duration"] = status
        status, _ = call("GET", "/flow/v1/video/does-not-exist")
        notes["unknown_job"] = status
        status, job = call("POST", "/flow/v1/video", {"prompt": "a candle flickering in the dark", "output_count": 1, "duration": 10})
        if status == 202 and isinstance(job, dict):
            for _ in range(5):  # a person refreshing
                call("GET", f"/flow/v1/video/{job['id']}")
            status, gone = call("DELETE", f"/flow/v1/video/{job['id']}")
            notes["cancel"] = [status, gone.get("status") if isinstance(gone, dict) else str(gone)[:80]]
        status, _ = call("GET", "/health")
        notes["still_healthy"] = status
        ok = notes["empty_prompt"] == 422 and notes["bad_duration"] == 422 and notes["unknown_job"] in (404, 422) \
            and notes["still_healthy"] == 200
        return {"ok": ok, "seconds": round(time.monotonic() - t), **notes}
    raise SystemExit(f"unknown feature {feature}")


FEATURES = ["health", "flow-image", "t2v", "i2v", "frames", "ingredients", "gemini-image", "gemini-music",
            "chatgpt-image", "messy", "burst"]

if __name__ == "__main__":
    for name in sys.argv[1:] or FEATURES:
        print(f"== {name}", flush=True)
        try:
            out = run(name)
        except Exception as exc:  # noqa: BLE001 - a test run reports every feature
            out = {"ok": False, "why": f"{type(exc).__name__}: {exc}"}
        print(json.dumps({"feature": name, **out}), flush=True)
