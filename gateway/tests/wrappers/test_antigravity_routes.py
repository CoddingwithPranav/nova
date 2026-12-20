"""The Antigravity wrapper app, end to end with a scripted upstream."""

import base64
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from antigravity_fakes import Clock, FakeOAuth, ScriptedSender, sse, text_frame

from wrappers.antigravity.accounts import AccountStore
from wrappers.antigravity.config import Settings
from wrappers.antigravity.gateway import Gateway
from wrappers.antigravity.main import create_app
from wrappers.antigravity.oauth import Exchange
from wrappers.antigravity.project import ProjectResolver

KEY = "test-key"
LOAD = {
    "loadCodeAssist": (200, {"cloudaicompanionProject": {"id": "managed-1"}}),
    "retrieveUserQuotaSummary": (200, {"groups": []}),
}
PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(32))
PNG_DATA_URL = "data:image/png;base64," + base64.b64encode(PNG).decode()


@asynccontextmanager
async def wrapper(
    tmp_path: Path, *, answers: dict | None = None, accounts: int = 1, oauth: FakeOAuth | None = None,
    key: str | None = KEY, login_port: int = 0,
) -> AsyncIterator[tuple[httpx.AsyncClient, ScriptedSender, AccountStore]]:
    clock = Clock()
    settings = Settings(
        _env_file=None, WRAPPER_API_KEY=key, ANTIGRAVITY_DATA_DIR=tmp_path / "data",
        ANTIGRAVITY_OUTPUT_DIR=tmp_path / "out", ANTIGRAVITY_REMOTION_DIR=tmp_path / "server",
        ANTIGRAVITY_ACCOUNT_MIN_INTERVAL_SECONDS=0,
    )
    store = AccountStore(settings.data_dir, now=clock)
    for index in range(accounts):
        clock.now += 1
        await store.add_exchange(Exchange(f"refresh-{index}|", "x", 0, f"user{index}@example.com", None, ""))
    sender = ScriptedSender({**LOAD, **(answers or {})})
    oauth = oauth or FakeOAuth()
    gateway = Gateway(
        store, oauth=oauth, sender=sender, now=clock, sleep=clock.sleep, min_interval=0,
        projects=ProjectResolver(sender, now=clock, sleep=clock.sleep),
    )
    app = create_app(settings, gateway=gateway, accounts=store, oauth=oauth, login_port=login_port or 51999)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        headers = {"X-Api-Key": key} if key else {}
        async with httpx.AsyncClient(transport=transport, base_url="http://antigravity", headers=headers, timeout=10) as client:
            yield client, sender, store


def chat(content: Any = "hi", **extra: Any) -> dict[str, Any]:
    return {"model": "antigravity-gemini-3.5-flash", "messages": [{"role": "user", "content": content}], **extra}


def events(text: str) -> list[Any]:
    payloads = []
    for block in text.split("\n\n"):
        for line in block.split("\n"):
            if line.startswith("data:"):
                data = line[5:].strip()
                payloads.append(data if data == "[DONE]" else json.loads(data))
    return payloads


# -- health, models, auth --------------------------------------------------------------------------


async def test_health_and_models_and_the_api_key(tmp_path: Path) -> None:
    async with wrapper(tmp_path) as (client, _sender, _store):
        health = (await client.get("/health")).json()
        models = await client.get("/v1/models")
        denied = await client.get("/v1/models", headers={"X-Api-Key": "wrong"})

    assert health["ready"] is True and health["accounts"] == 1
    assert models.status_code == 200 and len(models.json()["data"]) == 9
    assert {m["id"] for m in models.json()["data"]} >= {"antigravity-claude-opus-4-6-thinking", "antigravity-gpt-oss-120b-medium"}
    assert denied.status_code == 401


