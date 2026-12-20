from wrappers.facebook.client import caption_matches


def test_a_dropped_space_after_a_devanagari_conjunct_still_matches():
    typed = "जब आलू मैकेनिक ने अपने नाश्ते के पाव से ठीक कर दिया ऑटो रिक्शा"
    read_back = "जबआलू मैकेनिक ने अपने नाश्ते के पाव से ठीक कर दिया ऑटो रिक्श"
    assert caption_matches(read_back, typed)


def test_a_missing_or_different_caption_does_not():
    assert not caption_matches("", "A hamster fixes the kettle")
    assert not caption_matches("A hamster breaks the kettle", "A hamster fixes the kettle")


def test_line_breaks_and_spacing_are_not_compared():
    assert caption_matches("Line one\nLine  two #tag", "Line one Line two #tag")


def test_a_category_with_a_slash_makes_a_valid_selector_pattern():
    import re

    from wrappers.facebook.client import selector_safe

    pattern = selector_safe("Musician/band")
    assert "\\/" in pattern
    assert re.fullmatch(pattern, "Musician/band")


def test_a_navigation_cancelled_by_facebook_own_redirect_is_asked_again():
    import asyncio
    from unittest.mock import AsyncMock

    from core.nova_browser import Error as PlaywrightError

    from wrappers.facebook.client import FacebookSuiteClient

    page = AsyncMock()
    page.goto.side_effect = [PlaywrightError("Page.goto: NS_BINDING_ABORTED"), None]
    asyncio.run(FacebookSuiteClient._goto(page, "https://business.facebook.com/latest/reels_composer"))
    assert page.goto.await_count == 2
