import asyncio
import secrets
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Protocol
from uuid import uuid4

from fastapi import Depends, FastAPI, Header, HTTPException, Request, status
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from core.http_errors import install as install_common_handlers
from core.media import ImageInputError, resolve_image
from core.prompts import as_prompt

from .client import BrowserUnavailableError
from .config import Settings
from .pool import AccountPool, NoAccountAvailableError, build_pool


class ChatMessage(BaseModel):
    role: str = "user"
    content: str = Field(min_length=1, max_length=100_000)


class ChatCompletionRequest(BaseModel):
    messages: list[ChatMessage] = Field(min_length=1)
    model: str | None = Field(
        default=None,
        description="Reported back for compatibility; the web app picks the model.",
    )
    web_search: bool = Field(
        default=False, description="Ask ChatGPT to answer from current web sources."
    )
    image: bool = Field(default=False, description="Ask ChatGPT to invoke its image tool.")
    account: str | None = Field(
        default=None,
        description=(
            "Pin one account by `id` from `GET /v1/accounts`. Omit to use the "
            "primary, spilling onto another account when it is busy and falling "
            "back to one if it fails."
        ),
    )

    # Without this, Swagger's "Try it out" prefills every string with the literal
    # "string" - which used to make the endpoint 404 on an unknown conversation.
    model_config = {
        "json_schema_extra": {
            "example": {
                "messages": [
                    {"role": "system", "content": "Answer in one sentence."},
                    {"role": "user", "content": "what is a famous blue bird"},
                ],
                "web_search": False,
                "image": False,
            }
        }
    }


class ChatChoiceMessage(BaseModel):
    role: str = "assistant"
    content: str


class ChatChoice(BaseModel):
    index: int = 0
    message: ChatChoiceMessage
    finish_reason: str = "stop"


class Link(BaseModel):
    text: str
    href: str


class ImageAsset(BaseModel):
    url: str
    revised_prompt: str | None = None


class ChatCompletionResponse(BaseModel):
    id: str
    object: str = "chat.completion"
    created: int
    model: str
    choices: list[ChatChoice]
    links: list[Link] = Field(default_factory=list)
    images: list[ImageAsset] = Field(default_factory=list)
    account: str | None = Field(
        default=None, description="The account that answered."
    )


class ImageRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=32_000)
    image: str | None = Field(
        default=None,
        description=(
            "Optional source image to edit with the prompt: a /files/<name> "
            "reference from an earlier generation, an http(s) URL, or base64 "
            "(data: URI accepted). Attached to the composer before the prompt."
        ),
    )
    account: str | None = Field(
        default=None,
        description=(
            "Which ChatGPT account to spend the quota of, by `id` from "
            "`GET /v1/accounts`. Omit to round-robin over every ready account - "
            "image generation is the quota-bound route, so it is the one that "
            "rotates."
        ),
    )
    model: str | None = None
    n: int = Field(default=1, ge=1, le=4)
    size: str | None = None
    quality: str = "auto"

    model_config = {
        "json_schema_extra": {"example": {"prompt": "a red cube on a white table"}}
    }


class ImageResponse(BaseModel):
    model: str
    created: int | None = None
    data: list[ImageAsset]
    usage: dict[str, Any] | None = None
    account: str | None = Field(
        default=None,
        description=(
            "The account whose quota this spent. Image generation rotates, so "
            "the caller cannot otherwise know which."
        ),
    )


class SearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=32_000)
    account: str | None = None

    model_config = {
        "json_schema_extra": {"example": {"query": "latest stable Linux kernel version"}}
    }


class SearchResponse(BaseModel):
    query: str
    answer: str
    links: list[Link] = Field(default_factory=list)


class ConversationItem(BaseModel):
    index: int
    text: str


class ChatGptBrowser(Protocol):
    id: str
    start_error: str | None

    async def start(self) -> None: ...

    async def health(self) -> dict[str, Any]: ...

    async def models(self) -> list[dict[str, Any]]: ...

    async def ask(
        self,
        message: str,
        *,
        web_search: bool = False,
        image: bool = False,
        attachment: Path | None = None,
    ) -> dict[str, Any]: ...

    async def close(self) -> None: ...


