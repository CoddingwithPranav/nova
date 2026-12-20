"""Read Flow's rebuilt app through its DOM.

Flow moved off the Next.js app on `labs.google` to an Angular/BOQ app on
`flow.google.com`, and the tRPC backend the wrapper used to read results with now
answers 401 (AGENTS.md lesson 98b). The replacement is the page itself: the
rebuilt app renders the whole project as a grid of tiles, so a finished
generation is visible again (lesson 98c).

All selectors below were captured from the live app on 2026-09-09. Flow's classes
are hashed build artefacts, so everything anchors on custom element names,
`aria-label`s and `data-*` attributes instead - the parts Google writes for
humans and for itself rather than for a bundler.

Tile anatomy, as captured:

    flow-grid-tile-container[aria-label="<the prompt>"]
      flow-tile-container
        flow-video-tile | flow-image-tile      <- the kind, semantically
          img.thumbnail[alt="Generated video thumbnail"]
          img.image[data-media-id="<uuid>"]
"""

import asyncio
import contextlib
import re
from dataclasses import dataclass
from typing import Any

from core.nova_browser import Error as PlaywrightError
from core.nova_browser import Page
from core.nova_browser import TimeoutError as PlaywrightTimeoutError

from core.firefox.profiles import logger

TILE = "flow-grid-tile-container"
VIDEO_TILE = "flow-video-tile"
IMAGE_TILE = "flow-image-tile"
# The project picker on the home page. `aria-label` is Google's own prose.
PROJECT_LINK = 'a[aria-label="Open project"][href*="/project/"]'
NEW_PROJECT = 'button[aria-label*="new project" i], button:has-text("New project")'
COMPOSER = '[contenteditable="true"]'
# The tier chip doubles as the account menu trigger. Matched by class: the
# `aria-label="Account details"` selector does not resolve to a clickable node.
ACCOUNT_BUTTON = ".header-user-button"
OVERLAY = ".cdk-overlay-container"
CLOSE_OVERLAY = f'{OVERLAY} button[aria-label*="close" i], {OVERLAY} button:has-text("close")'
# "748 Google Flow credits" in the account panel. The only place a *balance* is
# published; everything else Flow calls "credits" is a per-model cost.
CREDITS_TEXT = re.compile(r"([\d,]+)\s+Google Flow credits", re.IGNORECASE)
# Where a finished clip's bytes actually come from: a signed CDN URL, issued to
# the detail view rather than embedded in the grid.
VIDEO_CDN = "flow-content.google"
# A video's own bytes. The host serves images too, and a clip made from frames
# opens on its Start picture: matching the host alone returned that picture's
# URL as "the video" (captured live, 2026-10-02).
VIDEO_PATH = f"{VIDEO_CDN}/video/"
# Thumbnails are served at a requested size (`=s512-rw`). `=s0` asks for the
# original, which is what an image result should return.
SIZE_SUFFIX = re.compile(r"=s\d+(-\w+)*$")


# The settings panel's radio groups. Classified by what they contain rather than
# by position: Flow shows a different set for Image than for Video, and a tier
# may offer fewer than another, so counting groups would be a guess.
SETTING_TOGGLE = 'button.mat-button-toggle-button[role="radio"]'
TOGGLE_LABEL = "span.toggle-text"
GROUP_KINDS: tuple[tuple[str, frozenset[str]], ...] = (
    ("kind", frozenset({"Image", "Video"})),
    ("source", frozenset({"Frames", "Ingredients"})),
    ("resolution", frozenset({"360p", "720p", "1080p"})),
    ("duration", frozenset({"4s", "6s", "8s", "10s"})),
    ("output_count", frozenset({"x1", "x2", "x3", "x4"})),
    ("aspect_ratio", frozenset({"16:9", "9:16", "4:3", "3:4", "1:1"})),
)

READ_GROUPS = """() => [...document.querySelectorAll(
    'mat-button-toggle-group, [role=radiogroup]')].map(g =>
  [...g.querySelectorAll('[role=radio]')].map(r => {
    const span = r.querySelector('span.toggle-text');
    return {label: (span ? span.textContent : r.innerText || '').trim(),
            checked: r.getAttribute('aria-checked') === 'true',
            enabled: !r.disabled};
  }).filter(o => o.label))"""


@dataclass(frozen=True)
class Tile:
    """One generation in the project grid."""

    key: str
    kind: str
    label: str | None
    thumbnail: str | None

    @property
    def is_video(self) -> bool:
        return self.kind == "video"


