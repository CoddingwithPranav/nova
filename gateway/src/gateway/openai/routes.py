"""Each chat provider's OpenAI-compatible endpoints, under its own prefix.

    /chatgpt/v1/chat/completions         /chatgpt/v1/conversations[/{id}]

Antigravity's `/antigravity/v1/chat/completions` is the wrapper's own native
route (streaming, images, tools) and is not installed here.

Separate endpoints, deliberately - there is no single `/v1` that picks a
provider by model name. Each prefix is a complete OpenAI base URL for that one
provider. These routes are served by the gateway itself and take precedence over
the proxy for exactly these paths; every other route under a prefix is still the
wrapper's own, unchanged.

A completion is one call to the provider's wrapper (see `providers.py`), wrapped
in the three things this layer owns:

* **History.** With a `conversation_id` the stored turns are prepended, the
  prompt is trimmed oldest-first to fit the provider's composer, and the new
  turns plus the reply are saved in one transaction - only if the call worked.
* **Survival.** The call runs in its own task, so a caller who disconnects (a
  closed laptop, a proxy timeout) does not cancel a reply that is half written;
  it is still saved and can be read back from the conversation.
* **Streaming.** `stream: true` returns SSE. The web apps give the reply whole,
  so the content arrives in chunks once it is done - but SSE comments are sent
  every few seconds while waiting, which is what keeps a tunnel or a client from
  timing a long reply out.
"""

import asyncio
import json
import math
import secrets
import time
import uuid
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import JSONResponse, StreamingResponse

from core.prompts import PromptTooLongError, fit_to_budget, flatten

from . import providers
from .errors import OpenAIError, invalid
from .history import HistoryStore
from .providers import PROVIDERS, Provider, Reply
from .schemas import (
    ChatCompletion,
    ChatCompletionRequest,
    ChatMessage,
    Choice,
    Conversation,
    ConversationCreate,
    ConversationList,
    ConversationUpdate,
    Deleted,
    Image,
    Link,
    ModelCard,
    ModelList,
    ResponseMessage,
    Usage,
)
from .settings import GatewaySettings

CHUNK_CHARS = 200
# Tasks that must outlive the request that started them (see `_spawn`).
_BACKGROUND: set[asyncio.Task[Any]] = set()
# Providers whose wrapper has no `/v1/models` of its own; the gateway would
# list their models so an OpenAI client's discovery works. Empty since AI Mode
# left (2026-09-19): ChatGPT keeps its wrapper's own model route, whose format
# callers already rely on.
NEEDS_MODEL_LIST: tuple[str, ...] = ()

COMPLETION_RESPONSES: dict[int | str, dict[str, Any]] = {
    200: {"description": "A chat.completion, or an SSE stream when `stream` is true."},
    400: {"description": "Invalid request (OpenAI error shape)."},
    401: {"description": "Bad API key, or every account is signed out (`code: signed_out`)."},
    404: {"description": "Unknown model, conversation or account."},
    429: {"description": "The provider is rate-limiting or challenging the account."},
    503: {"description": "Provider unavailable or busy; see `Retry-After`."},
    504: {"description": "The provider did not finish in time."},
}


# -- plumbing -----------------------------------------------------------------


def _settings(request: Request) -> GatewaySettings:
    return request.app.state.gateway_settings


def _history(request: Request) -> HistoryStore:
    return request.app.state.history


async def authenticate(
    request: Request,
    authorization: str | None = Header(default=None),
    x_api_key: str | None = Header(default=None),
) -> None:
    """`Authorization: Bearer <key>` (OpenAI SDKs) or `X-Api-Key: <key>`."""
    expected = _settings(request).wrapper_api_key
    if not expected:
        return
    offered = x_api_key
    if authorization and authorization.lower().startswith("bearer "):
        offered = authorization[7:].strip()
    if not offered or not secrets.compare_digest(offered, expected):
        raise OpenAIError(
            401,
            "Invalid API key. Send WRAPPER_API_KEY as `Authorization: Bearer <key>` "
            "or `X-Api-Key: <key>`.",
            type="authentication_error",
            code="invalid_api_key",
        )


router = APIRouter(dependencies=[Depends(authenticate)])


def _spawn(coro: Any) -> asyncio.Task[Any]:
    """A task nobody can cancel by going away, kept alive until it finishes."""
    task = asyncio.create_task(coro)
    _BACKGROUND.add(task)
    task.add_done_callback(_BACKGROUND.discard)
    return task


def _tokens(text: str) -> int:
    return math.ceil(len(text) / 4) if text else 0


