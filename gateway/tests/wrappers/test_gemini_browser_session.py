from pathlib import Path

import pytest

from core.firefox import FirefoxCookies
from wrappers.gemini import browser_session


def test_maps_google_cookies_onto_the_gemini_session(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        browser_session,
        "load_cookies",
        lambda domain, required: FirefoxCookies(
            values={"__Secure-1PSID": "psid", "__Secure-1PSIDTS": "psidts"},
            profile_path=Path("/p/cookies.sqlite"),
        ),
    )

    session = browser_session.load_gemini_cookies()

    assert session is not None
    assert (session.secure_1psid, session.secure_1psidts) == ("psid", "psidts")
    assert session.source == "firefox:/p"


def test_returns_none_without_a_signed_in_profile(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(browser_session, "load_cookies", lambda domain, required: None)

    assert browser_session.load_gemini_cookies() is None
