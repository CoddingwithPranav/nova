"""Business Suite's Results screen, read as text (the figures no longer come through a captured query)."""

from wrappers.facebook.client import compact_number, results_value


def test_compact_numbers():
    assert compact_number("2.7K") == 2700
    assert compact_number("1,107") == 1107
    assert compact_number("12M") == 12_000_000
    assert compact_number("0") == 0
    assert compact_number("Export") is None


def test_results_values_from_the_screen():
    # The lines as the live screen gave them on 2026-10-18 (LittleFeast).
    lines = ["Views", "\u200b", "Export", "2.7K", "100%", "Sep 20Sep 25", "Views", "Viewers", "\u200b", "Export", "2.2K", "100%",
             "Content interactions", "\u200b", "Export", "24", "100%", "Link clicks", "\u200b", "Export", "0%", "Follows", "\u200b", "Export", "1", "100%"]
    assert results_value(lines, "Views") == 2700
    assert results_value(lines, "Viewers") == 2200
    assert results_value(lines, "Content interactions") == 24
    assert results_value(lines, "Link clicks") == 0
    assert results_value(lines, "Follows") == 1
    assert results_value(lines, "Visits") is None