def _text_of(message: ChatMessage, index: int) -> str:
    content = message.content
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    parts: list[str] = []
    for part in content:
        kind = part.get("type")
        if kind in ("text", "input_text"):
            parts.append(str(part.get("text") or ""))
        else:
            raise invalid(
                f"messages[{index}] has a {kind!r} content part. Only text is "
                "supported: the web apps behind this API take typed text.",
                param=f"messages[{index}].content",
                code="unsupported_content",
            )
    return "\n".join(parts)


class Turn:
    """A message as the prompt builder and the store see it."""

    __slots__ = ("content", "role")

    def __init__(self, role: str, content: str) -> None:
        self.role = role
        self.content = content

    def key(self) -> tuple[str, str]:
        return (self.role.strip().lower(), self.content.strip())


def _new_turns(stored: list[Turn], sent: list[Turn], system: str | None) -> list[Turn]:
    """What the caller added, when they may have resent the history too.

    OpenAI clients are used to sending everything. If what arrived starts with
    the stored conversation (optionally behind its stored system prompt), only
    the rest is new; otherwise all of it is.
    """
    rest = sent
    if system and rest and rest[0].key() == ("system", system.strip()):
        rest = rest[1:]
    if (
        stored
        and len(rest) >= len(stored)
        and [turn.key() for turn in rest[: len(stored)]] == [turn.key() for turn in stored]
    ):
        return rest[len(stored):]
    return rest


# -- completions --------------------------------------------------------------


class Prepared:
    """Everything a completion needs, checked before any work starts.

    Validation happens here, up front, so a bad request is a proper 4xx - even
    for `stream: true`, where the status line is gone once the stream begins.
    """

    def __init__(
        self,
        provider: Provider,
        body: ChatCompletionRequest,
        model: str,
        upstream_model: str | None,
        sent: list[Turn],
    ) -> None:
        self.provider = provider
        self.body = body
        self.model = model
        self.upstream_model = upstream_model
        self.sent = sent
        self.id = f"chatcmpl-{uuid.uuid4().hex}"
        self.created = int(time.time())


async def _conversation_of(
    provider: Provider, history: HistoryStore, conversation_id: str
) -> dict[str, Any]:
    """A stored conversation that belongs to this provider, or a 404."""
    conversation = await history.get(conversation_id)
    if conversation is None:
        raise OpenAIError(
            404,
            f"No conversation {conversation_id!r}. Create one with POST "
            f"/{provider.slug}/v1/conversations, or omit conversation_id for a "
            "stateless call.",
            type="invalid_request_error",
            code="conversation_not_found",
            param="conversation_id",
        )
    owner = conversation.get("provider")
    if owner and owner != provider.slug:
        raise OpenAIError(
            404,
            f"Conversation {conversation_id!r} belongs to {owner}. Use "
            f"/{owner}/v1/chat/completions for it.",
            type="invalid_request_error",
            code="conversation_not_found",
            param="conversation_id",
        )
    return conversation


async def _prepare(
    provider: Provider, body: ChatCompletionRequest, history: HistoryStore
) -> Prepared:
    if body.n not in (None, 1):
        raise invalid("Only n=1 is supported.", param="n")
    if body.web_search and not provider.supports_web_search:
        raise invalid(
            f"{provider.display_name} does not take `web_search`; it decides for "
            "itself when to search.",
            param="web_search",
        )
    if body.image and not provider.supports_image:
        raise invalid(
            f"{provider.display_name} cannot generate images from this endpoint.",
            param="image",
        )
    requested = body.model
    if body.conversation_id:
        conversation = await _conversation_of(provider, history, body.conversation_id)
        requested = requested or conversation.get("model")
    model, upstream = providers.resolve_model(provider, requested)
    sent = [
        Turn(message.role or "user", _text_of(message, index))
        for index, message in enumerate(body.messages)
    ]
    if not any(turn.content.strip() for turn in sent):
        raise invalid("At least one message needs text.", param="messages")
    return Prepared(provider, body, model, upstream, sent)


