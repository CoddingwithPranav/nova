import asyncio
import contextlib
import io
import os
import signal
from collections.abc import AsyncIterator
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response

from core.firefox.profiles import logger
from core.idle import reap_forever
from core.sweeper import sweep_forever

from .admin import nova_page_router, nova_router
from .admin import router as admin_router
from .admin import ws_router as admin_ws_router
from .openai import KeepAlive
from .openai import router as openai_router
from .openai.errors import OpenAIError, handle_validation
from .openai.errors import handle as handle_openai_error
from .openai.history import HistoryStore
from .openai.providers import CHAT_SERVICES
from .openai.settings import GatewaySettings
from .openapi import build_openapi
from .services import FIREFOX_BACKED, MOUNTED, SERVICE_BY_SLUG, SERVICES

WARM_UP_ON_STARTUP_ENV = "WARM_UP_ON_STARTUP"

HOP_BY_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
}


class ServiceRuntime:
    def __init__(self, app: FastAPI) -> None:
        self.app = app
        self.client = httpx.AsyncClient(
            base_url="http://service.local",
            follow_redirects=True,
            timeout=None,
            transport=httpx.ASGITransport(app=app),
        )
        self._lifespan: AbstractAsyncContextManager[None] | None = None
        self._lock = asyncio.Lock()
        self._started = False

    async def start(self) -> None:
        if self._started:
            return
        async with self._lock:
            if self._started:
                return
            lifespan = self.app.router.lifespan_context(self.app)
            await lifespan.__aenter__()
            self._lifespan = lifespan
            self._started = True

    async def close(self) -> None:
        await self.client.aclose()
        if self._lifespan is not None:
            await self._lifespan.__aexit__(None, None, None)


def _warm_up_on_startup() -> bool:
    raw = os.getenv(WARM_UP_ON_STARTUP_ENV)
    return raw is None or raw.strip().lower() not in {"0", "false", "no", "off", ""}


async def _check_session(runtime: "ServiceRuntime") -> httpx.Response:
    """Start a wrapper and ask for its health, which is what triggers its recovery.

    Going through `/health` rather than `start()` alone keeps every wrapper on the
    same path: Perchance is pure HTTP and has no lifespan, so starting it does
    nothing at all and only the health check re-reads its browser session.
    """
    await runtime.start()
    return await runtime.client.get("/health")


async def _start_firefox_backed(runtimes: dict[str, "ServiceRuntime"]) -> None:
    """Bring up every browser-session wrapper, never raising."""
    for slug in FIREFOX_BACKED:
        runtime = runtimes.get(slug)
        if runtime is None:
            continue
        try:
            await _check_session(runtime)
        except asyncio.CancelledError:
            raise
        # A wrapper that cannot start must leave the others (and the gateway) alone.
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"Could not warm up the {slug} wrapper at startup: {exc}")



def dump_tasks() -> None:
    """Log the stack of every pending asyncio task (SIGUSR2)."""
    tasks = [task for task in asyncio.all_tasks() if not task.done()]
    lines = [f"{len(tasks)} pending asyncio tasks"]
    graph = getattr(asyncio, "format_call_graph", None)  # 3.14: the whole await chain
    for task in tasks:
        if graph is not None:
            with contextlib.suppress(Exception):
                lines.append(graph(task))
                continue
        stream = io.StringIO()
        task.print_stack(limit=12, file=stream)
        lines.append(stream.getvalue())
    logger.warning("\n".join(lines))