async def test_signing_in_through_the_loopback_listener(tmp_path: Path) -> None:
    async with wrapper(tmp_path, accounts=0, login_port=51998) as (client, _sender, store):
        started = await client.post("/auth/login", json={})
        assert started.status_code == 202
        login = started.json()
        assert login["status"] == "pending" and "accounts.google.com" in login["authorization_url"]
        state = httpx.URL(login["authorization_url"]).params["state"]

        # Google redirects the browser to the fixed loopback port.
        async with httpx.AsyncClient(timeout=5) as browser:
            page = await browser.get(f"http://127.0.0.1:51998/oauth-callback?code=abc&state={state}")
        assert page.status_code == 200 and "Connected" in page.text

        done = (await client.get(f"/auth/login/{login['id']}")).json()
        listed = (await client.get("/v1/accounts")).json()["data"]
        replay = await client.post("/auth/callback", json={"callback_url": f"http://localhost:51998/oauth-callback?code=abc&state={state}"})

    assert done["status"] == "success" and done["email"] == "person@example.com"
    assert [a["email"] for a in listed] == ["person@example.com"] and listed[0]["is_default"]
    assert store.get(done["account_id"]).project_id == "managed-1"
    assert replay.status_code == 404


async def test_signing_in_by_pasting_the_redirect_url(tmp_path: Path) -> None:
    async with wrapper(tmp_path, accounts=0) as (client, _sender, _store):
        login = (await client.post("/auth/login", json={})).json()
        state = httpx.URL(login["authorization_url"]).params["state"]
        finished = await client.post(
            "/auth/callback", json={"callback_url": f"http://localhost:51121/oauth-callback?code=xyz&state={state}"}
        )
        unknown = await client.post("/auth/callback", json={"callback_url": "http://localhost:51121/oauth-callback?code=1&state=bogus"})

    assert finished.status_code == 200 and finished.json()["status"] == "success"
    assert unknown.status_code == 404


async def test_accounts_can_be_disabled_defaulted_and_removed(tmp_path: Path) -> None:
    async with wrapper(tmp_path, accounts=2) as (client, _sender, _store):
        first, second = [a["id"] for a in (await client.get("/v1/accounts")).json()["data"]]
        made_default = await client.patch(f"/v1/accounts/{second}", json={"is_default": True})
        disabled = await client.patch(f"/v1/accounts/{first}", json={"enabled": False})
        pinned = await client.post("/v1/chat/completions", json=chat(), headers={"x-antigravity-account-id": first})
        removed = await client.delete(f"/v1/accounts/{first}")
        missing = await client.get(f"/v1/accounts/{first}/readiness")

    assert made_default.json()["is_default"] is True
    assert disabled.json()["enabled"] is False
    assert pinned.status_code == 403 and pinned.json()["code"] == "account_unavailable"
    assert removed.json() == {"id": first, "deleted": True}
    assert missing.status_code in (404, 405)


# -- chat ------------------------------------------------------------------------------------------


async def test_a_completion_answers_in_openai_shape_and_names_the_account(tmp_path: Path) -> None:
    async with wrapper(tmp_path) as (client, sender, store):
        response = await client.post("/v1/chat/completions", json=chat("Say PONG"))

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["object"] == "chat.completion" and body["id"].startswith("chatcmpl-")
    assert body["choices"][0]["message"]["content"] == "PONG"
    assert body["usage"] == {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4}
    assert body["provider"] == "antigravity"
    assert body["effective_model"] == "gemini-3.5-flash-low"
    account = store.get_selected()
    assert body["account"] == account.id
    assert response.headers["x-antigravity-account-id"] == account.id
    assert sender.generate_calls()[0]["body"]["request"]["contents"] == [{"role": "user", "parts": [{"text": "Say PONG"}]}]


