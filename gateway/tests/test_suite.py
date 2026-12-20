import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from gateway.main import _start_firefox_backed, create_app
from gateway.openapi import build_openapi
from gateway.services import FIREFOX_BACKED, SERVICES
from wrappers.gemini.config import Settings
from wrappers.gemini.main import create_app as create_gemini_app


def test_combined_openapi_contains_all_services() -> None:
    spec = build_openapi()

    assert "/gemini/v1/generate" in spec["paths"]
    assert "/chatgpt/v1/chat/completions" in spec["paths"]
    assert "/qwen/v1/video" in spec["paths"]
    # Gemini and Qwen chat completion were removed on purpose.
    assert "/gemini/v1/chat/completions" not in spec["paths"]
    assert "/qwen/v1/chat/completions" not in spec["paths"]
    # The removed wrappers must leave no routes behind.
    assert not [
        p
        for p in spec["paths"]
        if p.startswith(
            ("/perplexity", "/deepseek", "/perchance", "/copilot", "/flowmusic", "/google-ai-mode")
        )
    ]
    # Flow's surface is deliberately narrow: text->video, text+image->video and
    # text->image, plus the account list. /v1/models and /v1/media were dropped
    # with the tRPC backend that served them.
    assert "/flow/v1/video" in spec["paths"]
    assert "/flow/v1/accounts" in spec["paths"]
    assert not [p for p in spec["paths"] if p.startswith(("/flow/v1/models", "/flow/v1/media"))]
    # YouTube Studio: writes are jobs, reads come back from Studio's own data.
    for path in (
        "/youtube/v1/channels",
        "/youtube/v1/uploads",
        "/youtube/v1/uploads/{job_id}",
        "/youtube/v1/videos/{video_id}",
        "/youtube/v1/videos/{video_id}/analytics",
        "/youtube/v1/channels/{channel_id}/analytics",
        "/youtube/v1/limits",
        "/youtube/v1/pacing",
        "/facebook/v1/pages",
        "/facebook/v1/reels",
        "/facebook/v1/posts",
        "/facebook/v1/posts/{post_id}",
        "/facebook/v1/pages/{page_id}/insights",
    ):
        assert path in spec["paths"], path
    assert len(spec["paths"]) == len(set(spec["paths"]))


def test_gateway_routes_to_in_process_service() -> None:
    # Deterministic without pinning anything: no Firefox profile holds a Qwen
    # session in a test, so the wrapper reports unavailable rather than ready.
    app = create_app()
    with TestClient(app) as client:
        response = client.get("/qwen/health")

    # The gateway forwarded to the in-process wrapper, which reported honestly -
    # an unmounted prefix would 404 here rather than 503.
    assert response.status_code == 503
    assert response.json()["detail"]


def test_gateway_allows_browser_cors_preflight() -> None:
    app = create_app()
    with TestClient(app) as client:
        response = client.options(
            "/qwen/health",
            headers={
                "Origin": "http://localhost:3000",
                "Access-Control-Request-Method": "GET",
            },
        )

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "*"


def test_committed_openapi_matches_generated_file() -> None:
    with open("openapi.json", encoding="utf-8") as handle:
        committed = json.load(handle)

    assert committed == build_openapi()


def test_gemini_health_reports_503_without_a_browser_session(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # No Firefox session and no .env cookies: the wrapper must still start and say why.
    monkeypatch.setattr(
        "wrappers.gemini.session.load_gemini_cookies", lambda: None
    )
    app = create_gemini_app(
        Settings(_env_file=None, OUTPUT_DIR=tmp_path, GEMINI_COOKIE_PATH=tmp_path / "cookies")
    )

    with TestClient(app) as client:
        response = client.get("/health")
        generate = client.post("/v1/generate", json={"prompt": "hello"})

    assert response.status_code == 503
    assert response.json()["status"] == "degraded"
    assert "gemini.google.com in Firefox" in response.json()["error"]

    # No session at all is the signed-out case - typed, so callers can tell it
    # from a transient outage.
    assert generate.status_code == 401
    assert generate.json()["code"] == "signed_out"
    assert "gemini.google.com in Firefox" in generate.json()["detail"]


@pytest.mark.asyncio
async def test_startup_warms_up_every_browser_backed_wrapper(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Going through /health is what makes each wrapper re-read its session; a
    # bare `start()` would do nothing for one that has no lifespan.
    checked: list[str] = []

    async def record(runtime) -> object:
        checked.append(runtime.app.title)
        return SimpleNamespace(status_code=200, json=dict)

    monkeypatch.setattr("gateway.main._check_session", record)
    runtimes = {
        service.slug: SimpleNamespace(app=service.app) for service in SERVICES
    }

    await _start_firefox_backed(runtimes)

    assert len(checked) == len(FIREFOX_BACKED)
    # Only the wrappers whose credential really is a Firefox profile. AI Mode
    # reads the user's Chrome through the extension instead, and opening Firefox
    # for it would achieve nothing.
    assert any("Gemini" in title for title in checked)
    assert not any("Google AI Mode" in title for title in checked)


@pytest.mark.asyncio
async def test_a_wrapper_that_cannot_start_does_not_stop_the_others(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Startup recovery runs in the background and must never break the boot.
    checked: list[str] = []

    async def record(runtime) -> object:
        if "Gemini" in runtime.app.title:
            raise RuntimeError("no browser here")
        checked.append(runtime.app.title)
        return SimpleNamespace(status_code=200, json=dict)

    monkeypatch.setattr("gateway.main._check_session", record)
    runtimes = {
        service.slug: SimpleNamespace(app=service.app) for service in SERVICES
    }

    await _start_firefox_backed(runtimes)

    assert len(checked) == len(FIREFOX_BACKED) - 1
