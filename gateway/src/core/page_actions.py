"""Acting on a page a person would use, when Playwright's own action stalls.

Learned driving YouTube Studio (2026-10-07) and shared with every wrapper that
works a creator dashboard through its UI - Studio, Meta Business Suite:

* **A click can hang.** Playwright waits for an element to be "stable" before
  a click, and a dashboard whose preview or backdrop keeps animating never is;
  even a forced click sat at "performing click action" in a window the
  compositor had stopped painting. `click` falls back to the element's own
  `click()` - and focuses it, or typing afterwards lands in the last field.
* **Some controls ignore a bare click event.** Polymer menu items, checkboxes
  and toolbar buttons fire on a *tap* (press, release). `choose_item` tries a
  real click, the press-release sequence, then the keyboard, and stops at the
  first one whose effect `took()` sees - never trusting that a click landed.
* **A hover can hang too**, and a row's action buttons exist only under the
  pointer; `hover` dispatches the pointer events in the page when the move
  stalls.
* **Evidence beats guessing.** `evidence` saves a screenshot and the
  accessibility tree, with the full Playwright call log, under `debug/`.

Headless is the production mode and the reliable one: a headful window that
is hidden or on a locked screen stops painting, and every wait on "stable"
then fails.
"""

from __future__ import annotations

import asyncio
import contextlib
import re
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from core.nova_browser import Error as PlaywrightError
from core.nova_browser import TimeoutError as PlaywrightTimeoutError

TAP_JS = """(el) => {
    const r = el.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, composed: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 0 };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        const E = type.startsWith('pointer') ? PointerEvent : MouseEvent;
        el.dispatchEvent(new E(type, at));
    }
}"""


async def scroll(locator: Any, *, timeout: float = 8_000) -> None:
    """Bring an element on screen without Playwright's "stable" wait."""
    with contextlib.suppress(PlaywrightError, TimeoutError):
        await asyncio.wait_for(
            locator.evaluate("(el) => el.scrollIntoView({block: 'center', inline: 'nearest'})"), timeout / 1000
        )


async def click(locator: Any, *, timeout: float = 5_000) -> None:
    """Click, falling back to the element's own (focused) click()."""
    await scroll(locator, timeout=timeout)
    try:
        await locator.click(timeout=timeout)
    except PlaywrightTimeoutError:
        await asyncio.wait_for(locator.evaluate("(el) => { el.focus && el.focus(); el.click(); }"), 15)


async def choose_item(page: Any, item: Any, took: Callable[[], Awaitable[bool]], *, key: str = "Enter") -> None:
    """Activate a control the ways a person can, until `took()` says it did."""

    async def keyboard() -> None:
        await item.evaluate("(el) => el.focus()")
        await page.keyboard.press(key)

    attempts = (
        lambda: item.click(force=True, timeout=5000),
        lambda: item.evaluate(TAP_JS),
        keyboard,
    )
    for attempt in attempts:
        with contextlib.suppress(PlaywrightError, TimeoutError):
            await asyncio.wait_for(attempt(), 8)
        await page.wait_for_timeout(1500)
        if await took():
            return
    raise ValueError("the control did nothing, however it was activated")


async def hover(page: Any, locator: Any) -> None:
    """Put the pointer on an element; dispatch the hover events if the move stalls."""
    try:
        box = await locator.bounding_box(timeout=5000)
        if box is None:
            raise ValueError("the element has no box on screen to point at")
        await asyncio.wait_for(page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=4), 8)
    except (TimeoutError, PlaywrightError, ValueError):
        with contextlib.suppress(PlaywrightError, TimeoutError):
            await asyncio.wait_for(
                locator.evaluate(
                    "(el) => ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']"
                    ".forEach((t) => el.dispatchEvent(new MouseEvent(t, { bubbles: true })))"
                ),
                8,
            )
    await page.wait_for_timeout(500)


async def set_checked(locator: Any, want: bool) -> None:
    """Tick or untick a checkbox (native or ARIA), and prove it."""
    await scroll(locator)
    if await locator.is_checked() == want:
        return

    async def took() -> bool:
        return await locator.is_checked() == want

    await choose_item(locator.page, locator, took, key="Space")


async def replace_text(page: Any, box: Any, text: str, *, verify: bool = True) -> None:
    """Replace a text field's whole contents, as a paste over a selection.

    The field's own contents are selected and replaced in one insert - one
    input event, as a paste - then one keystroke typed and taken back, since
    some editors mark themselves changed only on a real key event.
    """
    await click(box)
    await box.evaluate(
        """(el, text) => {
            el.focus();
            if ('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
                el.select();
            } else {
                const range = document.createRange();
                range.selectNodeContents(el);
                const selection = window.getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
            }
            if (!document.execCommand('insertText', false, text)) {
                if ('value' in el) el.value = text; else el.textContent = text;
                el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
            }
        }""",
        text,
    )
    await page.keyboard.press("End")
    await page.keyboard.type(" ")
    await page.keyboard.press("Backspace")
    await page.wait_for_timeout(300)
    if verify:
        written = (await box.evaluate("(el) => ('value' in el && el.value !== undefined ? el.value : el.innerText)") or "").strip()
        if written != text.strip():
            raise ValueError(f"the field holds {len(written)} characters, not the {len(text.strip())} written")


async def evidence(page: Any, folder: Path, prefix: str, step: str, detail: str | None = None) -> list[str]:
    """A screenshot and the accessibility tree (with the call log), for a failed step."""
    folder.mkdir(parents=True, exist_ok=True)
    stamp = f"{prefix}-{int(time.time())}-{re.sub(r'[^a-z0-9]+', '-', step.lower())}"
    saved: list[str] = []
    with contextlib.suppress(Exception):
        await page.screenshot(path=str(folder / f"{stamp}.png"))
        saved.append(f"/files/{folder.name}/{stamp}.png")
    with contextlib.suppress(Exception):
        tree = await page.locator("body").aria_snapshot(timeout=5000)
        (folder / f"{stamp}.aria.txt").write_text(f"{page.url}\n\n{detail or ''}\n\n{tree}")
        saved.append(f"/files/{folder.name}/{stamp}.aria.txt")
    return saved
