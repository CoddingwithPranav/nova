"""An account's email comes from one HTTP call on its cookies, cached beside the profile."""

import json
import time
from pathlib import Path

import httpx
import pytest

from core import identity

GOOGLE = [{"name": "SAPISID", "value": "s", "domain": ".google.com"}, {"name": "__Secure-1PSID", "value": "p", "domain": ".google.com"}]


def test_google_email_is_read_off_list_accounts(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict = {}

    def fake_post(url, headers, content, timeout):
        seen.update(url=url, cookie=headers["Cookie"])
        return httpx.Response(200, text='["gaia.l.a.r",[["pranav mishra","pranav@gmail.com","https://lh3.googleusercontent.com/x",1,1,0,null,0,"1234",0,1,0]]]')

    monkeypatch.setattr(identity.httpx, "post", fake_post)
    assert identity.google_email_from_cookies(GOOGLE) == "pranav@gmail.com"
    assert seen["url"].startswith("https://accounts.google.com/ListAccounts")
    assert "SAPISID=s" in seen["cookie"] and "__Secure-1PSID=p" in seen["cookie"]


def test_a_signed_out_jar_answers_no_email(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(identity.httpx, "post", lambda *a, **k: httpx.Response(200, text='["gaia.l.a.r",[]]'))
    assert identity.google_email_from_cookies(GOOGLE) is None
    assert identity.google_email_from_cookies([]) is None


def test_network_failures_are_not_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(*a, **k):
        raise httpx.ConnectError("no route")

    monkeypatch.setattr(identity.httpx, "post", boom)
    assert identity.google_email_from_cookies(GOOGLE) is None


def test_chatgpt_email_comes_from_the_session_json(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(identity.httpx, "get", lambda *a, **k: httpx.Response(200, json={"user": {"email": "me@example.com", "name": "Me"}}))
    assert identity.chatgpt_email_from_cookies([{"name": "x", "value": "y", "domain": "chatgpt.com"}]) == "me@example.com"
    monkeypatch.setattr(identity.httpx, "get", lambda *a, **k: httpx.Response(200, json={}))
    assert identity.chatgpt_email_from_cookies([{"name": "x", "value": "y", "domain": "chatgpt.com"}]) is None


def test_resolve_email_caches_and_does_not_hammer_a_failed_lookup(tmp_path: Path) -> None:
    calls = []

    def lookup(cookies):
        calls.append(1)
        return None

    assert identity.resolve_email(tmp_path, provider="google", cookies=GOOGLE, lookup=lookup) is None
    assert identity.resolve_email(tmp_path, provider="google", cookies=GOOGLE, lookup=lookup) is None
    assert len(calls) == 1, "a failed lookup is remembered for a while"

    # A later success is cached and served without a call.
    (tmp_path / identity.IDENTITY_NAME).write_text(json.dumps({"googleEmail": "a@b.com"}))
    assert identity.resolve_email(tmp_path, provider="google", cookies=GOOGLE, lookup=lookup) == "a@b.com"
    assert len(calls) == 1

    # An expired failure is retried.
    (tmp_path / identity.IDENTITY_NAME).write_text(json.dumps({"googleCheckedAt": str(int(time.time()) - 7 * 3600)}))
    identity.resolve_email(tmp_path, provider="google", cookies=GOOGLE, lookup=lambda c: "c@d.com")
    assert identity.read_identity(tmp_path)["googleEmail"] == "c@d.com"


def test_providers_cache_separately(tmp_path: Path) -> None:
    identity.resolve_email(tmp_path, provider="google", cookies=GOOGLE, lookup=lambda c: "g@gmail.com")
    identity.resolve_email(tmp_path, provider="chatgpt", cookies=GOOGLE, lookup=lambda c: "c@openai.com")
    data = identity.read_identity(tmp_path)
    assert data["googleEmail"] == "g@gmail.com" and data["chatgptEmail"] == "c@openai.com"
