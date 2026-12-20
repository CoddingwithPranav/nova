"""A crashed start must not put Firefox's Safe Mode dialog in front of a sign-in (nova, 2026-10-18)."""

from pathlib import Path

from core.firefox.crash_state import clear_crash_state


def test_crashed_starts_are_forgotten_and_the_prompt_switched_off(tmp_path: Path) -> None:
    (tmp_path / "prefs.js").write_text(
        'user_pref("browser.startup.page", 1);\nuser_pref("toolkit.startup.recent_crashes", 4);\nuser_pref("x", 2);\n'
    )
    (tmp_path / "user.js").write_text('user_pref("app.update.enabled", false);')
    clear_crash_state(tmp_path)
    prefs = (tmp_path / "prefs.js").read_text()
    assert "recent_crashes" not in prefs and 'user_pref("x", 2);' in prefs
    user = (tmp_path / "user.js").read_text()
    assert user.endswith('user_pref("toolkit.startup.max_resumed_crashes", -1);\n')
    assert 'user_pref("app.update.enabled", false);\n' in user
    # Twice is the same as once.
    clear_crash_state(tmp_path)
    assert (tmp_path / "user.js").read_text().count("max_resumed_crashes") == 1


def test_a_missing_profile_is_left_alone(tmp_path: Path) -> None:
    clear_crash_state(tmp_path / "nope")
    clear_crash_state(None)
    assert not (tmp_path / "nope").exists()


def test_a_playwright_profile_gets_its_count_reset_but_no_user_js(tmp_path: Path) -> None:
    (tmp_path / "prefs.js").write_text('user_pref("toolkit.startup.recent_crashes", 2);\n')
    clear_crash_state(tmp_path, switch_prompt_off=False)
    assert "recent_crashes" not in (tmp_path / "prefs.js").read_text()
    assert not (tmp_path / "user.js").exists()
