"""Pure pieces of the Antigravity wrapper: oauth state, accounts, models, transforms, codec, transport."""

import gzip
import json
from pathlib import Path

import pytest
from antigravity_fakes import text_frame

from wrappers.antigravity import codec, transport
from wrappers.antigravity.accounts import AccountStore, account_id
from wrappers.antigravity.errors import (
    InvalidImageError,
    UnsupportedReasoningEffortError,
)
from wrappers.antigravity.models import public_models, resolve
from wrappers.antigravity.oauth import (
    Exchange,
    authorize,
    decode_state,
    format_refresh,
    parse_refresh,
)
from wrappers.antigravity.session import SessionStore, fnv1a64_signed, request_metadata
from wrappers.antigravity.transforms import (
    apply_claude_transforms,
    normalize_gemini_tools,
    to_gemini_schema,
)

# -- oauth -------------------------------------------------------------------------------------


def test_authorize_carries_the_pkce_verifier_inside_state() -> None:
    auth = authorize("proj-1")
    verifier, project = decode_state(auth.state)
    assert verifier == auth.verifier and project == "proj-1"
    assert "code_challenge_method=S256" in auth.url
    assert "redirect_uri=http%3A%2F%2Flocalhost%3A51121%2Foauth-callback" in auth.url
    assert "access_type=offline" in auth.url and "prompt=consent" in auth.url


def test_packed_refresh_round_trips() -> None:
    parts = parse_refresh("tok|proj|managed")
    assert (parts.refresh_token, parts.project_id, parts.managed_project_id) == ("tok", "proj", "managed")
    assert format_refresh(parts) == "tok|proj|managed"
    assert format_refresh(parse_refresh("tok")) == "tok|"
    assert parse_refresh(None).refresh_token == ""


# -- accounts ----------------------------------------------------------------------------------


async def test_accounts_dedupe_by_email_keep_ids_and_write_0600(tmp_path: Path) -> None:
    store = AccountStore(tmp_path, now=lambda: 1_700_000_000.0)
    exchange = Exchange("r1|p1", "a", 0, "Person@Example.com", "Person", "p1")
    first = await store.add_exchange(exchange)
    again = await store.add_exchange(Exchange("r2|p1", "a", 0, "person@example.com", None, "p1"))
    other = await store.add_exchange(Exchange("r3|", "a", 0, "other@example.com", None, ""))

    assert first == again == account_id("Person@Example.com", 1_700_000_000.0)
    listed = store.list()
    assert [a["email"] for a in listed] == ["person@example.com", "other@example.com"]
    assert listed[0]["is_default"] is True and listed[1]["is_default"] is False
    assert store.get(first).refresh_token == "r2"
    assert oct(store.path.stat().st_mode & 0o777) == "0o600"
    raw = json.loads(store.path.read_text())
    assert raw["version"] == 4 and raw["accounts"][0]["refreshToken"] == "r2"

    await store.update(other, is_default=True)
    assert store.get_selected().id == other
    await store.update(other, enabled=False)
    with pytest.raises(Exception, match="disabled"):
        store.get_selected(other)
    await store.remove(other)
    assert [a["id"] for a in store.list()] == [first]

    reopened = AccountStore(tmp_path)
    assert reopened.get_selected().id == first


# -- models ------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("requested", "actual", "level", "budget"),
    [
        ("antigravity-gemini-3.8-flash", "gemini-3.8-flash-medium", None, 4000),
        ("antigravity-gemini-3.8-flash-high", "gemini-3.8-flash-high", None, -1),
        ("antigravity-gemini-3.5-flash", "gemini-3.5-flash-low", None, 4000),
        ("gemini-3.5-flash-high", "gemini-3-flash-agent", None, 10000),
        ("gemini-3.5-flash-low", "gemini-3.5-flash-extra-low", None, 1000),
        ("antigravity-gemini-3.1-pro", "gemini-3.1-pro-low", None, 1001),
        ("antigravity-gemini-3.1-pro-high", "gemini-pro-agent", None, 10001),
        ("antigravity-claude-sonnet-4-6-thinking", "claude-sonnet-4-6", None, 1024),
        ("antigravity-claude-opus-4-6-thinking", "claude-opus-4-6-thinking", None, 1024),
        ("antigravity-gemini-3.1-flash-image", "gemini-3.1-flash-image", None, None),
        ("antigravity-gpt-oss-120b-medium", "gpt-oss-120b-medium", None, 8192),
        ("gpt-oss-120b", "gpt-oss-120b-medium", None, 8192),
    ],
)
def test_models_resolve_to_the_wire_ids(requested: str, actual: str, level: str | None, budget: int | None) -> None:
    resolved = resolve(requested)
    assert (resolved.actual_model, resolved.thinking_level, resolved.thinking_budget) == (actual, level, budget)