async def test_streaming_emits_chunks_and_done(tmp_path: Path) -> None:
    frames = sse(text_frame("Hel"), text_frame("lo", finish="STOP", usage={"promptTokenCount": 1, "candidatesTokenCount": 2, "totalTokenCount": 3}))
    async with wrapper(tmp_path, answers={"streamGenerateContent": (200, frames)}) as (client, _sender, _store):
        response = await client.post("/v1/chat/completions", json=chat(stream=True))

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    payloads = events(response.text)
    assert payloads[-1] == "[DONE]"
    assert "".join(p["choices"][0]["delta"].get("content", "") for p in payloads[:-1]) == "Hello"
    assert payloads[-2]["choices"][0]["finish_reason"] == "stop" and payloads[-2]["usage"]["total_tokens"] == 3


async def test_a_caller_token_needs_no_stored_account(tmp_path: Path) -> None:
    async with wrapper(tmp_path, accounts=0) as (client, sender, _store):
        without = await client.post("/v1/chat/completions", json=chat())
        with_token = await client.post("/v1/chat/completions", json=chat(), headers={"x-antigravity-access-token": "ya29.caller"})

    assert without.status_code == 401 and without.json()["code"] == "signed_out"
    assert with_token.status_code == 200
    assert sender.generate_calls()[0]["headers"]["Authorization"] == "Bearer ya29.caller"
    assert with_token.headers["x-antigravity-account-id"].startswith("tok_")


async def test_bad_requests_are_refused_before_the_upstream(tmp_path: Path) -> None:
    tools = [{"type": "function", "function": {"name": "f", "parameters": {"type": "object", "properties": {}}}}]
    async with wrapper(tmp_path) as (client, sender, _store):
        combined = await client.post("/v1/chat/completions", json=chat(web_search=True, tools=tools))
        effort = await client.post("/v1/chat/completions", json=chat(model="antigravity-claude-opus-4-6-thinking", reasoning_effort="low"))
        image = await client.post("/v1/chat/completions", json=chat([{"type": "image_url", "image_url": {"url": "/files/../secret.png"}}]))

    assert combined.status_code == 400 and combined.json()["code"] == "invalid_tool_combination"
    assert effort.status_code == 400 and effort.json()["code"] == "unsupported_reasoning_effort"
    assert image.status_code == 400 and image.json()["code"] == "invalid_image"
    assert sender.generate_calls() == []


async def test_upstream_errors_come_through_with_their_words(tmp_path: Path) -> None:
    answers = {"streamGenerateContent": (503, {"error": {"message": "model overloaded"}})}
    async with wrapper(tmp_path, answers=answers) as (client, _sender, _store):
        response = await client.post("/v1/chat/completions", json=chat())

    assert response.status_code == 503
    assert response.json()["code"] == "antigravity_503" and "model overloaded" in response.json()["detail"]


async def test_a_dead_account_reads_as_signed_out(tmp_path: Path) -> None:
    async with wrapper(tmp_path, oauth=FakeOAuth(fail=True)) as (client, _sender, _store):
        response = await client.post("/v1/chat/completions", json=chat())

    assert response.status_code == 401 and response.json()["code"] == "signed_out"


async def test_attachments_are_uploaded_and_sent_inline(tmp_path: Path) -> None:
    async with wrapper(tmp_path) as (client, sender, _store):
        uploaded = await client.post("/v1/media", json={"name": "pic.png", "data_url": PNG_DATA_URL})
        spoofed = await client.post("/v1/media", json={"name": "x", "data_url": "data:image/jpeg;base64," + base64.b64encode(PNG).decode()})
        junk = await client.post("/v1/media", json={"name": "x", "data_url": "data:image/png;base64,aGVsbG8="})
        url = uploaded.json()["url"]
        served = await client.get(url)
        by_id = await client.get(f"/v1/media/{uploaded.json()['id']}")
        completion = await client.post(
            "/v1/chat/completions",
            json=chat([{"type": "text", "text": "what is this"}, {"type": "image_url", "image_url": {"url": url}}]),
        )

    assert uploaded.status_code == 201 and url.startswith("/files/media/")
    assert spoofed.status_code == 400 and junk.status_code == 400
    assert served.status_code == 200 and served.content == PNG
    assert by_id.status_code == 200
    assert completion.status_code == 200
    parts = sender.generate_calls()[0]["body"]["request"]["contents"][0]["parts"]
    assert parts[0] == {"text": "what is this"}
    assert parts[1]["inlineData"] == {"mimeType": "image/png", "data": base64.b64encode(PNG).decode()}


