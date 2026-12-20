"""Test-wide safety net: never let the suite open the developer's real browser.

`core.firefox.warmup` launches the user's Firefox when a session has gone
stale, which is exactly the sort of side effect tests must not have. Auto-open is
switched off for every test, and `subprocess.Popen` inside the module is replaced
with something that fails loudly, so a test that means to exercise the launch path
has to opt in by monkeypatching it itself.

`warmup.subprocess` is the stdlib module, so that replacement is process-wide - it
stopped Playwright starting its own driver, not just Firefox. A test that launches
a browser on purpose marks itself `@pytest.mark.browser` and is left alone; it is
then responsible for opening nothing but its own throwaway profile.
"""

import pytest

from core.firefox import profiles, warmup
from gateway import main as gateway


@pytest.fixture(autouse=True)
def no_real_browser(
    monkeypatch: pytest.MonkeyPatch, request: pytest.FixtureRequest
) -> None:
    monkeypatch.setenv(warmup.AUTO_OPEN_ENV, "0")
    # The shared Google cookie cache holds the developer's live sessions; a test
    # must neither read them nor overwrite one.
    monkeypatch.setenv(
        "GEMINI_COOKIE_PATH", str(request.getfixturevalue("tmp_path") / "google-cache")
    )
    monkeypatch.setenv("GOOGLE_SESSION_KEEPALIVE", "0")
    # The gateway otherwise starts every browser-backed wrapper in the background
    # the moment a TestClient enters its lifespan.
    monkeypatch.setenv(gateway.WARM_UP_ON_STARTUP_ENV, "0")
    # Nor may the keep-alive loop start (and so launch) every chat wrapper, and
    # conversation history goes to a throwaway database, never var/chat.sqlite.
    monkeypatch.setenv("KEEPALIVE_INTERVAL", "0")
    monkeypatch.setenv(
        "CHAT_DB_PATH", str(request.getfixturevalue("tmp_path") / "chat.sqlite")
    )
    warmup.reset_cooldown()

    def refuse(*args: object, **kwargs: object) -> None:
        raise AssertionError(
            f"A test tried to launch a real browser: {args!r}. Monkeypatch "
            "core.firefox.warmup.subprocess.Popen in the test instead."
        )

    if "browser" in request.keywords:
        # Opted in: this test drives a browser it launches and closes itself.
        return

    monkeypatch.setattr(warmup.subprocess, "Popen", refuse)


@pytest.fixture(autouse=True)
def no_real_firefox_profiles(monkeypatch: pytest.MonkeyPatch) -> None:
    """Never let the suite read the developer's own Firefox profiles.

    Account discovery walks `FIREFOX_ROOTS` looking for signed-in sessions, so on
    a machine that has them a test asserting "no session, therefore 503" quietly
    finds three real accounts and passes 200 instead. The suite has to describe
    the code, not this laptop.

    A test that wants profiles builds them under `tmp_path` and points
    `FIREFOX_ROOTS` at that, which several already do.
    """
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", ())
    monkeypatch.delenv(profiles.PROFILE_ROOTS_ENV, raising=False)


@pytest.fixture(autouse=True)
def no_real_google(monkeypatch: pytest.MonkeyPatch) -> None:
    """Never ask the real Google whether a test jar is signed in.

    `google_session.login_state` is one POST to accounts.google.com; a test
    that wants an answer patches it where it is used (`admin_routes`). Unknown
    (None) is what an unreachable Google gives, and every caller keeps the
    jar's word on it.
    """
    from core import google_session
    from gateway.admin import routes as admin_routes

    async def unknown(_cookie_file: object) -> None:
        return None

    monkeypatch.setattr(google_session, "login_state", unknown)
    monkeypatch.setattr(admin_routes, "login_state", unknown)
