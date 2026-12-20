"""The Antigravity wrapper: Google's agent backend as an OpenAI-compatible API.

Routes (all under `/antigravity` on the gateway):

    /health                        readiness
    /auth/login[/{id}], /auth/callback   Google sign-in for stored accounts
    /v1/accounts[...]              stored accounts, readiness, default
    /v1/models                     the nine public models
    /v1/chat/completions           native, streaming, images, tools, web search
    /v1/quota                      the selected account's quota windows
    /v1/conversations[...]         server-side chats
    /v1/media[...]                 attachments (upload, fetch by URL)
    /files/{path}                  everything the routes above produced

Which Google account answers is decided per request by `credentials.py`: a
stored account (header or default), or a token the caller brought.
"""

import asyncio
import json
import secrets
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response, status
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from core.http_errors import install as install_common_handlers
from core.media import ImageInputError, resolve_image

from . import codec, schemas
from .accounts import AccountStore
from .config import Settings
from .conversations import ConversationStore
from .credentials import ACCESS_TOKEN_HEADER, ACCOUNT_HEADER, Credential, credential_for
from .errors import (
    AntigravityError,
    InvalidImageError,
    InvalidToolCombinationError,
    NotFoundError,
    UpstreamError,
)
from .gateway import ChatResult, Gateway
from .media import MediaStore, import_remote_image
from .models import PUBLIC_MODELS, public_models
from .oauth import Exchange, LoginManager, OAuthClient

Observer = Callable[[str, str, list[dict[str, Any]]], Awaitable[None]]

CHAT_RESPONSES: dict[int | str, dict[str, Any]] = {
    200: {"description": "A chat.completion, or an SSE stream when `stream` is true."},
    400: {"description": "Bad request: unsupported reasoning effort, web_search with tools, bad image."},
    401: {"description": "No usable credential, or the account must be reconnected (`code: signed_out`)."},
    403: {"description": "Google rejected the account for Antigravity (`code: account_access_denied`)."},
    429: {"description": "The account is cooling down after a 429; see `Retry-After`."},
    504: {"description": "The model did not answer in time."},
}