def create_app(settings: GatewaySettings | None = None) -> FastAPI:
    settings = settings or GatewaySettings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.services = {
            service.slug: ServiceRuntime(service.app) for service in SERVICES
        }
        history = HistoryStore(settings.chat_db_path)
        history.open()
        app.state.history = history
        # Keeps every browser-backed provider warm between requests, and - on its first
        # round, a few seconds after boot - starts the ones not yet used, so the
        # first real request finds a browser already up.
        keepalive = KeepAlive(
            app.state.services,
            settings.warm_services,
            interval=settings.keepalive_interval,
            timeout=settings.keepalive_timeout,
        )
        app.state.keepalive = keepalive
        keepalive.start()
        # Generated media the lab has already copied: swept on boot and daily,
        # or the output directory grows without bound (found on the server).
        output_dir = Path(os.getenv("OUTPUT_DIR", "./var/output"))
        sweeper_task = asyncio.create_task(sweep_forever(output_dir), name="output-sweeper")
        # An account's browser is closed once idle, and sooner when the
        # container nears its memory limit - left open, nine of them took the
        # server into swap for a day (core/idle.py).
        reaper_task = asyncio.create_task(reap_forever(), name="browser-reaper")
        # `docker kill -s USR2 <gateway>` logs every asyncio task's stack. The
        # USR1 dump (faulthandler) shows threads only, and the hangs worth
        # finding are coroutines - an upload waiting on an account's browser
        # slot for over an hour showed nothing at all there (nova, 2026-10-18).
        with contextlib.suppress(NotImplementedError, RuntimeError, ValueError):
            asyncio.get_running_loop().add_signal_handler(signal.SIGUSR2, dump_tasks)
        # Mounted wrappers answer requests without going through their runtime,
        # so their lifespans (stores, job workers) are started here, not on the
        # first health probe.
        for service in MOUNTED:
            try:
                await app.state.services[service.slug].start()
            except Exception as exc:  # noqa: BLE001 - never delay the boot
                logger.warning(f"Could not start the {service.slug} wrapper: {exc}")
        warmup = None
        if _warm_up_on_startup():
            # Start the Firefox-backed wrappers now instead of on first request, so
            # a gateway booted with Firefox closed opens the provider tabs and comes
            # up authenticated. Backgrounded and failure-swallowing: none of this may
            # delay or break the boot.
            warmup = asyncio.create_task(
                _start_firefox_backed(app.state.services), name="firefox-warm-up"
            )
        try:
            yield
        finally:
            sweeper_task.cancel()
            reaper_task.cancel()
            if warmup is not None:
                warmup.cancel()
            await keepalive.stop()
            display = getattr(app.state, "display", None)
            if display is not None:
                await display.close()
            for runtime in app.state.services.values():
                await runtime.close()
            history.close()

    app = FastAPI(
        title="Home Lab gateway",
        version="0.1.0",
        lifespan=lifespan,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )
    merged_openapi = build_openapi()
    app.openapi = lambda: merged_openapi
    app.state.gateway_settings = settings

    # Each chat provider's OpenAI-compatible routes (`/<provider>/v1/chat/
    # completions`, `/<provider>/v1/conversations`). Registered before the
    # catch-all proxy below, so they answer those exact paths; every other path
    # under a prefix still goes to the wrapper.
    app.include_router(openai_router)
    # The operator surface: roster, session import, display sessions. Its own
    # routes for the same reason as the extension socket below - the VNC
    # bridge is a WebSocket the proxy cannot carry.
    # Nova Browser's dev tool, before the rest of /admin.
    app.include_router(nova_router)
    app.include_router(nova_page_router)
    app.include_router(admin_router)
    app.include_router(admin_ws_router)
    app.add_exception_handler(OpenAIError, handle_openai_error)
    app.add_exception_handler(RequestValidationError, handle_validation)

    @app.get("/", include_in_schema=False)
    async def index() -> dict[str, Any]:
        return {
            "docs": "/docs",
            "openapi": "/openapi.json",
            "services": {
                service.slug: f"/{service.slug}" for service in SERVICES
            },
            # Each chat provider is its own OpenAI-compatible API: use one of
            # these as an OpenAI SDK's base_url.
            "openai_base_urls": {
                **{slug: f"/{slug}/v1" for slug in CHAT_SERVICES},
                # Served natively by its wrapper (streaming, images, tools).
                "antigravity": "/antigravity/v1",
            },
        }

    @app.get("/health", include_in_schema=False)
    async def health(request: Request) -> dict[str, Any]:
        """The gateway is up; `providers` is each chat provider as of the last
        keep-alive round (`signed_out: true` is the one state needing a person)."""
        keepalive = getattr(request.app.state, "keepalive", None)
        return {
            "status": "ok",
            "services": [service.slug for service in SERVICES],
            "providers": keepalive.status if keepalive is not None else {},
            "keepalive_rounds": keepalive.rounds if keepalive is not None else 0,
        }

    async def proxy(request: Request, service: str, path: str = "") -> Response:
        if service not in SERVICE_BY_SLUG:
            raise HTTPException(status_code=404, detail="Unknown service")

        target = f"/{path.lstrip('/')}"
        if request.url.query:
            target = f"{target}?{request.url.query}"
        headers = {
            name: value
            for name, value in request.headers.items()
            if name.lower() not in HOP_BY_HOP_HEADERS | {"host", "content-length"}
        }
        runtime: ServiceRuntime = request.app.state.services[service]
        try:
            await runtime.start()
            response = await runtime.client.request(
                request.method,
                target,
                headers=headers,
                content=await request.body(),
            )
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"{service} wrapper is unavailable: {exc}",
            ) from exc
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail=f"{service} wrapper failed to start: {exc}",
            ) from exc

        response_headers = {
            name: value
            for name, value in response.headers.items()
            if name.lower() not in HOP_BY_HOP_HEADERS | {"content-length"}
        }
        return Response(
            content=response.content,
            status_code=response.status_code,
            headers=response_headers,
            media_type=response.headers.get("content-type"),
        )

    # Streaming wrappers are mounted as ASGI, ahead of the catch-all proxy.
    for service in MOUNTED:
        app.mount(f"/{service.slug}", service.app)

    methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]
    app.add_api_route(
        "/{service}",
        proxy,
        methods=methods,
        include_in_schema=False,
    )
    app.add_api_route(
        "/{service}/{path:path}",
        proxy,
        methods=methods,
        include_in_schema=False,
    )
    return app


app = create_app()