# One evaluatable string, deliberately: DOM knowledge that lives in a single JS
# blob is what made swapping the browser cheap last time (lesson 82).
READ_TILES = """() => [...document.querySelectorAll('flow-grid-tile-container')].map(c => {
  const video = c.querySelector('flow-video-tile');
  const image = c.querySelector('flow-image-tile');
  const withId = c.querySelector('[data-media-id]');
  const img = c.querySelector('img');
  const src = img ? (img.currentSrc || img.src || '') : '';
  return {
    mediaId: withId ? withId.getAttribute('data-media-id') : null,
    kind: video ? 'video' : image ? 'image' : 'unknown',
    label: c.getAttribute('aria-label'),
    thumbnail: src && !src.startsWith('data:') ? src : null,
  };
})"""

# A generation Flow gave up on. The tile has no media and no thumbnail, so
# `READ_TILES` skips it; it is a heading ("Failed") over Google's own sentence,
# and that sentence is the only place the reason is written.
READ_FAILED_TILES = """() => {
  // Found from the word, not the tag: the failed tile is not a media tile and
  // its container may carry an icon ligature ("warning") before the heading.
  const heads = [...document.querySelectorAll('body *')].filter(el =>
    el.children.length === 0 && /^\\s*failed\\s*$/i.test(el.textContent || ''));
  const seen = new Set();
  return heads.map(h => {
    const box = h.closest('flow-grid-tile-container') || h.parentElement?.parentElement || h.parentElement;
    if (!box || seen.has(box)) return '';
    seen.add(box);
    return (box.innerText || '').replace(/\\s+/g, ' ').trim();
  }).filter(t => /failed/i.test(t));
}"""


async def failed_tiles(page: Page) -> list[str]:
    """The text of every failed generation in the grid, newest first.

    Flow renders a rejection as a tile - "Failed. We noticed some unusual
    activity..." - and nothing else changes: no RPC error, no toast, the status
    poll goes on. Without reading these the only signal was the timeout, a
    quarter of an hour later, and the account stayed in rotation.
    """
    try:
        texts = await page.evaluate(READ_FAILED_TILES)
    except (PlaywrightError, PlaywrightTimeoutError) as exc:
        logger.debug(f"Could not read the Flow grid for failures: {exc}")
        return []
    return [str(text) for text in texts if text]


def _key(entry: dict[str, Any]) -> str | None:
    """What identifies a tile across polls.

    Image tiles carry `data-media-id`. Video tiles do not - captured live - so
    the thumbnail URL stands in: it is per-media and unique. Falling back to the
    prompt would be wrong, because the same prompt can be run twice.
    """
    if entry.get("mediaId"):
        return str(entry["mediaId"])
    thumbnail = entry.get("thumbnail")
    if thumbnail:
        return SIZE_SUFFIX.sub("", str(thumbnail))
    return None


async def read_tiles(page: Page) -> list[Tile]:
    """Every tile in the grid, newest first (Flow's own order)."""
    try:
        entries = await page.evaluate(READ_TILES)
    except (PlaywrightError, PlaywrightTimeoutError) as exc:
        logger.debug(f"Could not read the Flow grid: {exc}")
        return []
    tiles: list[Tile] = []
    for entry in entries:
        key = _key(entry)
        if key is None:
            # A tile still rendering its placeholder has no image yet. It is not
            # a result, and keying it on nothing would make every poll see a
            # "new" tile.
            continue
        tiles.append(
            Tile(
                key=key,
                kind=str(entry.get("kind") or "unknown"),
                label=entry.get("label"),
                thumbnail=entry.get("thumbnail"),
            )
        )
    return tiles


async def tile_keys(page: Page) -> set[str]:
    """The grid as a snapshot to diff a later poll against."""
    return {tile.key for tile in await read_tiles(page)}


