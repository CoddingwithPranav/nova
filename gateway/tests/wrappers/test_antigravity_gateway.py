"""The Antigravity gateway's promises: one account at a time, one refresh per 401, cooldowns."""

import asyncio
import json
from pathlib import Path

import pytest
from antigravity_fakes import (
    Clock,
    FakeOAuth,
    ScriptedSender,
    make_response,
    sse,
    text_frame,
)

from wrappers.antigravity import codec
from wrappers.antigravity.accounts import AccountStore
from wrappers.antigravity.credentials import Credential
from wrappers.antigravity.errors import (
    AccountAccessError,
    AccountAuthenticationError,
    AccountCooldownError,
    AccountRequestTimeoutError,
    UnsupportedReasoningEffortError,
)
from wrappers.antigravity.gateway import Gateway
from wrappers.antigravity.oauth import Exchange
from wrappers.antigravity.project import ProjectResolver

LOAD = {"loadCodeAssist": (200, {"cloudaicompanionProject": {"id": "managed-1"}, "currentTier": {"id": "free-tier"}})}


async def stored(tmp_path: Path, clock: Clock, *emails: str) -> tuple[AccountStore, list[Credential]]:
    store = AccountStore(tmp_path, now=clock)
    credentials = []
    for index, email in enumerate(emails or ("a@example.com",)):
        clock.now += 1
        account_id = await store.add_exchange(Exchange(f"refresh-{index}|proj-{index}", "x", 0, email, None, f"proj-{index}"))
        account = store.get(account_id)
        credentials.append(Credential(key=account.id, account_id=account.id, refresh=account.packed_refresh()))
    return store, credentials


def build(store: AccountStore, sender: ScriptedSender, clock: Clock, oauth: FakeOAuth | None = None, **options) -> Gateway:
    oauth = oauth or FakeOAuth()
    return Gateway(
        store, oauth=oauth, sender=sender, now=clock, sleep=clock.sleep,
        projects=ProjectResolver(sender, now=clock, sleep=clock.sleep), **options,
    )


def request(model: str = "antigravity-gemini-3.8-flash", **extra) -> dict:
    return {"model": model, "messages": [{"role": "user", "content": "hi"}], **extra}


async def complete(gateway: Gateway, body: dict, credential: Credential) -> dict:
    payload = codec.to_gemini_request(body)
    result = await gateway.chat(body, credential, payload)
    frames, _ = codec.parse_sse(await result.response.text() + "\n\n")
    return codec.frames_to_completion(frames, "id", body["model"], 0)


async def test_the_envelope_is_the_clis(tmp_path: Path) -> None:
    clock = Clock()
    store, (cred,) = await stored(tmp_path, clock)
    sender = ScriptedSender(LOAD)
    gateway = build(store, sender, clock)

    completion = await complete(gateway, request(user="conv-1", web_search=True), cred)

    assert completion["choices"][0]["message"]["content"] == "PONG"
    (call,) = sender.generate_calls()
    assert call["url"] == "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse"
    assert call["headers"]["Authorization"] == "Bearer access-1"
    assert call["headers"]["User-Agent"].startswith("antigravity/cli/1.1.24 (aidev_client; os_type=")
    envelope = call["body"]
    assert envelope["project"] == "managed-1"
    assert envelope["model"] == "gemini-3.8-flash-medium"
    assert envelope["userAgent"] == "antigravity" and envelope["requestType"] == "agent"
    assert envelope["requestId"].startswith("agent/")
    inner = envelope["request"]
    assert list(inner) == ["contents", "tools", "labels", "generationConfig", "sessionId"]
    assert inner["tools"] == [{"google_search": {}}]
    assert inner["generationConfig"]["thinkingConfig"] == {"includeThoughts": True, "thinkingBudget": 4000}
    assert inner["labels"]["model_enum"] == "MODEL_PLACEHOLDER_M319"
    assert inner["sessionId"] == "3374490103907130236"
    # The managed project was folded back into the stored account.
    assert store.get(cred.account_id).managed_project_id == "managed-1"


