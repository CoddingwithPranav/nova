"""OpenAI chat completions <-> Gemini `generateContent` payloads.

Request side: system/developer turns become `systemInstruction`, tool calls and
results become `functionCall` / `functionResponse` parts, `image_url` parts
become `inlineData` (data URLs directly; `/files/...` references and http(s)
links are fetched through `core.media.resolve_image`).

Response side: Antigravity streams SSE frames of `{response: {candidates,
usageMetadata}}`; they become `chat.completion.chunk`s or one `chat.completion`.
Thought parts are dropped. Image parts the image model returns are saved and
reported as `images[]` (and a Markdown link), like the other wrappers do.
"""

import base64
import json
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from core.media import ImageInputError, image_extension

from .errors import InvalidImageError, UpstreamError
from .transforms import to_gemini_schema

DATA_URL = re.compile(r"^data:([^;,]+);base64,(.+)$", re.DOTALL)

# Resolves a non-data image reference into (bytes, extension); injected by the
# app so the codec stays free of paths and HTTP.
ImageResolver = Callable[[str], tuple[bytes, str]]

MIME_BY_EXTENSION = {".png": "image/png", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}


def _inline_image(url: str, resolver: ImageResolver | None) -> dict[str, Any]:
    match = DATA_URL.match(url)
    if match:
        return {"inlineData": {"mimeType": match.group(1), "data": match.group(2)}}
    if resolver is None:
        raise InvalidImageError("Only base64 data URLs are supported for image_url content")
    try:
        data, extension = resolver(url)
    except ImageInputError as exc:
        raise InvalidImageError(str(exc)) from exc
    return {
        "inlineData": {
            "mimeType": MIME_BY_EXTENSION.get(extension, "image/png"),
            "data": base64.b64encode(data).decode(),
        }
    }


def _parts(content: Any, resolver: ImageResolver | None) -> list[dict[str, Any]]:
    if isinstance(content, str):
        return [{"text": content}] if content else []
    if not isinstance(content, list):
        return []
    parts: list[dict[str, Any]] = []
    for part in content:
        if not isinstance(part, dict):
            continue
        if part.get("type") == "text":
            text = part.get("text")
            if isinstance(text, str):
                parts.append({"text": text})
        elif part.get("type") == "image_url":
            url = (part.get("image_url") or {}).get("url") if isinstance(part.get("image_url"), dict) else None
            if isinstance(url, str) and url:
                parts.append(_inline_image(url, resolver))
    return parts