async def settled_keys(
    page: Page, *, timeout_ms: int = 45_000, gap_seconds: float = 2.5
) -> set[str]:
    """The grid's contents once it has stopped changing.

    A single read is not safe as a baseline. `_open_project` waits for the
    composer, not the grid, and the grid loads lazily - so an instantaneous read
    on a project that already holds media frequently comes back empty. Every
    existing tile then counts as "new", and the very first poll after submitting
    returns somebody's *earlier* generation as this request's result.

    Requires two consecutive identical reads, so at least three passes: an empty
    grid that is merely slow reads empty twice in a row only if it really is.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_ms / 1000
    previous: set[str] | None = None
    stable = 0
    while loop.time() < deadline:
        current = await tile_keys(page)
        if previous is not None and current == previous:
            stable += 1
            if stable >= 2:
                return current
        else:
            stable = 0
        previous = current
        await asyncio.sleep(gap_seconds)
    logger.warning(
        "Flow's grid never settled; using the last reading as the baseline."
    )
    return previous or set()


async def newest_new_tile(page: Page, before: set[str]) -> Tile | None:
    """The most recent tile that was not in `before`, if one has appeared.

    Only tiles *above* the newest known one count. Flow puts a new generation
    at the top, and the grid renders only what is near the viewport - so when
    the new tile pushes everything down, an old tile that was not rendered for
    the baseline comes into view further down and looks new. Taking that one
    returned an old video for an image request.
    """
    for tile in await read_tiles(page):
        if tile.key in before:
            return None
        return tile
    return None


async def tile_for_media(page: Page, media_id: str) -> Tile | None:
    """The tile showing one media item, found by id rather than by position.

    Image tiles are keyed on their media id; a video tile's key is its
    thumbnail URL, `flow-content.google/image/<media_id>`, which carries the
    same id - so one substring match finds either kind.
    """
    for tile in await read_tiles(page):
        if media_id in tile.key:
            return tile
    return None


async def label_for_media(page: Page, media_id: str) -> str | None:
    """Flow's own short title for a media item, when its tile is showing."""
    tile = await tile_for_media(page, media_id)
    return tile.label if tile is not None else None


async def open_tile(page: Page, tile: Tile) -> None:
    """Open *this* tile's detail view, where the full-resolution media is served.

    Never falls back to "the first tile": this runs to fetch a specific
    generation's bytes, and opening a different one would return somebody else's
    clip under this job's id. Failing to find it is the honest outcome.
    """
    fragment = tile.key.rsplit("/", 1)[-1][:40]
    locator = page.locator(f'{TILE}:has(img[src*="{fragment}"])').first
    if not await locator.count():
        raise LookupError(f"Flow's grid no longer shows the tile {fragment!r}.")
    await locator.click()


async def media_url(page: Page, tile: Tile, *, timeout_ms: int = 45_000) -> str | None:
    """The URL the finished media's bytes come from.

    A video's blob is not in the grid at all: opening the tile makes the app
    request a signed CDN URL (`flow-content.google/video/<uuid>?Expires=...`),
    so the request is watched for rather than guessed at. An image is already in
    the grid - its thumbnail URL with the size suffix dropped is the original.
    """
    if not tile.is_video:
        return SIZE_SUFFIX.sub("=s0", tile.thumbnail) if tile.thumbnail else None

    found: asyncio.Future[str] = asyncio.get_running_loop().create_future()

    def on_request(request: Any) -> None:
        if VIDEO_PATH in request.url and not found.done():
            found.set_result(request.url)

    page.on("request", on_request)
    grid_url = page.url
    try:
        await open_tile(page, tile)
        return await asyncio.wait_for(found, timeout=timeout_ms / 1000)
    except LookupError as exc:
        logger.warning(str(exc))
        return None
    except TimeoutError:
        logger.warning("Flow's detail view served no video URL before the deadline.")
        return None
    except (PlaywrightError, PlaywrightTimeoutError) as exc:
        logger.warning(f"Could not open the Flow tile: {exc}")
        return None
    finally:
        page.remove_listener("request", on_request)
        # Opening a tile navigates to its detail view (`…/edit/<id>`), where the
        # grid cannot be read; a caller polling the grid must find it again.
        if page.url != grid_url:
            with contextlib.suppress(PlaywrightError, PlaywrightTimeoutError):
                await page.go_back()
                await asyncio.sleep(2)


async def download(page: Page, url: str, *, timeout_ms: int = 120_000) -> bytes:
    """Fetch media through the page's own session.

    `page.request` rather than an in-page `fetch()`: the app and its asset hosts
    are different origins and Google sends no CORS headers, so an in-page fetch
    fails outright while Playwright's client - which shares the context's cookies
    and is not subject to CORS - succeeds (lesson 91).
    """
    response = await page.request.get(url, timeout=timeout_ms)
    if not response.ok:
        raise RuntimeError(f"Flow returned HTTP {response.status} for the finished media.")
    return await response.body()


