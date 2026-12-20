"""Telling a signed-out TikTok Ads profile from a changed page."""

from typing import Any

import pytest

from wrappers.tiktok_ads.client import has_ads_session, looks_signed_out

# Captured from nova on 2026-10-17: /create with an expired session renders
# the marketing page in place, with no redirect to a login URL.
LANDING = """Create original TikTok content in minutes
Powered by AI, Symphony Creative Studio uses TikTok trend intelligence and insights to create high-performing content.
Get started
Less work. More content.
Log in with your TikTok for Business account or simply create one to get started.
Get started"""


class Context:
    def __init__(self, cookies: list[dict[str, Any]]) -> None:
        self._cookies = cookies

    async def cookies(self, _url: str) -> list[dict[str, Any]]:
        return self._cookies


def test_the_landing_page_reads_as_signed_out() -> None:
    assert looks_signed_out(LANDING)
    assert not looks_signed_out("Text to video\nDescribe your video")


@pytest.mark.asyncio
async def test_an_expired_login_cookie_is_no_session() -> None:
    expired = Context([{"name": "sessionid_ads", "expires": 1_000.0}])
    assert not await has_ads_session(expired, now=2_000.0)


@pytest.mark.asyncio
async def test_a_live_or_session_only_login_cookie_is_a_session() -> None:
    assert await has_ads_session(Context([{"name": "sid_tt_ads", "expires": 3_000.0}]), now=2_000.0)
    assert await has_ads_session(Context([{"name": "sessionid_ads", "expires": -1}]), now=2_000.0)


@pytest.mark.asyncio
async def test_other_tiktok_cookies_are_not_a_login() -> None:
    assert not await has_ads_session(Context([{"name": "ttwid", "expires": -1}]), now=2_000.0)


def _client(tmp_path: Any) -> Any:
    from core.accounts import Account
    from wrappers.tiktok_ads.client import TikTokAdsClient

    account = Account(id="p1", label="firefox", cookie_file=tmp_path / "cookies.sqlite", profile_dir=tmp_path / "runtime")
    return TikTokAdsClient(output_dir=tmp_path / "out", account=account)


def test_a_never_started_profile_with_no_live_login_is_signed_out(tmp_path: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    import wrappers.tiktok_ads.client as module

    monkeypatch.setattr(module, "cookies_for", lambda *_: [{"name": "ttwid"}])
    state = _client(tmp_path).state()
    assert state["ready"] is False and state["signed_out"] is True
    assert "sign in again" in state["detail"]


def test_a_never_started_profile_with_a_live_login_reads_ready(tmp_path: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    import wrappers.tiktok_ads.client as module

    monkeypatch.setattr(module, "cookies_for", lambda *_: [{"name": "sessionid_ads"}])
    state = _client(tmp_path).state()
    assert state["ready"] is True and state["signed_out"] is False