def _arguments(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if not isinstance(value, str):
        return {"value": value}
    try:
        parsed = json.loads(value)
    except ValueError:
        return {"value": value}
    return parsed if isinstance(parsed, dict) else {"value": parsed}


def _tool_response(message: dict[str, Any]) -> dict[str, Any]:
    content = message.get("content")
    response: Any = content
    if isinstance(content, str):
        try:
            response = json.loads(content)
        except ValueError:
            response = content
    body = {
        "name": message.get("name") or message.get("tool_call_id") or "tool",
        "response": response if isinstance(response, dict) else {"result": response},
    }
    if message.get("tool_call_id"):
        body["id"] = message["tool_call_id"]
    return {"functionResponse": body}


def to_gemini_request(request: dict[str, Any], *, resolver: ImageResolver | None = None) -> dict[str, Any]:
    system: list[str] = []
    contents: list[dict[str, Any]] = []
    for message in request.get("messages") or []:
        role = message.get("role")
        if role in ("system", "developer"):
            text = "\n".join(p["text"] for p in _parts(message.get("content"), None) if p.get("text"))
            if text:
                system.append(text)
            continue
        if role == "tool":
            contents.append({"role": "user", "parts": [_tool_response(message)]})
            continue
        parts = _parts(message.get("content"), resolver)
        if role == "assistant":
            for call in message.get("tool_calls") or []:
                function = call.get("function") or {}
                entry: dict[str, Any] = {"name": function.get("name"), "args": _arguments(function.get("arguments"))}
                if call.get("id"):
                    entry["id"] = call["id"]
                parts.append({"functionCall": entry})
        if parts:
            contents.append({"role": "model" if role == "assistant" else "user", "parts": parts})

    generation: dict[str, Any] = {}
    if request.get("temperature") is not None:
        generation["temperature"] = request["temperature"]
    if request.get("top_p") is not None:
        generation["topP"] = request["top_p"]
    if request.get("max_tokens") is not None:
        generation["maxOutputTokens"] = request["max_tokens"]
    stop = request.get("stop")
    if stop is not None:
        generation["stopSequences"] = stop if isinstance(stop, list) else [stop]

    payload: dict[str, Any] = {"contents": contents}
    if system:
        payload["systemInstruction"] = {"parts": [{"text": "\n\n".join(system)}]}
    if generation:
        payload["generationConfig"] = generation
    if request.get("web_search"):
        payload["tools"] = [{"google_search": {}}]
    tools = request.get("tools") or []
    if tools:
        declarations = []
        for tool in tools:
            function = tool.get("function") or {}
            declaration: dict[str, Any] = {"name": function.get("name")}
            if function.get("description"):
                declaration["description"] = function["description"]
            declaration["parameters"] = to_gemini_schema(function.get("parameters") or {"type": "object", "properties": {}})
            declarations.append(declaration)
        payload["tools"] = [*(payload.get("tools") or []), {"functionDeclarations": declarations}]
        choice = request.get("tool_choice")
        if choice:
            mode = "NONE" if choice == "none" else "ANY" if choice == "required" else "AUTO"
            config: dict[str, Any] = {"mode": mode}
            if isinstance(choice, dict) and isinstance(choice.get("function"), dict):
                config["allowedFunctionNames"] = [choice["function"].get("name")]
            payload["toolConfig"] = {"functionCallingConfig": config}
    return payload


# -- responses -------------------------------------------------------------------------


def unwrap_frame(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    response = value.get("response")
    return response if isinstance(response, dict) else value


def parse_sse(text: str) -> tuple[list[dict[str, Any]], str]:
    """(complete frames, remainder) - frames are `\\n\\n`-separated `data:` blocks."""
    normalized = text.replace("\r\n", "\n")
    chunks = normalized.split("\n\n")
    remainder = chunks.pop() if chunks else ""
    frames = []
    for chunk in chunks:
        data = "\n".join(line[5:].lstrip() for line in chunk.split("\n") if line.startswith("data:")).strip()
        if not data or data == "[DONE]":
            continue
        frames.append(unwrap_frame(json.loads(data)))
    return frames, remainder


def finish_reason(value: str | None) -> str | None:
    if not value:
        return None
    if value == "MAX_TOKENS":
        return "length"
    if value in ("SAFETY", "RECITATION", "PROHIBITED_CONTENT"):
        return "content_filter"
    return "stop"


def usage_of(usage: dict[str, Any] | None) -> dict[str, int]:
    usage = usage or {}
    return {
        "prompt_tokens": int(usage.get("promptTokenCount") or 0),
        "completion_tokens": int(usage.get("candidatesTokenCount") or 0),
        "total_tokens": int(usage.get("totalTokenCount") or 0),
    }


def raise_for_frame_error(frame: dict[str, Any]) -> None:
    error = frame.get("error")
    if isinstance(error, dict):
        status = error.get("code") if isinstance(error.get("code"), int) else 502
        raise UpstreamError(status, error.get("message") or error.get("status") or "Antigravity stream error")


@dataclass
class ImageSink:
    """Where response images go: returns the public URL for saved bytes."""

    save: Callable[[bytes, str], str]
    saved: list[dict[str, Any]] = field(default_factory=list)

    def store(self, part: dict[str, Any]) -> dict[str, Any] | None:
        inline = part.get("inlineData")
        if not isinstance(inline, dict) or not isinstance(inline.get("data"), str):
            return None
        try:
            data = base64.b64decode(inline["data"])
        except ValueError:
            return None
        extension = image_extension(data) or ".png"
        url = self.save(data, extension)
        image = {"url": url, "mime_type": inline.get("mimeType") or MIME_BY_EXTENSION.get(extension), "revised_prompt": None}
        self.saved.append(image)
        return image


def _tool_calls(parts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    calls = []
    for part in parts:
        call = part.get("functionCall")
        if not isinstance(call, dict):
            continue
        calls.append(
            {
                "id": call.get("id") or f"call_{uuid.uuid4().hex}",
                "type": "function",
                "function": {"name": call.get("name"), "arguments": json.dumps(call.get("args") or {})},
            }
        )
    return calls


def _text_of(parts: list[dict[str, Any]], images: ImageSink | None) -> tuple[str, bool]:
    """(text, had_text) - image parts become Markdown links when a sink is given."""
    pieces = []
    had_text = False
    for part in parts:
        if part.get("thought"):
            continue
        if isinstance(part.get("text"), str):
            pieces.append(part["text"])
            had_text = True
        elif images is not None and part.get("inlineData"):
            image = images.store(part)
            if image:
                pieces.append(f"\n![image]({image['url']})\n")
                had_text = True
    return "".join(pieces), had_text


def frame_to_chunk(
    frame: dict[str, Any], completion_id: str, model: str, created: int, *, images: ImageSink | None = None
) -> dict[str, Any]:
    choices = []
    for candidate in frame.get("candidates") or []:
        parts = (candidate.get("content") or {}).get("parts") or []
        calls = _tool_calls(parts)
        text, had_text = _text_of(parts, images)
        delta: dict[str, Any] = {}
        if had_text:
            delta["content"] = text
        if calls:
            delta["tool_calls"] = [{"index": index, **call} for index, call in enumerate(calls)]
        choices.append(
            {
                "index": candidate.get("index") or 0,
                "delta": delta,
                "finish_reason": "tool_calls" if calls else finish_reason(candidate.get("finishReason")),
            }
        )
    chunk: dict[str, Any] = {"id": completion_id, "object": "chat.completion.chunk", "created": created, "model": model, "choices": choices}
    if frame.get("usageMetadata"):
        chunk["usage"] = usage_of(frame["usageMetadata"])
    return chunk


def frames_to_completion(
    frames: list[dict[str, Any]], completion_id: str, model: str, created: int, *, images: ImageSink | None = None
) -> dict[str, Any]:
    candidates: dict[int, dict[str, Any]] = {}
    usage = None
    for frame in frames:
        raise_for_frame_error(frame)
        usage = frame.get("usageMetadata") or usage
        for candidate in frame.get("candidates") or []:
            index = candidate.get("index") or 0
            current = candidates.setdefault(index, {"content": "", "tool_calls": [], "finish": None})
            parts = (candidate.get("content") or {}).get("parts") or []
            current["content"] += _text_of(parts, images)[0]
            current["tool_calls"].extend(_tool_calls(parts))
            if candidate.get("finishReason"):
                current["finish"] = candidate["finishReason"]
    choices = []
    for index, candidate in sorted(candidates.items()):
        message: dict[str, Any] = {"role": "assistant", "content": candidate["content"] or None}
        if candidate["tool_calls"]:
            message["tool_calls"] = candidate["tool_calls"]
        choices.append(
            {
                "index": index,
                "message": message,
                "finish_reason": "tool_calls" if candidate["tool_calls"] else finish_reason(candidate["finish"]),
            }
        )
    body: dict[str, Any] = {
        "id": completion_id, "object": "chat.completion", "created": created, "model": model,
        "choices": choices, "usage": usage_of(usage),
    }
    if images is not None and images.saved:
        body["images"] = list(images.saved)
    return body


def has_terminal(frames: list[dict[str, Any]]) -> bool:
    return any(candidate.get("finishReason") for frame in frames for candidate in frame.get("candidates") or [])


__all__ = [
    "ImageResolver", "ImageSink", "finish_reason", "frame_to_chunk", "frames_to_completion", "has_terminal",
    "parse_sse", "raise_for_frame_error", "to_gemini_request", "unwrap_frame", "usage_of",
]