async def test_reasoning_effort_sets_a_level_or_is_refused(tmp_path: Path) -> None:
    clock = Clock()
    store, (cred,) = await stored(tmp_path, clock)
    sender = ScriptedSender(LOAD)
    gateway = build(store, sender, clock)

    await complete(gateway, request(reasoning_effort="high"), cred)
    config = sender.generate_calls()[0]["body"]["request"]["generationConfig"]["thinkingConfig"]
    assert config == {"includeThoughts": True, "thinkingLevel": "high"}
    with pytest.raises(UnsupportedReasoningEffortError):
        await complete(gateway, request("antigravity-claude-opus-4-6-thinking", reasoning_effort="high"), cred)


async def test_claude_gets_its_own_shape(tmp_path: Path) -> None:
    clock = Clock()
    store, (cred,) = await stored(tmp_path, clock)
    sender = ScriptedSender(LOAD)
    gateway = build(store, sender, clock)

    await complete(gateway, request("antigravity-claude-opus-4-6-thinking"), cred)
    inner = sender.generate_calls()[0]["body"]["request"]
    assert inner["generationConfig"]["thinkingConfig"] == {"include_thoughts": True, "thinking_budget": 1024}
    assert inner["generationConfig"]["maxOutputTokens"] == 32_000
    assert inner["toolConfig"] == {"functionCallingConfig": {"mode": "VALIDATED"}}
    assert inner["labels"]["used_claude"] == "true"


async def test_a_404_falls_through_to_the_production_endpoint(tmp_path: Path) -> None:
    clock = Clock()
    store, (cred,) = await stored(tmp_path, clock)
    sender = ScriptedSender({**LOAD, "daily-cloudcode-pa.googleapis.com/v1internal:streamGenerate": (404, "nope")})
    gateway = build(store, sender, clock)

    completion = await complete(gateway, request(), cred)

    assert completion["choices"][0]["message"]["content"] == "PONG"
    urls = [call["url"].split("/v1internal")[0] for call in sender.generate_calls()]
    assert urls == ["https://daily-cloudcode-pa.googleapis.com", "https://cloudcode-pa.googleapis.com"]


async def test_a_401_buys_exactly_one_refresh_and_resend(tmp_path: Path) -> None:
    clock = Clock()
    store, (cred,) = await stored(tmp_path, clock)
    seen = 0

    async def flaky(record: dict):
        nonlocal seen
        seen += 1
        if seen == 1:
            return 401, "expired"
        return 200, sse(text_frame("fresh", finish="STOP"))

    sender = ScriptedSender({**LOAD, "streamGenerateContent": flaky})
    oauth = FakeOAuth()
    gateway = build(store, sender, clock, oauth)

    completion = await complete(gateway, request(), cred)

    assert completion["choices"][0]["message"]["content"] == "fresh"
    assert oauth.refreshes == ["refresh-0", "refresh-0"]
    bearers = [call["headers"]["Authorization"] for call in sender.generate_calls()]
    assert bearers == ["Bearer access-1", "Bearer access-2"]


async def test_a_dead_refresh_token_says_so(tmp_path: Path) -> None:
    clock = Clock()
    store, (cred,) = await stored(tmp_path, clock)
    gateway = build(store, ScriptedSender(LOAD), clock, FakeOAuth(fail=True))

    with pytest.raises(AccountAuthenticationError):
        await complete(gateway, request(), cred)


async def test_accounts_are_serialised_but_independent(tmp_path: Path) -> None:
    clock = Clock()
    store, (one, two) = await stored(tmp_path, clock, "one@example.com", "two@example.com")
    gate = asyncio.Event()
    started: list[str] = []

    async def slow(record: dict):
        started.append(record["headers"]["Authorization"])
        await gate.wait()
        return 200, sse(text_frame("ok", finish="STOP"))

    sender = ScriptedSender({**LOAD, "streamGenerateContent": slow})
    gateway = build(store, sender, clock, min_interval=0)

    first = asyncio.create_task(complete(gateway, request(), one))
    second_same = asyncio.create_task(complete(gateway, request(), one))
    other = asyncio.create_task(complete(gateway, request(), two))
    for _ in range(50):
        await asyncio.sleep(0)
    # Account one is in flight once; account two ran alongside it.
    assert len(started) == 2
    gate.set()
    await asyncio.gather(first, second_same, other)
    assert len(started) == 3


