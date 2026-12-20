"""The Frames and Ingredients selectors, against Flow's own captured markup.

The fixtures are the composer's ingredient bar and asset picker as Flow served
them on 2026-10-02 (captured with the probe script the Nova dev tool replaced). Each selector the
client drives them with is checked in a real (headless) browser, so a Flow
redesign shows up here as a failing fixture refresh rather than as a clip
generated quietly without its picture.
"""

from __future__ import annotations

import tempfile
from pathlib import Path

import pytest
from core.nova_browser import launch_persistent_context

from wrappers.flow.client import (
    ASSET_PICKER_ITEM,
    DETAIL_ADD_TO_PROMPT,
    EMPTY_CHIP,
    FRAME_SLOT,
    INGREDIENT_CHIP,
    RETRY_FAILED_TILE,
)

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "flow_composer"

pytestmark = [pytest.mark.browser, pytest.mark.slow]


async def _counts(fixture: str, checks: dict[str, str]) -> dict[str, int]:
    html = (FIXTURES / fixture).read_text()
    context = await launch_persistent_context(tempfile.mkdtemp(), share="flow-dom-test")
    try:
        page = context.pages[0]
        await page.set_content(f"<html><body>{html}</body></html>")
        return {name: await page.locator(selector).count() for name, selector in checks.items()}
    finally:
        await context.close()


async def test_frames_mode_has_a_start_and_an_end_slot_each_with_its_own_empty_chip() -> None:
    counts = await _counts(
        "frames_empty.html",
        {"slots": FRAME_SLOT, "start": f"{FRAME_SLOT} >> nth=0 >> {EMPTY_CHIP}", "end": f"{FRAME_SLOT} >> nth=1 >> {EMPTY_CHIP}"},
    )
    assert counts == {"slots": 2, "start": 1, "end": 1}


async def test_a_filled_slot_loses_its_empty_chip_and_the_other_keeps_its_own() -> None:
    # Start filled, End still empty: the End slot is found by its place, not as
    # "the first empty chip" — which would be End here but Start for a request
    # that names only a last frame.
    counts = await _counts(
        "frames_start_filled.html",
        {"start": f"{FRAME_SLOT} >> nth=0 >> {EMPTY_CHIP}", "end": f"{FRAME_SLOT} >> nth=1 >> {EMPTY_CHIP}"},
    )
    assert counts == {"start": 0, "end": 1}
    both = await _counts("frames_both_filled.html", {"empty": EMPTY_CHIP, "slots": FRAME_SLOT})
    assert both == {"empty": 0, "slots": 2}


async def test_three_ingredients_are_three_chips_and_no_frame_slots() -> None:
    counts = await _counts("ingredients_three.html", {"chips": INGREDIENT_CHIP, "slots": FRAME_SLOT})
    assert counts == {"chips": 3, "slots": 0}


async def test_the_picker_lists_uploads_by_name_and_offers_add_to_prompt() -> None:
    counts = await _counts(
        "ingredient_picker.html",
        {
            "rows": ASSET_PICKER_ITEM,
            "ref2": f'{ASSET_PICKER_ITEM}:has-text("probe-ref-2.png")',
            "add": DETAIL_ADD_TO_PROMPT,
        },
    )
    # Two probe runs uploaded each picture twice, and the picker lists both:
    # a name is not unique in a project, which is why every upload the
    # gateway makes is `source_<uuid>` and is looked up by that name.
    assert counts == {"rows": 6, "ref2": 2, "add": 1}


async def test_the_failed_tiles_retry_button_is_found_by_its_icon() -> None:
    # The operator's fix for "unusual activity", seen in the UI: press the
    # tile's retry and it renders a few seconds later. The button has no label
    # but its icon, so the selector `_retry_failed_tile` uses is pinned here.
    counts = await _counts("failed_unusual_activity.html", {"retry": RETRY_FAILED_TILE})
    assert counts == {"retry": 1}


async def test_the_model_menu_lists_omni_and_each_veo_by_name() -> None:
    # An account whose own menu lists "Omni 1.1 Flash" was once reported as not
    # offering it — the panel had drawn its toggles before its model dropdown.
    from wrappers.flow.client import MODEL_OPTION

    counts = await _counts(
        "model_menu.html",
        {
            "options": MODEL_OPTION,
            "omni": f'{MODEL_OPTION}:has-text("Omni 1.1 Flash")',
            "veo-fast": f'{MODEL_OPTION}:has-text("Veo 3.1 - Fast")',
        },
    )
    assert counts == {"options": 4, "omni": 1, "veo-fast": 1}