async def _run(request: Request, prepared: Prepared) -> tuple[Reply, int]:
    """Call the provider, with history - inside a task nobody can cancel."""
    history = _history(request)
    settings = _settings(request)
    provider = prepared.provider
    runtime = request.app.state.services[provider.slug]
    body = prepared.body

    async def call(turns: list[Turn]) -> tuple[Reply, int]:
        kept, dropped = fit_to_budget(turns, provider.max_prompt_chars)
        try:
            prompt = flatten(kept, provider.max_prompt_chars)
        except PromptTooLongError as exc:
            raise invalid(str(exc), param="messages", code="context_length_exceeded") from exc
        except ValueError as exc:
            raise invalid(str(exc), param="messages") from exc
        reply = await providers.complete(
            runtime,
            provider,
            prompt,
            upstream_model=prepared.upstream_model,
            web_search=body.web_search,
            image=body.image,
            account=body.account,
            api_key=settings.wrapper_api_key,
        )
        return reply, dropped

    async def stateless() -> tuple[Reply, int]:
        return await call(prepared.sent)

    async def with_history() -> tuple[Reply, int]:
        conversation_id = body.conversation_id
        assert conversation_id is not None
        # Held by the task, not the request: a caller who leaves must not let
        # the next request in while this reply is still being written.
        async with history.lock(conversation_id):
            conversation = await _conversation_of(provider, history, conversation_id)
            stored = [Turn(m["role"], m["content"]) for m in await history.messages(conversation_id)]
            new = _new_turns(stored, prepared.sent, conversation.get("system"))
            if not any(turn.role.strip().lower() != "system" for turn in new):
                raise invalid(
                    "Nothing new to answer: the messages only repeat the stored "
                    "conversation. Send the next user message.",
                    param="messages",
                )
            context = [Turn("system", conversation["system"])] if conversation.get("system") else []
            context += stored + new
            reply, dropped = await call(context)
            await history.append(
                conversation_id,
                [{"role": turn.role, "content": turn.content} for turn in new]
                + [
                    {
                        "role": "assistant",
                        "content": reply.text,
                        "provider": provider.slug,
                        "account": reply.account,
                    }
                ],
            )
            return reply, dropped

    return await asyncio.shield(_spawn(with_history() if body.conversation_id else stateless()))


def _completion(prepared: Prepared, reply: Reply, dropped: int) -> ChatCompletion:
    prompt_tokens = math.ceil(sum(len(turn.content) for turn in prepared.sent) / 4)
    completion_tokens = _tokens(reply.text)
    return ChatCompletion(
        id=prepared.id,
        created=prepared.created,
        model=prepared.model,
        choices=[Choice(message=ResponseMessage(content=reply.text))],
        usage=Usage(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
        ),
        provider=prepared.provider.slug,
        account=reply.account,
        conversation_id=prepared.body.conversation_id,
        history_truncated=dropped,
        links=[Link(**link) for link in reply.links if link.get("href")],
        images=[Image(**image) for image in reply.images],
    )


