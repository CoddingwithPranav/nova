"""A ChatGPT start that meets a Cloudflare challenge stops early and says so."""

import time
from pathlib import Path

import pytest

from core.nova_browser import TimeoutError as NovaTimeoutError
from wrappers.chatgpt import client as chatgpt


class ChallengePage:
    url = "https://chatgpt.com/"

    async def wait_for_selector(self, _selector, timeout=None):
        raise NovaTimeoutError("no composer")

    async def title(self):
        return "Just a moment..."

    def locator(self, _marker):
        class Missing:
            async def count(self):
                return 0
        return Missing()


async def test_an_uncleared_challenge_ends_the_start_within_its_grace(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(chatgpt, "CHALLENGE_GRACE", 0.2)
    monkeypatch.setattr(chatgpt, "COMPOSER_POLL_MS", 10)
    client = chatgpt.ChatGptClient.__new__(chatgpt.ChatGptClient)
    client.timeout_ms = 300_000  # the request timeout it used to wait out

    started = time.monotonic()
    with pytest.raises(chatgpt.BrowserUnavailableError, match="Fix challenge"):
        await client._await_composer(ChallengePage())
    assert time.monotonic() - started < 5


async def test_a_composer_that_appears_returns(monkeypatch: pytest.MonkeyPatch) -> None:
    class Ready(ChallengePage):
        async def wait_for_selector(self, _selector, timeout=None):
            return object()

    client = chatgpt.ChatGptClient.__new__(chatgpt.ChatGptClient)
    client.timeout_ms = 300_000
    await client._await_composer(Ready())