async def test_remote_images_refuse_private_hosts(tmp_path: Path) -> None:
    async with wrapper(tmp_path) as (client, _sender, _store):
        loopback = await client.post("/v1/media/remote", json={"url": "http://127.0.0.1:8000/x.png"})
        scheme = await client.post("/v1/media/remote", json={"url": "ftp://example.com/x.png"})
        creds = await client.post("/v1/media/remote", json={"url": "https://user:pw@example.com/x.png"})

    assert loopback.status_code == 400 and "public address" in loopback.json()["detail"]
    assert scheme.status_code == 400 and creds.status_code == 400


async def test_generated_images_are_saved_and_reported(tmp_path: Path) -> None:
    frame = {"candidates": [{"index": 0, "content": {"parts": [{"inlineData": {"mimeType": "image/png", "data": base64.b64encode(PNG).decode()}}]}, "finishReason": "STOP"}]}
    async with wrapper(tmp_path, answers={"streamGenerateContent": (200, sse(frame))}) as (client, _sender, _store):
        response = await client.post("/v1/chat/completions", json=chat(model="antigravity-gemini-3.1-flash-image"))
        image_url = response.json()["images"][0]["url"]
        served = await client.get(image_url)

    assert response.status_code == 200
    assert image_url.startswith("/files/") and served.content == PNG
    assert image_url in response.json()["choices"][0]["message"]["content"]


# -- conversations -----------------------------------------------------------------------------------


async def test_a_conversation_keeps_history_pins_the_model_and_regenerates(tmp_path: Path) -> None:
    async with wrapper(tmp_path) as (client, sender, _store):
        created = await client.post("/v1/conversations", json={"model": "antigravity-gemini-3.5-flash"})
        conversation_id = created.json()["id"]
        first = await client.post(f"/v1/conversations/{conversation_id}/messages", json={"content": "name a bird"})
        second = await client.post(f"/v1/conversations/{conversation_id}/messages", json={"content": "another", "web_search": True})
        stored = (await client.get(f"/v1/conversations/{conversation_id}")).json()
        pinned = await client.patch(f"/v1/conversations/{conversation_id}", json={"model": "antigravity-gemini-3.8-flash"})
        renamed = await client.patch(f"/v1/conversations/{conversation_id}", json={"title": "birds"})
        regenerated = await client.post(f"/v1/conversations/{conversation_id}/regenerate", json={})
        after = (await client.get(f"/v1/conversations/{conversation_id}")).json()
        listed = (await client.get("/v1/conversations")).json()["data"]
        deleted = await client.delete(f"/v1/conversations/{conversation_id}")
        gone = await client.get(f"/v1/conversations/{conversation_id}")

    assert created.status_code == 201
    assert first.status_code == 200 and events(first.text)[-1] == "[DONE]"
    assert second.status_code == 200
    assert [m["role"] for m in stored["messages"]] == ["user", "assistant", "user", "assistant"]
    assert stored["title"] == "name a bird"
    # Second turn saw the whole history and the search switch.
    second_call = sender.generate_calls()[1]["body"]["request"]
    assert [c["role"] for c in second_call["contents"]] == ["user", "model", "user"]
    assert second_call["tools"] == [{"google_search": {}}]
    assert second_call["labels"]["trajectory_id"] == sender.generate_calls()[0]["body"]["request"]["labels"]["trajectory_id"]
    assert pinned.status_code == 400
    assert renamed.json()["title"] == "birds"
    assert regenerated.status_code == 200
    assert len(after["messages"]) == 4 and len(sender.generate_calls()) == 3
    assert listed[0]["id"] == conversation_id and listed[0]["message_count"] == 4
    assert deleted.json()["deleted"] is True and gone.status_code == 404