async def credits(page: Page) -> int | None:
    """The account's remaining Flow credit balance, or None if it is not shown.

    Behind the tier chip in the header. Best-effort by design: a balance that
    cannot be read must never stop a generation, so every failure here returns
    None rather than raising.
    """
    try:
        button = page.locator(ACCOUNT_BUTTON).first
        if not await button.count():
            return None
        await button.click(timeout=15_000)
        await page.wait_for_timeout(2_500)
        text = ""
        overlay = page.locator(OVERLAY)
        if await overlay.count():
            text = await overlay.first.inner_text()
        found = CREDITS_TEXT.search(text)
        return int(found.group(1).replace(",", "")) if found else None
    except (PlaywrightError, PlaywrightTimeoutError) as exc:
        logger.debug(f"Could not read the Flow credit balance: {exc}")
        return None
    finally:
        # Leave the page as it was found: an open overlay swallows clicks, and
        # this runs on a page that may be about to compose a prompt.
        with_close = page.locator(CLOSE_OVERLAY).first
        try:
            if await with_close.count():
                await with_close.click(timeout=5_000)
            else:
                await page.keyboard.press("Escape")
        except (PlaywrightError, PlaywrightTimeoutError):
            pass


async def resolve_project(page: Page, home_url: str, *, timeout_ms: int = 60_000) -> str | None:
    """A project of this account's own for the wrapper to work in.

    A **new** one, not the most recent existing one, and that is deliberate. A
    project that has been used in agent mode loses its agent-mode chip entirely,
    and with the chip goes the settings panel - so such a project can never be
    told what kind of output to produce, and the account is stuck. A fresh
    project always has the chip, which can then be switched off. It also keeps
    the wrapper's generations out of the user's own projects, and leaves the
    "a tile that was not here before" check with far less to look at.

    Falls back to the newest existing project when one cannot be created, since a
    possibly-awkward project beats no project at all.
    """
    try:
        await page.goto(home_url, wait_until="commit", timeout=timeout_ms)
        await page.wait_for_timeout(6_000)
    except (PlaywrightError, PlaywrightTimeoutError) as exc:
        logger.warning(f"Could not open Flow's home page: {exc}")
        return None

    created = await _create_project(page, timeout_ms=timeout_ms)
    if created:
        return created

    logger.warning("Could not create a Flow project; falling back to the newest one.")
    try:
        await page.goto(home_url, wait_until="commit", timeout=timeout_ms)
        await page.wait_for_selector(PROJECT_LINK, timeout=timeout_ms)
    except (PlaywrightError, PlaywrightTimeoutError):
        return None
    href = await page.locator(PROJECT_LINK).first.get_attribute("href")
    if not href:
        return None
    return href if href.startswith("http") else f"https://flow.google.com{href}"


async def _create_project(page: Page, *, timeout_ms: int) -> str | None:
    try:
        button = page.locator(NEW_PROJECT).first
        if not await button.count():
            return None
        await button.click(timeout=timeout_ms)
        await page.wait_for_url(re.compile(r"/project/"), timeout=timeout_ms)
        await page.wait_for_selector(COMPOSER, timeout=timeout_ms)
        return page.url.split("?")[0]
    except (PlaywrightError, PlaywrightTimeoutError) as exc:
        logger.warning(f"Could not create a Flow project: {exc}")
        return None


async def read_settings(page: Page) -> dict[str, dict[str, Any]]:
    """What the composer's settings panel is offering right now.

    Returns `{control: {"options": [...], "selected": ...}}`, read from the live
    panel rather than a hardcoded list, because the set genuinely varies: Image
    mode offers five aspect ratios and no duration or resolution at all, Video
    offers two ratios plus clip lengths, and a different service tier may offer
    something else again.
    """
    try:
        groups = await page.evaluate(READ_GROUPS)
    except (PlaywrightError, PlaywrightTimeoutError) as exc:
        logger.debug(f"Could not read Flow's settings panel: {exc}")
        return {}

    found: dict[str, dict[str, Any]] = {}
    for group in groups:
        labels = [str(option["label"]) for option in group]
        name = next(
            (
                control
                for control, members in GROUP_KINDS
                if members.intersection(labels)
            ),
            None,
        )
        if name is None or name in found:
            continue
        found[name] = {
            "options": labels,
            "selected": next(
                (str(o["label"]) for o in group if o.get("checked")), None
            ),
        }
    return found


async def open_settings(page: Page, trigger: str, *, timeout_ms: int = 30_000) -> bool:
    """Open the settings panel, reporting whether it actually opened."""
    try:
        button = page.locator(trigger).first
        await button.wait_for(state="visible", timeout=timeout_ms)
        await button.click(timeout=timeout_ms)
        await asyncio.sleep(2)
        return True
    except (PlaywrightError, PlaywrightTimeoutError) as exc:
        logger.debug(f"Could not open Flow's settings panel: {exc}")
        return False