def create_app(
    settings: Settings | None = None,
    *,
    gateway: Gateway | None = None,
    accounts: AccountStore | None = None,
    oauth: OAuthClient | None = None,
    login_port: int | None = None,
) -> FastAPI:
    settings = settings or Settings()
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    settings.output_dir.mkdir(parents=True, exist_ok=True)
    accounts = accounts or AccountStore(settings.data_dir)
    oauth = oauth or OAuthClient()
    gateway = gateway or Gateway(
        accounts,
        oauth=oauth,
        min_interval=settings.account_min_interval,
        upstream_timeout=settings.upstream_timeout,
        request_timeout=settings.request_timeout,
    )
    conversations = ConversationStore(settings.data_dir)
    media = MediaStore(settings.output_dir, max_bytes=settings.image_max_bytes)

    async def on_exchange(exchange: Exchange) -> str:
        return await accounts.add_exchange(exchange)

    logins = LoginManager(
        oauth,
        on_exchange,
        port=login_port or settings.oauth_callback_port,
        discover_project=gateway.projects.discover_project_id,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        conversations.initialize()
        media.initialize()
        try:
            yield
        finally:
            await logins.close()

    app = FastAPI(
        title="Personal Antigravity Wrapper",
        version="1.0.0",
        lifespan=lifespan,
        description=(
            "Gemini, Claude and GPT-OSS through Google's Antigravity agent backend, over the "
            "agy CLI protocol with a personal Google account. OpenAI-compatible chat "
            "completions with streaming, images, function tools and Google Search grounding; "
            "server-side conversations."
        ),
    )
    app.state.accounts = accounts
    app.state.gateway = gateway
    app.state.conversations = conversations
    app.state.media = media
    app.state.logins = logins

    async def authenticate(x_api_key: str | None = Header(default=None)) -> None:
        if settings.wrapper_api_key and (
            not x_api_key or not secrets.compare_digest(x_api_key, settings.wrapper_api_key)
        ):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid API key")

    protected = [Depends(authenticate)]

    def credential(request: Request) -> Credential:
        return credential_for(request, accounts, now=time.time())

    CredentialDep = Annotated[Credential, Depends(credential)]

    def resolve_reference(reference: str) -> tuple[bytes, str]:
        if reference.startswith(("/files/", "/antigravity/files/")):
            return media.resolve_reference(reference, settings.output_dir)
        return resolve_image(reference, settings.output_dir)

    def save_image(data: bytes, extension: str) -> str:
        target = settings.output_dir / f"{uuid.uuid4().hex}{extension}"
        target.write_bytes(data)
        return f"/files/{target.name}"

    # -- health ---------------------------------------------------------------------------

    @app.get("/health")
    async def health(deep: bool = False) -> JSONResponse:
        """Readiness. Antigravity has no browser to probe, so `deep` is a no-op."""
        stored = accounts.list()
        report = {
            "status": "ok",
            "ready": True,
            "detail": None,
            "accounts": len(stored),
            "signed_out": not stored,
            "login_pending": logins.pending(),
        }
        return JSONResponse(status_code=200, content=report)

    # -- auth --------------------------------------------------------------------------------

    @app.post(
        "/auth/login", response_model=schemas.LoginResponse, status_code=202, dependencies=protected,
        tags=["auth"],
    )
    async def start_login(body: schemas.LoginRequest) -> Any:
        """Begin a Google sign-in. Open `authorization_url`; poll `GET /auth/login/{id}`.

        The consent page redirects to `http://localhost:51121/oauth-callback`, which
        this gateway listens on while a login is pending. If the browser is on
        another machine, paste the redirect URL into `POST /auth/callback`.
        """
        login = await logins.start(body.project_id or "", open_browser=body.open_browser)
        return login.public()

    @app.get("/auth/login/{login_id}", response_model=schemas.LoginResponse, dependencies=protected, tags=["auth"])
    async def login_status(login_id: str) -> Any:
        login = logins.get(login_id)
        if login is None:
            raise NotFoundError("Unknown login")
        return login.public()

    @app.post("/auth/callback", response_model=schemas.LoginResponse, dependencies=protected, tags=["auth"])
    async def complete_login(body: schemas.CallbackRequest) -> Any:
        """Finish a sign-in from the redirect URL, for headless hosts."""
        try:
            login = await logins.complete_callback_url(body.callback_url)
        except ValueError as exc:
            raise NotFoundError(str(exc)) from exc
        return login.public()

    # -- accounts ---------------------------------------------------------------------------

    @app.get("/v1/accounts", response_model=schemas.AccountList, dependencies=protected, tags=["accounts"])
    async def list_accounts() -> Any:
        return {"data": accounts.list()}

    @app.get("/v1/accounts/readiness", response_model=schemas.Readiness, dependencies=protected, tags=["accounts"])
    async def readiness() -> Any:
        """Which stored accounts can answer right now, with their quota."""
        return await gateway.readiness()

    @app.patch(
        "/v1/accounts/{account_id}", response_model=schemas.AccountInfo, dependencies=protected, tags=["accounts"]
    )
    async def update_account(account_id: str, body: schemas.AccountUpdate) -> Any:
        return await accounts.update(account_id, enabled=body.enabled, is_default=body.is_default)

    @app.delete("/v1/accounts/{account_id}", response_model=schemas.Deleted, dependencies=protected, tags=["accounts"])
    async def remove_account(account_id: str) -> Any:
        await accounts.remove(account_id)
        return {"id": account_id, "deleted": True}

    # -- models, quota -------------------------------------------------------------------------

    @app.get("/v1/models", response_model=schemas.ModelList, dependencies=protected, tags=["chat"])
    async def list_models() -> Any:
        return {"object": "list", "data": public_models()}

    @app.get("/v1/quota", dependencies=protected, tags=["accounts"])
    async def quota(cred: CredentialDep) -> Any:
        """The selected account's quota windows (`retrieveUserQuotaSummary`)."""
        return await gateway.quota(cred)

    # -- chat ---------------------------------------------------------------------------------

    async def run_completion(
        body: dict[str, Any],
        cred: Credential,
        request: Request,
        *,
        observer: Observer | None = None,
    ) -> Response:
        if body.get("web_search") and body.get("tools"):
            raise InvalidToolCombinationError("web_search cannot be combined with custom function tools")
        try:
            payload = await asyncio.to_thread(codec.to_gemini_request, body, resolver=resolve_reference)
        except ImageInputError as exc:
            raise InvalidImageError(str(exc)) from exc
        completion_id = f"chatcmpl-{uuid.uuid4().hex}"
        created = int(time.time())
        result = await gateway.chat(body, cred, payload)
        headers = {ACCOUNT_HEADER: result.account_id or result.credential_key}
        if not result.response.ok:
            text = await result.response.text()
            message = text or result.response.reason or "Antigravity request failed"
            try:
                message = (json.loads(text).get("error") or {}).get("message") or message
            except (ValueError, AttributeError):
                pass
            raise UpstreamError(result.response.status, message)

        images = codec.ImageSink(save_image)
        if not body.get("stream"):
            frames, _ = codec.parse_sse(await result.response.text() + "\n\n")
            if not codec.has_terminal(frames):
                for frame in frames:
                    codec.raise_for_frame_error(frame)
                raise UpstreamError(502, "Antigravity stream ended before a terminal frame")
            completion = codec.frames_to_completion(frames, completion_id, result.requested_model, created, images=images)
            completion["provider"] = "antigravity"
            completion["account"] = result.account_id
            completion["effective_model"] = result.effective_model
            if observer is not None:
                choice = (completion["choices"] or [{}])[0]
                message = choice.get("message") or {}
                await observer(message.get("content") or "", "complete", message.get("tool_calls") or [])
            return JSONResponse(completion, headers=headers)

        return StreamingResponse(
            stream_completion(result, completion_id, created, images, observer),
            media_type="text/event-stream",
            headers={**headers, "Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    async def stream_completion(
        result: ChatResult, completion_id: str, created: int, images: codec.ImageSink, observer: Observer | None
    ) -> AsyncIterator[str]:
        buffer = ""
        content = ""
        tool_calls: dict[int, dict[str, Any]] = {}
        terminal = False
        persisted = False
        try:
            async for raw in result.response.aiter_bytes():
                buffer += raw.decode("utf-8", "replace")
                frames, buffer = codec.parse_sse(buffer)
                for frame in frames:
                    codec.raise_for_frame_error(frame)
                    chunk = codec.frame_to_chunk(frame, completion_id, result.requested_model, created, images=images)
                    for choice in chunk["choices"]:
                        delta = choice.get("delta") or {}
                        content += delta.get("content") or ""
                        for call in delta.get("tool_calls") or []:
                            tool_calls[call["index"]] = {k: v for k, v in call.items() if k != "index"}
                    if images.saved and any(c.get("finish_reason") for c in chunk["choices"]):
                        chunk["images"] = list(images.saved)
                    yield f"data: {json.dumps(chunk)}\n\n"
                    if any(candidate.get("finishReason") for candidate in frame.get("candidates") or []):
                        terminal = True
                if terminal:
                    break
            if not terminal and buffer.strip():
                frames, _ = codec.parse_sse(buffer + "\n\n")
                for frame in frames:
                    codec.raise_for_frame_error(frame)
                    yield f"data: {json.dumps(codec.frame_to_chunk(frame, completion_id, result.requested_model, created, images=images))}\n\n"
                    terminal = terminal or any(c.get("finishReason") for c in frame.get("candidates") or [])
            if not terminal:
                raise UpstreamError(502, "Antigravity stream ended before a terminal frame")
            if observer is not None:
                await observer(content, "complete", list(tool_calls.values()))
                persisted = True
            yield "data: [DONE]\n\n"
        except AntigravityError as exc:
            yield f"data: {json.dumps({'error': exc.body()['error']})}\n\n"
            yield "data: [DONE]\n\n"
        finally:
            if observer is not None and not persisted and (content or tool_calls):
                await observer(content, "stopped", list(tool_calls.values()))
            result.response.close()

    @app.post("/v1/chat/completions", dependencies=protected, responses=CHAT_RESPONSES, tags=["chat"])
    async def chat_completions(body: schemas.ChatCompletionRequest, cred: CredentialDep, request: Request) -> Any:
        """OpenAI-compatible chat completion, answered by Antigravity.

        Choose the account with `x-antigravity-account-id` (a stored account) or
        bring your own Google token in `x-antigravity-access-token`. Text and
        `image_url` parts (data URLs, `/files/...`, http(s)) are accepted;
        `web_search: true` grounds Gemini with Google Search; `tools` are OpenAI
        function tools; `reasoning_effort` picks the thinking depth. With
        `conversation_id`, the stored turns are prepended and the exchange saved.
        """
        payload = body.model_dump(exclude_none=True)
        conversation_id = payload.pop("conversation_id", None)
        observer: Observer | None = None
        if conversation_id:
            conversations.get(conversation_id)
            # Only the turns after the last assistant reply are new; the stored
            # history supplies everything before them.
            turns = [m for m in payload["messages"] if m["role"] not in ("system", "developer")]
            last_assistant = max((i for i, m in enumerate(turns) if m["role"] == "assistant"), default=-1)
            for message in turns[last_assistant + 1 :]:
                if message["role"] == "user":
                    await conversations.append_user(conversation_id, message.get("content") or "")
            system = [m for m in payload["messages"] if m["role"] in ("system", "developer")]
            payload["messages"] = system + history_messages(conversations.get(conversation_id))
            payload.setdefault("user", conversation_id)

            async def observer(content: str, state: str, calls: list[dict[str, Any]]) -> None:
                if content or calls:
                    await conversations.append_assistant(conversation_id, content, state, calls)

        return await run_completion(payload, cred, request, observer=observer)

    # -- conversations --------------------------------------------------------------------------

    def history_messages(conversation: dict[str, Any]) -> list[dict[str, Any]]:
        messages = []
        for item in conversation["messages"]:
            message: dict[str, Any] = {"role": item["role"], "content": item["content"]}
            if item.get("tool_calls"):
                message["tool_calls"] = item["tool_calls"]
            if item.get("tool_call_id"):
                message["tool_call_id"] = item["tool_call_id"]
            if item.get("name"):
                message["name"] = item["name"]
            messages.append(message)
        return messages

    def credential_for_conversation(conversation: dict[str, Any], request: Request) -> Credential:
        if request.headers.get(ACCESS_TOKEN_HEADER):
            return credential(request)
        account_id = conversation["account_id"]
        if account_id.startswith("tok_"):
            raise NotFoundError(
                "This conversation was started with a caller-supplied token; send it again in "
                f"{ACCESS_TOKEN_HEADER}."
            )
        account = accounts.get_selected(account_id)
        return Credential(key=account.id, account_id=account.id, refresh=account.packed_refresh())

    async def stream_conversation(
        conversation: dict[str, Any], turn: schemas.TurnOptions, request: Request
    ) -> Response:
        cred = credential_for_conversation(conversation, request)
        body: dict[str, Any] = {
            "model": conversation["model"],
            "stream": True,
            "user": conversation["id"],
            "messages": history_messages(conversation),
        }
        if turn.web_search:
            body["web_search"] = True
        if turn.reasoning_effort:
            body["reasoning_effort"] = turn.reasoning_effort
        if turn.tools:
            body["tools"] = [tool.model_dump(exclude_none=True) for tool in turn.tools]
            body["tool_choice"] = "auto"

        async def observer(content: str, state: str, calls: list[dict[str, Any]]) -> None:
            if content or calls:
                await conversations.append_assistant(conversation["id"], content, state, calls)

        return await run_completion(body, cred, request, observer=observer)

    @app.get("/v1/conversations", dependencies=protected, tags=["conversations"])
    async def list_conversations() -> Any:
        return {"data": conversations.list()}

    @app.post("/v1/conversations", status_code=201, dependencies=protected, tags=["conversations"])
    async def create_conversation(body: schemas.ConversationCreate, cred: CredentialDep) -> Any:
        """Start a chat pinned to a model and an account (default: the request's credential)."""
        account_id = body.account_id or cred.key
        if body.account_id:
            accounts.get_selected(body.account_id)
        if body.model not in PUBLIC_MODELS and not body.model.lower().startswith(("gemini", "claude", "gpt", "antigravity")):
            raise NotFoundError(f"Unknown model {body.model!r}")
        return conversations.create(account_id, body.model, title=body.title)

    @app.get("/v1/conversations/{conversation_id}", dependencies=protected, tags=["conversations"])
    async def get_conversation(conversation_id: str) -> Any:
        return conversations.get(conversation_id)

    @app.patch("/v1/conversations/{conversation_id}", dependencies=protected, tags=["conversations"])
    async def update_conversation(conversation_id: str, body: schemas.ConversationUpdate) -> Any:
        if body.account_id:
            accounts.get_selected(body.account_id)
        return await conversations.update(
            conversation_id, title=body.title, account_id=body.account_id, model=body.model
        )

    @app.delete(
        "/v1/conversations/{conversation_id}", response_model=schemas.Deleted, dependencies=protected,
        tags=["conversations"],
    )
    async def delete_conversation(conversation_id: str) -> Any:
        if not conversations.remove(conversation_id):
            raise NotFoundError("Conversation not found")
        return {"id": conversation_id, "deleted": True}

    @app.post(
        "/v1/conversations/{conversation_id}/messages", dependencies=protected, responses=CHAT_RESPONSES,
        tags=["conversations"],
    )
    async def send_message(conversation_id: str, body: schemas.MessageTurn, request: Request) -> Any:
        """Append a user turn and stream the assistant's answer (SSE)."""
        conversation = conversations.get(conversation_id)
        cred = credential_for_conversation(conversation, request)
        await gateway.ensure_available(cred)
        content = body.content if isinstance(body.content, str) else [p.model_dump(exclude_none=True) for p in body.content]
        await conversations.append_user(conversation_id, content)
        return await stream_conversation(conversations.get(conversation_id), body, request)

    @app.post(
        "/v1/conversations/{conversation_id}/regenerate", dependencies=protected, responses=CHAT_RESPONSES,
        tags=["conversations"],
    )
    async def regenerate(conversation_id: str, body: schemas.TurnOptions, request: Request) -> Any:
        conversation = conversations.get(conversation_id)
        cred = credential_for_conversation(conversation, request)
        await gateway.ensure_available(cred)
        return await stream_conversation(await conversations.prepare_regeneration(conversation_id), body, request)

    @app.post(
        "/v1/conversations/{conversation_id}/messages/{message_id}/resend", dependencies=protected,
        responses=CHAT_RESPONSES, tags=["conversations"],
    )
    async def resend(conversation_id: str, message_id: str, body: schemas.MessageTurn, request: Request) -> Any:
        """Edit a user turn; everything after it is dropped and re-answered."""
        conversation = conversations.get(conversation_id)
        cred = credential_for_conversation(conversation, request)
        await gateway.ensure_available(cred)
        content = body.content if isinstance(body.content, str) else [p.model_dump(exclude_none=True) for p in body.content]
        edited = await conversations.edit_user(conversation_id, message_id, content)
        return await stream_conversation(edited, body, request)

    @app.post(
        "/v1/conversations/{conversation_id}/tools/{tool_call_id}/result", dependencies=protected,
        responses=CHAT_RESPONSES, tags=["conversations"],
    )
    async def tool_result(conversation_id: str, tool_call_id: str, body: schemas.ToolResultTurn, request: Request) -> Any:
        conversation = conversations.get(conversation_id)
        cred = credential_for_conversation(conversation, request)
        await gateway.ensure_available(cred)
        await conversations.append_tool(conversation_id, tool_call_id, body.name, json.dumps(body.result))
        return await stream_conversation(conversations.get(conversation_id), body, request)

    # -- media --------------------------------------------------------------------------------------

    @app.post("/v1/media", response_model=schemas.MediaInfo, status_code=201, dependencies=protected, tags=["media"])
    async def upload_media(body: schemas.MediaUpload) -> Any:
        """Store an image attachment; reference its `url` in an `image_url` part."""
        return media.store_data_url(body.name, body.data_url)

    @app.post(
        "/v1/media/remote", response_model=schemas.MediaInfo, status_code=201, dependencies=protected, tags=["media"]
    )
    async def import_media(body: schemas.MediaRemote) -> Any:
        """Fetch an image from a public http(s) link and store it as an attachment."""
        return await import_remote_image(media, body.url)

    @app.get("/v1/media/{image_id}", dependencies=protected, tags=["media"])
    async def get_media(image_id: str) -> FileResponse:
        metadata, path = media.get(image_id)
        return FileResponse(path, media_type=metadata["mime_type"], filename=metadata["name"])

    @app.get("/files/{path:path}", dependencies=protected)
    async def download(path: str) -> FileResponse:
        root = settings.output_dir.resolve()
        target = (root / path).resolve()
        if not target.is_relative_to(root) or not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        return FileResponse(target)

    install_common_handlers(app)

    @app.exception_handler(AntigravityError)
    async def antigravity_error(_request: Request, exc: AntigravityError) -> JSONResponse:
        return JSONResponse(status_code=exc.status_code, content=exc.body(), headers=exc.headers())

    return app


app = create_app()

__all__ = ["Path", "app", "create_app"]
