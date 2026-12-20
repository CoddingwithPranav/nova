#!/usr/bin/env python3
"""Turn an installed stock Firefox into Nova Browser. Run once, as root, at image build.

    python3 install.py /usr/lib/firefox-esr

What it does, and why each is safe:
- **Brand** - the name a person sees in the noVNC sign-in window becomes
  "Nova Browser" and the icon becomes Nova's orb. Only the *display* strings in
  `browser/omni.ja` change; the application name, version and user agent stay
  Firefox's, so nothing a website can read differs from the stock build Google
  accepts.
- **Lock** - `policies.json` into `distribution/`: no updates, telemetry,
  extensions, bookmarks, password manager, new-tab page or studies, and a
  profile cannot switch them back on. Settings, add-ons, about:config and the
  other internal pages are blocked. `DisableDeveloperTools` must stay false:
  it also turns off the remote agent Nova Browser is driven through, and the
  browser then refuses to start (found 2026-10-31).
- **Strip** - files nothing in the gateway can reach: the crash reporter and
  its helpers, the update pinger, spell-check dictionaries, the system add-ons
  except web compatibility (its fixes are what sites expect of a Firefox),
  and the local-ML runtime. Anything named in `dependentlibs.list` (loaded at
  start-up) is never touched.

Prints the install's size before and after. Idempotent.
"""

from __future__ import annotations

import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
NAME = "Nova Browser"

BRAND_FTL = f"""-brand-shorter-name = Nova
-brand-short-name = {NAME}
-brand-shortcut-name = {NAME}
-brand-full-name = {NAME}
-brand-product-name = {NAME}
-vendor-short-name = Nova
trademarkInfo = {NAME} is Firefox, stripped for the home lab. Firefox is a trademark of the Mozilla Foundation.
"""
BRAND_PROPERTIES = f"""brandShorterName=Nova
brandShortName={NAME}
brandFullName={NAME}
"""

STRIP = [
    "crashreporter", "crashhelper", "minidump-analyzer", "pingsender", "updater", "updater.ini",
    "update-settings.ini", "dictionaries", "hyphenation", "gmp-clearkey", "libonnxruntime.so",
    "libmozinference.so", "vaapitest", "vulkantest", "browser/crashreporter-override.ini",
]
KEEP_FEATURES = {"webcompat@mozilla.org.xpi"}


def size_of(path: Path) -> int:
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file() and not p.is_symlink())


# -- the icon: Nova's orb, drawn here so the image needs no image tools ------------------------


def _png(width: int, pixels: bytes) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    rows = b"".join(b"\x00" + pixels[y * width * 4:(y + 1) * width * 4] for y in range(width))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, width, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def orb(size: int) -> bytes:
    """A glowing orb: violet rim, cyan core, a ring - anti-aliased, transparent outside."""
    out = bytearray()
    c = (size - 1) / 2
    radius = size * 0.46
    for y in range(size):
        for x in range(size):
            dx, dy = (x - c) / radius, (y - c) / radius
            d = math.hypot(dx, dy)
            alpha = max(0.0, min(1.0, (1.0 - d) * radius))  # 1px soft edge
            if alpha <= 0:
                out += b"\x00\x00\x00\x00"
                continue
            t = min(1.0, d)
            # core cyan (90, 230, 255) -> rim violet (124, 58, 237)
            r = 90 + (124 - 90) * t
            g = 230 + (58 - 230) * t
            b = 255 + (237 - 255) * t
            # a highlight up and to the left, and a bright ring at 0.62
            light = max(0.0, 1.0 - math.hypot(dx + 0.35, dy + 0.35) / 0.55) ** 2
            ring = math.exp(-((d - 0.62) / 0.06) ** 2) * 0.55
            boost = light * 0.6 + ring
            r, g, b = (min(255, v + (255 - v) * boost) for v in (r, g, b))
            out += bytes((int(r), int(g), int(b), int(alpha * 255)))
    return _png(size, bytes(out))


# -- steps ---------------------------------------------------------------------------------------


def lock(root: Path) -> None:
    target = root / "distribution"
    target.mkdir(exist_ok=True)
    shutil.copyfile(HERE / "policies.json", target / "policies.json")


def strip(root: Path) -> None:
    startup = set((root / "dependentlibs.list").read_text().split()) if (root / "dependentlibs.list").exists() else set()
    for name in STRIP:
        path = root / name
        if path.name in startup:
            continue
        if path.is_dir():
            shutil.rmtree(path, ignore_errors=True)
        elif path.exists() or path.is_symlink():
            path.unlink()
    features = root / "browser" / "features"
    if features.is_dir():
        for addon in features.iterdir():
            if addon.name not in KEEP_FEATURES:
                shutil.rmtree(addon, ignore_errors=True) if addon.is_dir() else addon.unlink()


def brand(root: Path) -> None:
    omni = root / "browser" / "omni.ja"
    if not omni.exists():
        return
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        # omni.ja is an "optimized" jar that Python's zipfile rejects; unzip reads it.
        subprocess.run(["unzip", "-qo", str(omni), "-d", str(work)], check=False)
        for rel, text in (("localization/en-US/branding/brand.ftl", BRAND_FTL),
                          ("chrome/en-US/locale/branding/brand.properties", BRAND_PROPERTIES)):
            path = work / rel
            if path.exists():
                path.write_text(text, encoding="utf-8")
        logo = orb(128)
        for rel in ("chrome/browser/content/branding/about-logo.png", "chrome/browser/content/branding/about.png"):
            if (work / rel).exists():
                (work / rel).write_bytes(logo)
        rebuilt = work.parent / "omni.ja.new"
        subprocess.run(["zip", "-qr9XD", str(rebuilt), "."], cwd=work, check=True)
        shutil.move(str(rebuilt), omni)
    icons = root / "browser" / "chrome" / "icons" / "default"
    if icons.is_dir():
        for size in (16, 32, 48, 64, 128):
            (icons / f"default{size}.png").write_bytes(orb(size))


def link(root: Path) -> None:
    binary = next((root / n for n in ("firefox-esr", "firefox") if (root / n).exists()), None)
    if binary is None:
        return
    target = Path("/usr/local/bin/nova-browser")
    if not os.access(target.parent, os.W_OK):
        return
    if target.exists() or target.is_symlink():
        target.unlink()
    target.symlink_to(binary)


def main() -> None:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else "/usr/lib/firefox-esr")
    if not (root / "omni.ja").exists():
        raise SystemExit(f"{root} is not a Firefox install")
    before = size_of(root)
    lock(root)
    strip(root)
    brand(root)
    link(root)
    after = size_of(root)
    print(f"{NAME}: {root} {before / 1e6:.0f} MB -> {after / 1e6:.0f} MB")


if __name__ == "__main__":
    main()