async def test_a_429_parks_only_that_account(tmp_path: Path) -> None:
    clock = Clock()
    store, (one, two) = await stored(tmp_path, clock, "one@example.com", "two@example.com")
    sender = ScriptedSender({**LOAD, "streamGenerateContent": (429, {"error": {"message": "slow down"}}, {"Retry-After": "30"})})
    gateway = build(store, sender, clock)
    payload = codec.to_gemini_request(request())

    result = await gateway.chat(request(), one, payload)
    assert result.response.status == 429
    result.response.close()
    with pytest.raises(AccountCooldownError) as excinfo:
        await gateway.chat(request(), one, payload)
    assert 29 <= excinfo.value.retry_after <= 30
    assert gateway.cooldown_until(one.key) is not None
    # The other account is untouched, and time heals the first.
    assert (await gateway.chat(request(), two, payload)).response.status == 429
    clock.now += 31
    assert gateway.cooldown_until(one.key) is None


async def test_a_stalled_body_times_out_and_frees_the_queue(tmp_path: Path) -> None:
    clock = Clock()
    store, (cred,) = await stored(tmp_path, clock)

    async def stall():
        yield b"data: " + json.dumps({"response": text_frame("par")}).encode() + b"\n\n"
        await asyncio.sleep(10)

    async def stalled(record: dict):
        response = make_response(200, b"")
        response._body = stall()
        return response

    sender = ScriptedSender({**LOAD, "streamGenerateContent": stalled})
    gateway = build(store, sender, clock, request_timeout=0.05, min_interval=0)
    # The deadline is measured by the real clock inside wait_for, so use it here.
    import time

    gateway._now = time.time
    gateway.projects._now = time.time

    result = await gateway.chat(request(), cred, codec.to_gemini_request(request()))
    with pytest.raises(AccountRequestTimeoutError):
        async for _ in result.response.aiter_bytes():
            pass
    # Released: the next call on the same account is not blocked.
    sender.answers.pop("streamGenerateContent")
    completion = await asyncio.wait_for(complete(gateway, request(), cred), 2)
    assert completion["choices"][0]["message"]["content"] == "PONG"


async def test_quota_is_read_and_403_means_no_access(tmp_path: Path) -> None:
    clock = Clock()
    store, (cred,) = await stored(tmp_path, clock)
    summary = {"groups": [{"displayName": "Gemini", "buckets": [{"bucketId": "gemini-flash", "remainingFraction": 0.5}]}]}
    sender = ScriptedSender({**LOAD, "retrieveUserQuotaSummary": (200, summary)})
    gateway = build(store, sender, clock)

    quota = await gateway.quota(cred)
    assert quota["summary"] == summary and quota["project"] == "managed-1"
    quota_calls = [r for r in sender.requests if "retrieveUserQuotaSummary" in r["url"]]
    assert quota_calls[0]["body"] == {"project": "managed-1"}

    await gateway.ensure_available(cred)
    await gateway.ensure_available(cred)
    assert len([r for r in sender.requests if "retrieveUserQuotaSummary" in r["url"]]) == 2

    sender.answers["retrieveUserQuotaSummary"] = (403, "forbidden")
    gateway._available_until.clear()
    with pytest.raises(AccountAccessError):
        await gateway.ensure_available(cred)


async def test_a_caller_token_is_used_as_is_and_refreshed_when_it_can_be(tmp_path: Path) -> None:
    clock = Clock()
    store = AccountStore(tmp_path, now=clock)
    sender = ScriptedSender(LOAD)
    oauth = FakeOAuth()
    gateway = build(store, sender, clock, oauth)
    bare = Credential(key="tok_abc", account_id=None, access="caller-access", access_expires=clock.now + 3000)

    await complete(gateway, request(), bare)
    assert sender.generate_calls()[0]["headers"]["Authorization"] == "Bearer caller-access"
    assert oauth.refreshes == []

    with_refresh = Credential(key="tok_def", account_id=None, refresh="their-refresh|")
    await complete(gateway, request(), with_refresh)
    assert oauth.refreshes == ["their-refresh"]
    assert sender.generate_calls()[1]["headers"]["Authorization"] == "Bearer access-1"
    assert store.list() == []