def test_reasoning_effort_overrides_thinking_or_is_refused() -> None:
    high = resolve("antigravity-gemini-3.8-flash", "high")
    assert high.thinking_level == "high" and high.thinking_budget is None
    assert resolve("antigravity-claude-opus-4-6-thinking", "medium").thinking_budget == 1024
    with pytest.raises(UnsupportedReasoningEffortError):
        resolve("antigravity-claude-opus-4-6-thinking", "high")
    cards = {card["id"]: card for card in public_models()}
    assert len(cards) == 9
    assert cards["antigravity-claude-opus-4-6-thinking"]["reasoning_efforts"] == ["medium"]
    assert cards["antigravity-gemini-3.5-flash"]["reasoning_efforts"] == ["low", "medium", "high"]
    assert cards["antigravity-gemini-3.1-flash-image"]["reasoning_efforts"] == []


# -- transforms ---------------------------------------------------------------------------------


def test_gemini_schema_is_cleaned_for_protobuf_validation() -> None:
    cleaned = to_gemini_schema(
        {
            "type": "object",
            "$schema": "x",
            "additionalProperties": False,
            "properties": {"tags": {"type": "array"}, "n": {"type": "integer", "minimum": 1}},
            "required": ["tags", "ghost"],
        }
    )
    assert cleaned == {
        "type": "OBJECT",
        "properties": {"tags": {"type": "ARRAY", "items": {"type": "STRING"}}, "n": {"type": "INTEGER", "minimum": 1}},
        "required": ["tags"],
    }
    hinted = to_gemini_schema({"type": "string", "maxLength": 5}, move_numeric_constraints=True)
    assert hinted == {"type": "STRING", "description": "maxLength: 5"}


def test_tools_normalise_per_family() -> None:
    gemini = {"tools": [{"function": {"name": "f", "parameters": {"type": "object", "properties": {}}}}, {"google_search": {}}]}
    normalize_gemini_tools(gemini)
    assert gemini["tools"] == [
        {"functionDeclarations": [{"name": "f", "description": "", "parameters": {"type": "OBJECT", "properties": {}}}]},
        {"google_search": {}},
    ]
    claude = {
        "contents": [],
        "generationConfig": {"maxOutputTokens": 100},
        "tools": [{"functionDeclarations": [{"name": "weird name!", "parameters": {"type": "object"}}]}],
    }
    apply_claude_transforms(claude, model="claude-opus-4-6-thinking", thinking_budget=1024)
    assert claude["toolConfig"] == {"functionCallingConfig": {"mode": "VALIDATED"}}
    assert claude["generationConfig"]["thinkingConfig"] == {"include_thoughts": True, "thinking_budget": 1024}
    assert claude["generationConfig"]["maxOutputTokens"] == 32_000
    declaration = claude["tools"][0]["functionDeclarations"][0]
    assert declaration["name"] == "weird_name_"
    assert declaration["parameters"]["properties"] == {"_placeholder": {"type": "boolean", "description": "Placeholder. Always pass true."}}
    assert "Interleaved thinking" in claude["systemInstruction"]["parts"][0]["text"]


# -- session metadata -----------------------------------------------------------------------------


def test_request_metadata_matches_the_cli() -> None:
    assert fnv1a64_signed("upfront-antigravity-server") == "3374490103907130236"
    store = SessionStore(now=lambda: 1_700_000_000.0)
    session, timestamp = store.begin("conv")
    again, later = store.begin("conv")
    assert again is session and later == timestamp + 1
    metadata = request_metadata(session, {"contents": [{"parts": [{"text": "a"}, {"text": "b"}]}]}, "claude-sonnet-4-6", timestamp)
    assert metadata["requestId"] == f"agent/{session.conversation_id}/{timestamp}/{session.trajectory_id}/3"
    assert metadata["labels"] == {
        "last_step_index": "2",
        "model_enum": "MODEL_PLACEHOLDER_M35",
        "trajectory_id": session.trajectory_id,
        "used_claude": "true",
        "used_claude_conservative": "true",
        "used_non_gemini_model": "true",
    }


# -- codec ------------------------------------------------------------------------------------------