async def _chat(provider: Provider, body: ChatCompletionRequest, request: Request) -> Any:
    prepared = await _prepare(provider, body, _history(request))
    headers = {"X-Conversation-Id": body.conversation_id} if body.conversation_id else {}
    if body.stream:
        return StreamingResponse(
            _stream(request, prepared),
            media_type="text/event-stream",
            headers={**headers, "Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
    reply, dropped = await _run(request, prepared)
    return JSONResponse(
        content=_completion(prepared, reply, dropped).model_dump(mode="json"),
        headers=headers,
    )


def _sse(payload: Any) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


async def _stream(request: Request, prepared: Prepared) -> AsyncIterator[str]:
    ping = _settings(request).stream_ping_interval
    work = _spawn(_run(request, prepared))
    # Something on the wire at once, so a first-byte timeout never fires.
    yield ": waiting for the provider\n\n"
    while True:
        done, _ = await asyncio.wait({work}, timeout=ping)
        if done:
            break
        yield ": ping\n\n"

    try:
        reply, dropped = work.result()
    except OpenAIError as exc:
        yield _sse({"error": exc.body()["error"]})
        yield "data: [DONE]\n\n"
        return
    except Exception as exc:  # noqa: BLE001 - reported in-stream, never a dropped connection
        yield _sse({"error": {"message": str(exc), "type": "api_error", "code": "internal", "param": None}})
        yield "data: [DONE]\n\n"
        return

    completion = _completion(prepared, reply, dropped)
    extras = {
        "provider": completion.provider,
        "account": completion.account,
        "conversation_id": completion.conversation_id,
    }

    def chunk(delta: dict[str, Any], finish: str | None = None, **more: Any) -> str:
        return _sse(
            {
                "id": prepared.id,
                "object": "chat.completion.chunk",
                "created": prepared.created,
                "model": prepared.model,
                "system_fingerprint": None,
                "choices": [{"index": 0, "delta": delta, "logprobs": None, "finish_reason": finish}],
                **extras,
                **more,
            }
        )

    yield chunk({"role": "assistant", "content": ""})
    text = reply.text
    for start in range(0, len(text), CHUNK_CHARS):
        yield chunk({"content": text[start : start + CHUNK_CHARS]})
    yield chunk(
        {},
        "stop",
        history_truncated=completion.history_truncated,
        links=[link.model_dump() for link in completion.links],
        images=[image.model_dump() for image in completion.images],
    )
    options = prepared.body.stream_options
    if options is not None and options.include_usage:
        yield _sse(
            {
                "id": prepared.id,
                "object": "chat.completion.chunk",
                "created": prepared.created,
                "model": prepared.model,
                "choices": [],
                "usage": completion.usage.model_dump(),
            }
        )
    yield "data: [DONE]\n\n"


# -- conversations -------------------------------------------------------------


def _conversation(row: dict[str, Any], messages: list[dict[str, Any]] | None = None) -> Conversation:
    return Conversation(
        id=row["id"],
        provider=row.get("provider"),
        title=row.get("title"),
        model=row.get("model"),
        system=row.get("system"),
        created=row["created"],
        updated=row["updated"],
        message_count=row.get("message_count") or 0,
        messages=messages,
    )


# -- one set of routes per provider ------------------------------------------------


def _install(provider: Provider) -> None:
    prefix = f"/{provider.slug}/v1"
    tags = [provider.display_name]
    slug = provider.slug.replace("-", "_")

    async def chat_completions(body: ChatCompletionRequest, request: Request) -> Any:
        return await _chat(provider, body, request)

    chat_completions.__doc__ = (
        f"Create a {provider.display_name} chat completion - OpenAI's request and "
        f"response. Use `{prefix}` as an OpenAI SDK's base URL. For server-side "
        f"history, create a conversation at `{prefix}/conversations` and pass its "
        "`conversation_id`, then send only the new message each turn."
    )

    async def create_conversation(body: ConversationCreate, request: Request) -> Conversation:
        if body.model:
            providers.resolve_model(provider, body.model)
        row = await _history(request).create(
            provider=provider.slug, title=body.title, model=body.model, system=body.system
        )
        return _conversation(row, [])

    create_conversation.__doc__ = (
        f"Start a stored {provider.display_name} conversation. Pass its `id` as "
        "`conversation_id` to chat in it."
    )

    async def list_conversations(
        request: Request, limit: int = 20, after: str | None = None
    ) -> ConversationList:
        """This provider's conversations, newest first. Page with `after=<last_id>`."""
        limit = max(1, min(limit, 100))
        rows, has_more = await _history(request).list(
            provider=provider.slug, limit=limit, after=after
        )
        items = [_conversation(row) for row in rows]
        return ConversationList(
            data=items,
            has_more=has_more,
            first_id=items[0].id if items else None,
            last_id=items[-1].id if items else None,
        )

    async def get_conversation(conversation_id: str, request: Request) -> Conversation:
        """One conversation with every stored message, oldest first."""
        history = _history(request)
        row = await _conversation_of(provider, history, conversation_id)
        return _conversation(row, await history.messages(conversation_id))

    async def update_conversation(
        conversation_id: str, body: ConversationUpdate, request: Request
    ) -> Conversation:
        """Change a conversation's title, system prompt or default model."""
        history = _history(request)
        await _conversation_of(provider, history, conversation_id)
        if body.model:
            providers.resolve_model(provider, body.model)
        row = await history.update(conversation_id, **body.model_dump(exclude_unset=True))
        if row is None:
            await _conversation_of(provider, history, conversation_id)
        return _conversation(row or {})

    async def delete_conversation(conversation_id: str, request: Request) -> Deleted:
        """Delete a conversation and every message in it."""
        history = _history(request)
        await _conversation_of(provider, history, conversation_id)
        await history.delete(conversation_id)
        return Deleted(id=conversation_id, deleted=True)

    routes: list[tuple[str, Any, str, Any, dict[str, Any]]] = [
        ("/chat/completions", chat_completions, "POST", ChatCompletion,
         {"responses": COMPLETION_RESPONSES}),
        ("/conversations", create_conversation, "POST", Conversation, {"status_code": 201}),
        ("/conversations", list_conversations, "GET", ConversationList, {}),
        ("/conversations/{conversation_id}", get_conversation, "GET", Conversation, {}),
        ("/conversations/{conversation_id}", update_conversation, "PATCH", Conversation, {}),
        ("/conversations/{conversation_id}", delete_conversation, "DELETE", Deleted, {}),
    ]

    if provider.slug in NEEDS_MODEL_LIST:

        async def list_models() -> ModelList:
            """This provider's model, OpenAI-shaped, for clients that discover models."""
            return ModelList(
                data=[
                    ModelCard(
                        id=provider.default_model,
                        owned_by=provider.slug,
                        description=f"{provider.display_name} web (the web app picks its model)",
                        context_chars=provider.max_prompt_chars,
                    )
                ]
            )

        routes.append(("/models", list_models, "GET", ModelList, {}))

    for path, endpoint, method, response_model, extra in routes:
        router.add_api_route(
            f"{prefix}{path}",
            endpoint,
            methods=[method],
            response_model=response_model,
            tags=tags,
            name=f"{slug}_{endpoint.__name__}",
            **extra,
        )


for _provider in PROVIDERS.values():
    _install(_provider)


__all__ = ["router"]