async def test_chat_completions_can_join_a_conversation(tmp_path: Path) -> None:
    async with wrapper(tmp_path) as (client, sender, _store):
        conversation_id = (await client.post("/v1/conversations", json={"model": "antigravity-gemini-3.5-flash"})).json()["id"]
        await client.post("/v1/chat/completions", json=chat("first", conversation_id=conversation_id))
        followup = await client.post(
            "/v1/chat/completions",
            json={**chat("second", conversation_id=conversation_id), "messages": [{"role": "system", "content": "terse"}, {"role": "user", "content": "second"}]},
        )
        stored = (await client.get(f"/v1/conversations/{conversation_id}")).json()

    assert followup.status_code == 200
    assert [m["role"] for m in stored["messages"]] == ["user", "assistant", "user", "assistant"]
    call = sender.generate_calls()[1]["body"]["request"]
    assert call["systemInstruction"] == {"parts": [{"text": "terse"}]}
    assert [p["text"] for c in call["contents"] for p in c["parts"]] == ["first", "PONG", "second"]


async def test_edit_and_resend_truncates_and_tool_results_need_a_matching_call(tmp_path: Path) -> None:
    call_frame = {"candidates": [{"index": 0, "content": {"parts": [{"functionCall": {"name": "f", "args": {"x": 1}, "id": "call_1"}}]}, "finishReason": "STOP"}]}
    tools = [{"type": "function", "function": {"name": "f", "parameters": {"type": "object", "properties": {"x": {"type": "number"}}}}}]
    async with wrapper(tmp_path, answers={"streamGenerateContent": (200, sse(call_frame))}) as (client, sender, _store):
        conversation_id = (await client.post("/v1/conversations", json={"model": "antigravity-gemini-3.5-flash"})).json()["id"]
        turn = await client.post(f"/v1/conversations/{conversation_id}/messages", json={"content": "use f", "tools": tools})
        stored = (await client.get(f"/v1/conversations/{conversation_id}")).json()
        wrong = await client.post(f"/v1/conversations/{conversation_id}/tools/call_9/result", json={"name": "f", "result": {"ok": 1}})
        sender.answers["streamGenerateContent"] = (200, sse(text_frame("done", finish="STOP")))
        right = await client.post(f"/v1/conversations/{conversation_id}/tools/call_1/result", json={"name": "f", "result": {"ok": 1}, "tools": tools})
        twice = await client.post(f"/v1/conversations/{conversation_id}/tools/call_1/result", json={"name": "f", "result": {"ok": 1}})
        after_tool = (await client.get(f"/v1/conversations/{conversation_id}")).json()
        user_id = after_tool["messages"][0]["id"]
        resent = await client.post(f"/v1/conversations/{conversation_id}/messages/{user_id}/resend", json={"content": "use g instead"})
        final = (await client.get(f"/v1/conversations/{conversation_id}")).json()

    assert turn.status_code == 200
    assert stored["messages"][1]["tool_calls"][0]["function"]["name"] == "f"
    assert wrong.status_code == 404
    assert right.status_code == 200
    assert twice.status_code == 400
    assert [m["role"] for m in after_tool["messages"]] == ["user", "assistant", "tool", "assistant"]
    tool_call = sender.generate_calls()[1]["body"]["request"]["contents"][2]["parts"][0]["functionResponse"]
    assert tool_call == {"name": "f", "response": {"ok": 1}, "id": "call_1"}
    assert resent.status_code == 200
    assert [m["role"] for m in final["messages"]] == ["user", "assistant"] and final["messages"][0]["content"] == "use g instead"
    assert final["title"] == "use g instead"