def create_app(
    settings: Settings | None = None,
    browser: ChatGptBrowser | None = None,
    pool: AccountPool | None = None,
) -> FastAPI:
    settings = settings or Settings()
    settings.output_dir.mkdir(parents=True, exist_ok=True)
    if pool is None:
        # `browser=` stays supported: it is how the tests inject a fake, and a
        # pool of one behaves exactly as the single client did.
        pool = (
            AccountPool.of(
                [browser],
                pacing=(0, 0),
                max_concurrent=settings.chatgpt_max_concurrent,
                queue_wait=settings.chatgpt_max_queue_wait,
            )
            if browser is not None
            else build_pool(settings)
        )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.pool = pool
        # Only the primary starts eagerly; the rest open a browser the first time
        # they are actually used, so N accounts is not N browsers at boot. A
        # missing session must not take the gateway down; /health reports why.
        try:
            await pool.primary().start()
        except (BrowserUnavailableError, NoAccountAvailableError):
            pass
        try:
            yield
        finally:
            await pool.close()

    app = FastAPI(
        title="Personal ChatGPT Web Wrapper",
        version="1.0.0",
        lifespan=lifespan,
        description=(
            "Chat, image generation and web search driven through the ChatGPT consumer "
            "web app in a persistent browser profile. No official OpenAI API or key is used."
        ),
    )

    async def authenticate(x_api_key: str | None = Header(default=None)) -> None:
        if settings.wrapper_api_key and (
            not x_api_key
            or not secrets.compare_digest(x_api_key, settings.wrapper_api_key)
        ):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid API key"
            )

    def get_browser(request: Request) -> ChatGptBrowser:
        """The primary account, for the routes that only read (the model list)."""
        return request.app.state.pool.primary()

    async def run_text(pool: AccountPool, account: str | None, op: Any) -> Any:
        """Chat and search: the primary, spilling over when busy, one fallback.

        See `core.pool.AccountPool.run`. An unknown pinned account is the
        caller's mistake and says which accounts exist.
        """
        try:
            return await pool.run(op, account_id=account)
        except KeyError as exc:
            raise HTTPException(
                status_code=404,
                detail=(
                    f"No ChatGPT account {account!r}. Known accounts: "
                    f"{', '.join(pool.ids) or 'none'}. See GET /v1/accounts."
                ),
            ) from exc

    def get_pool(request: Request) -> AccountPool:
        return request.app.state.pool

    async def pick(pool: AccountPool, account: str | None) -> ChatGptBrowser:
        try:
            chosen = await pool.acquire_started(account)
        except KeyError as exc:
            raise HTTPException(
                status_code=404,
                detail=(
                    f"No ChatGPT account {account!r}. Known accounts: "
                    f"{', '.join(pool.ids) or 'none'}. See GET /v1/accounts."
                ),
            ) from exc
        except NoAccountAvailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return chosen

    BrowserDep = Annotated[ChatGptBrowser, Depends(get_browser)]
    PoolDep = Annotated[AccountPool, Depends(get_pool)]
    protected = [Depends(authenticate)]

    @app.get("/health")
    async def health(pool: PoolDep, deep: bool = False) -> JSONResponse:
        """Readiness. `?deep=1` is the keep-alive's probe: every started account
        loads chatgpt.com in a throwaway tab (rate-limited per account), which
        both proves the session and keeps its cookies fresh."""
        states = list(pool.states.values())
        if not states:
            return JSONResponse(
                status_code=503,
                content={"status": "unavailable", "ready": False, "accounts": []},
            )
        try:
            primary = pool.primary()
        except NoAccountAvailableError:
            primary = states[0].client
        report = await (primary.health(deep=True) if deep else primary.health())
        if deep:
            others = [
                state.client
                for state in states
                if state.client is not primary and state.client.state().get("started")
            ]
            await asyncio.gather(
                *(client.health(deep=True) for client in others),
                return_exceptions=True,
            )
        accounts = []
        for state in states:
            entry = state.client.state()
            entry["cooling"] = state.cooling
            entry["active"] = state.active
            accounts.append(entry)
        report["accounts"] = accounts
        # Any one account able to take work is enough.
        report["ready"] = bool(report.get("ready")) or any(
            entry.get("started") and entry.get("ready") and not entry["cooling"]
            for entry in accounts
        )
        report["signed_out"] = all(entry.get("signed_out") for entry in accounts)
        report["status"] = "ok" if report["ready"] else "unavailable"
        return JSONResponse(
            status_code=200 if report["ready"] else 503, content=report
        )

    @app.get("/v1/accounts", dependencies=protected)
    async def accounts(pool: PoolDep) -> dict[str, Any]:
        """Every ChatGPT account this wrapper found.

        Discovered automatically: any Firefox profile signed in to chatgpt.com is
        one. Image generation rotates over them; chat and search pin to the
        first, so only one browser stays warm for text.
        """
        report = await pool.report()
        for key in ("total_credits", "credits_complete"):
            report.pop(key, None)
        for entry in report["accounts"]:
            entry.pop("credits", None)
            entry.pop("project_url", None)
        report["rotates"] = ["/v1/images/generations"]
        report["primary"] = pool.primary().id
        return report

    @app.get("/v1/models", dependencies=protected)
    async def models(client: BrowserDep) -> dict[str, Any]:
        return {"object": "list", "data": await client.models()}

    @app.post(
        "/v1/chat/completions",
        response_model=ChatCompletionResponse,
        dependencies=protected,
    )
    async def chat_completions(
        body: ChatCompletionRequest, pool: PoolDep
    ) -> ChatCompletionResponse:
        """Send a conversation and get the reply.

        Stateless, like the OpenAI API: the whole `messages` array is rendered
        into one prompt and sent in a chat that is closed again straight away.
        There is no `conversation_id` - send the history you want the model to
        see, and it will see all of it.
        """
        prompt = as_prompt(body.messages)

        async def ask(client: ChatGptBrowser) -> tuple[str, dict[str, Any]]:
            result = await client.ask(
                prompt, web_search=body.web_search, image=body.image
            )
            return client.id, result

        account, result = await run_text(pool, body.account, ask)
        return ChatCompletionResponse(
            id=f"chatcmpl-{uuid4().hex}",
            created=int(time.time()),
            model=body.model or "chatgpt-web",
            choices=[ChatChoice(message=ChatChoiceMessage(content=result["text"]))],
            links=[Link(**link) for link in result.get("links", [])],
            images=[ImageAsset(**image) for image in result.get("images", [])],
            account=account,
        )

    @app.post(
        "/v1/images/generations",
        response_model=ImageResponse,
        dependencies=protected,
    )
    async def generate_image(body: ImageRequest, pool: PoolDep) -> ImageResponse:
        attachment: Path | None = None
        if body.image:
            try:
                data, extension = resolve_image(body.image, settings.output_dir)
            except ImageInputError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            attachment = settings.output_dir / f"source_{uuid4().hex}{extension}"
            attachment.write_bytes(data)
        client = await pick(pool, body.account)
        try:
            result = await client.ask(body.prompt, image=True, attachment=attachment)
        except Exception as exc:
            pool.note_failure(client.id, exc)
            raise
        if not result.get("images"):
            raise HTTPException(
                status_code=422,
                detail=(
                    "ChatGPT did not return a generated image. Image generation needs "
                    "the account's image tool and remaining quota. ChatGPT replied: "
                    f"{result.get('text') or 'no text'}"
                ),
            )
        return ImageResponse(
            model=body.model or "chatgpt-web-image",
            created=int(time.time()),
            data=[ImageAsset(**image) for image in result["images"]],
            account=client.id,
        )

    @app.post("/v1/search", response_model=SearchResponse, dependencies=protected)
    async def search(body: SearchRequest, pool: PoolDep) -> SearchResponse:
        async def ask(client: ChatGptBrowser) -> dict[str, Any]:
            return await client.ask(body.query, web_search=True)

        result = await run_text(pool, body.account, ask)
        return SearchResponse(
            query=body.query,
            answer=result["text"],
            links=[Link(**link) for link in result.get("links", [])],
        )

    @app.get("/files/{name}", dependencies=protected)
    async def download(name: str) -> FileResponse:
        output_dir = settings.output_dir.resolve()
        target = (output_dir / name).resolve()
        if not target.is_relative_to(output_dir) or not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        return FileResponse(target)

    install_common_handlers(app)

    @app.exception_handler(BrowserUnavailableError)
    async def browser_unavailable(
        _request: Request, exc: BrowserUnavailableError
    ) -> JSONResponse:
        # Coded, per the gateway contract: an uncoded 503 that said "Cloudflare"
        # was read by the lab as its tunnel being down.
        return JSONResponse(status_code=503, content={"detail": str(exc), "code": "browser"})

    @app.exception_handler(TimeoutError)
    async def upstream_timeout(_request: Request, exc: TimeoutError) -> JSONResponse:
        return JSONResponse(status_code=504, content={"detail": str(exc)})

    return app


app = create_app()