def test_openai_request_becomes_a_gemini_payload() -> None:
    payload = codec.to_gemini_request(
        {
            "messages": [
                {"role": "system", "content": "Be terse."},
                {"role": "user", "content": [{"type": "text", "text": "look"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}]},
                {"role": "assistant", "content": None, "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "f", "arguments": '{"x": 1}'}}]},
                {"role": "tool", "tool_call_id": "call_1", "name": "f", "content": '{"ok": true}'},
            ],
            "temperature": 0.2,
            "max_tokens": 50,
            "web_search": False,
            "tools": [{"type": "function", "function": {"name": "f", "parameters": {"type": "object", "properties": {"x": {"type": "number"}}}}}],
            "tool_choice": "required",
        }
    )
    assert payload["systemInstruction"] == {"parts": [{"text": "Be terse."}]}
    assert payload["contents"][0]["parts"][1] == {"inlineData": {"mimeType": "image/png", "data": "AAAA"}}
    assert payload["contents"][1] == {"role": "model", "parts": [{"functionCall": {"name": "f", "args": {"x": 1}, "id": "call_1"}}]}
    assert payload["contents"][2]["parts"][0]["functionResponse"] == {"name": "f", "response": {"ok": True}, "id": "call_1"}
    assert payload["generationConfig"] == {"temperature": 0.2, "maxOutputTokens": 50}
    assert payload["tools"][0]["functionDeclarations"][0]["parameters"]["properties"]["x"] == {"type": "NUMBER"}
    assert payload["toolConfig"] == {"functionCallingConfig": {"mode": "ANY"}}

    searched = codec.to_gemini_request({"messages": [{"role": "user", "content": "hi"}], "web_search": True})
    assert searched["tools"] == [{"google_search": {}}]
    with pytest.raises(InvalidImageError):
        codec.to_gemini_request({"messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "https://x/y.png"}}]}]})


def test_frames_become_completions_and_chunks() -> None:
    frames, remainder = codec.parse_sse(
        "data: " + json.dumps({"response": text_frame("Hel")}) + "\n\n"
        "data: " + json.dumps({"response": {"candidates": [{"index": 0, "content": {"parts": [{"text": "thinking", "thought": True}, {"text": "lo"}]}, "finishReason": "STOP"}], "usageMetadata": {"promptTokenCount": 2, "candidatesTokenCount": 3, "totalTokenCount": 5}}}) + "\n\n"
        "data: {\"partial\": tr"
    )
    assert remainder.startswith("data: {")
    completion = codec.frames_to_completion(frames, "chatcmpl-1", "m", 1)
    assert completion["choices"][0]["message"] == {"role": "assistant", "content": "Hello"}
    assert completion["choices"][0]["finish_reason"] == "stop"
    assert completion["usage"] == {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}
    chunk = codec.frame_to_chunk(
        {"candidates": [{"content": {"parts": [{"functionCall": {"name": "f", "args": {"a": 1}}}]}, "finishReason": "STOP"}]}, "id", "m", 1
    )
    call = chunk["choices"][0]["delta"]["tool_calls"][0]
    assert call["function"] == {"name": "f", "arguments": '{"a": 1}'} and call["id"].startswith("call_")
    assert chunk["choices"][0]["finish_reason"] == "tool_calls"
    assert codec.finish_reason("MAX_TOKENS") == "length" and codec.finish_reason("SAFETY") == "content_filter"


def test_response_images_are_saved_and_linked(tmp_path: Path) -> None:
    import base64

    png = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    saved: list[bytes] = []

    def save(data: bytes, extension: str) -> str:
        saved.append(data)
        return f"/files/pic{extension}"

    sink = codec.ImageSink(save)
    frame = {"candidates": [{"content": {"parts": [{"inlineData": {"mimeType": "image/png", "data": base64.b64encode(png).decode()}}]}, "finishReason": "STOP"}]}
    completion = codec.frames_to_completion([frame], "id", "m", 1, images=sink)
    assert saved == [png]
    assert completion["images"] == [{"url": "/files/pic.png", "mime_type": "image/png", "revised_prompt": None}]
    assert "![image](/files/pic.png)" in completion["choices"][0]["message"]["content"]


# -- transport -------------------------------------------------------------------------------------


def test_the_request_is_serialised_like_the_cli() -> None:
    body = b'{"a":1}'
    url = "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse"
    raw = transport.serialize_request(url, {"Authorization": "Bearer t", "User-Agent": "ua"}, body)
    head, _, payload = raw.partition(b"\r\n\r\n")
    assert head.split(b"\r\n") == [
        b"POST /v1internal:streamGenerateContent?alt=sse HTTP/1.1",
        b"Host: daily-cloudcode-pa.googleapis.com",
        b"User-Agent: ua",
        b"Transfer-Encoding: chunked",
        b"Authorization: Bearer t",
        b"Content-Type: application/json",
        b"Accept-Encoding: gzip",
    ]
    assert payload == b'7\r\n{"a":1}\r\n0\r\n\r\n'
    plain = transport.serialize_request("https://h/v1internal:loadCodeAssist", {}, body)
    assert b"Content-Length: 7\r\n" in plain and b"Transfer-Encoding" not in plain
    assert plain.endswith(body)


async def test_the_response_parser_handles_chunked_and_gzip() -> None:
    import asyncio

    head = transport.parse_head(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip")
    assert head.status == 200 and head.chunked and head.gzip and "content-length" not in head.headers
    compressed = gzip.compress(b"data: hello\n\n")
    reader = asyncio.StreamReader()
    reader.feed_data(f"{len(compressed):x}\r\n".encode() + compressed + b"\r\n0\r\n\r\n")
    reader.feed_eof()
    chunks = [chunk async for chunk in transport._body(reader, head, idle=1)]
    assert b"".join(chunks) == b"data: hello\n\n"
    with pytest.raises(transport.TransportError):
        transport.parse_head(b"garbage")
