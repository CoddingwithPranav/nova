"""Flow's release announcement is closed; a dialog about the account is not.

The markup is written from the 2026-11-07 failure screenshot ("Introducing
Omni 1.2!" … View all changelogs / Get started over the composer), not captured
from Flow — refresh it from `/admin/nova/*` when the next announcement ships.
"""

from __future__ import annotations

import tempfile

import pytest

from core.nova_browser import launch_persistent_context
from wrappers.flow.client import ANNOUNCEMENT_DISMISS, MARK_ANNOUNCEMENT_DISMISS

pytestmark = [pytest.mark.browser, pytest.mark.slow]

ANNOUNCEMENT = """
<div role="dialog"><h2>Introducing Omni 1.2!</h2>
<p>Today we're launching Omni 1.2 in Flow. Pricing: a new per-second pricing.</p>
<button>View all changelogs</button><button>Get started</button></div>
"""
FLAGGED = """
<div role="dialog"><h2>We noticed some unusual activity</h2>
<p>Introducing a short pause on this account.</p><button>Got it</button></div>
"""


async def _mark(html: str) -> tuple[str | None, int, str]:
    context = await launch_persistent_context(tempfile.mkdtemp(), share="flow-announcement-test")
    try:
        page = context.pages[0]
        await page.set_content(f"<html><body>{html}</body></html>")
        said = await page.evaluate(MARK_ANNOUNCEMENT_DISMISS)
        marked = page.locator(ANNOUNCEMENT_DISMISS)
        return said, await marked.count(), (await marked.first.inner_text()) if await marked.count() else ""
    finally:
        await context.close()


async def test_the_release_announcement_is_marked_on_its_get_started_button() -> None:
    said, count, label = await _mark(ANNOUNCEMENT)
    assert said and "Introducing Omni 1.2" in said
    assert (count, label) == (1, "Get started")


async def test_a_dialog_about_the_account_is_never_marked() -> None:
    assert await _mark(FLAGGED) == (None, 0, "")
