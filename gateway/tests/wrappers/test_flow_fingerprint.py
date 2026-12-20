"""What Flow's reCAPTCHA sees of the gateway's browser, headless.

Measured 2026-10-02 on the old Playwright Firefox: `navigator.webdriver` true,
no PDF viewer and a window larger than its screen - bot tells that, with
bursts on top, got an account answered "unusual activity" in every mode. Nova
Browser is the stock Firefox and must stay free of all three.
"""

from __future__ import annotations

import tempfile

import pytest

from core.nova_browser import launch_persistent_context
from core.nova_browser.prefs import nova_prefs

pytestmark = [pytest.mark.browser, pytest.mark.slow]

READ = """() => ({
  webdriver: navigator.webdriver,
  plugins: navigator.plugins.length,
  pdfViewer: navigator.pdfViewerEnabled,
  screen: [screen.width, screen.height],
  outer: [window.outerWidth, window.outerHeight],
  inner: [window.innerWidth, window.innerHeight],
})"""


async def test_headless_nova_browser_reads_as_a_persons() -> None:
    context = await launch_persistent_context(tempfile.mkdtemp(), share="fingerprint-test",
                                              viewport={"width": 1600, "height": 900})
    try:
        page = context.pages[0]
        await page.set_content("<p>a page</p>")
        seen = await page.evaluate(READ)
    finally:
        await context.close()

    assert seen["webdriver"] is False
    assert seen["plugins"] > 0 and seen["pdfViewer"] is True
    width, height = seen["screen"]
    assert (width, height) == (1920, 1080)  # a person's screen, not the window's size
    # The window fits its screen, and the page fits its window.
    assert seen["outer"][0] <= width and seen["outer"][1] <= height
    assert seen["inner"][0] <= seen["outer"][0] and seen["inner"][1] <= seen["outer"][1]


def test_one_content_process_per_account_and_no_site_isolation() -> None:
    """Site isolation gave each Flow browser ~7 content processes; six filled 4 GiB."""
    prefs = nova_prefs()
    assert prefs["fission.autostart"] is False
    assert "pdfjs.disabled" not in prefs  # the PDF viewer stays on, as a person's
