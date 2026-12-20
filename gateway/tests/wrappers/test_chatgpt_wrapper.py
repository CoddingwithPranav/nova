from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from wrappers.chatgpt.client import BrowserUnavailableError
from wrappers.chatgpt.config import Settings
from wrappers.chatgpt.main import create_app


class FakeBrowser:
    """Implements the ChatGptBrowser protocol so tests need no real browser."""

    start_error: str | None = None

    def __init__(
        self,
        *,
        ready: bool = True,
        images: list | None = None,
        text: str = "hello",
        id: str = "default",
    ) -> None:
        self.id = id
        self.account = None
        self.ready = ready
        self.images = images or []
        self.text = text
        self.calls: list[dict[str, Any]] = []

    async def start(self) -> None:
        if not self.ready:
            raise BrowserUnavailableError("no signed-in ChatGPT session")

    async def close(self) -> None:
        pass

    def state(self) -> dict[str, Any]:
        return {
            "account": self.id,
            "email": None,
            "label": self.id,
            "started": self.ready,
            "ready": self.ready,
            "authentication": "fake",
            "profile": None,
            "detail": None if self.ready else "no signed-in ChatGPT session",
        }

    async def health(self) -> dict[str, Any]:
        return {
            "status": "ok" if self.ready else "unavailable",
            "ready": self.ready,
            "provider": "chatgpt-web",
            "detail": None if self.ready else "no signed-in ChatGPT session",
        }

    async def models(self) -> list[dict[str, Any]]:
        return [{"id": "gpt-5-5", "object": "model", "owned_by": "openai"}]

    async def ask(
        self, message: str, *, web_search: bool = False, image: bool = False, attachment: Path | None = None
    ) -> dict[str, Any]:
        self.calls.append({"message": message, "search": web_search, "image": image, "attachment": attachment})
        return {
            "url": "https://chatgpt.com/c/abc",
            "text": self.text,
            "links": [{"text": "Source", "href": "https://example.com"}],
            "images": self.images,
        }


def build(tmp_path: Path, browser: FakeBrowser) -> TestClient:
    return TestClient(create_app(Settings(_env_file=None, OUTPUT_DIR=tmp_path), browser=browser))


def test_chat_completions_returns_openai_shape(tmp_path: Path) -> None:
    browser = FakeBrowser(text="PONG")
    with build(tmp_path, browser) as client:
        response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "Say PONG"}]})

    assert response.status_code == 200
    body = response.json()
    assert body["choices"][0]["message"]["content"] == "PONG"
    assert body["choices"][0]["message"]["role"] == "assistant"
    assert body["object"] == "chat.completion"
    assert body["links"] == [{"text": "Source", "href": "https://example.com"}]


def test_chat_completions_forwards_the_tool_flags(tmp_path: Path) -> None:
    browser = FakeBrowser()
    with build(tmp_path, browser) as client:
        client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "one"}]})
        client.post(
            "/v1/chat/completions",
            json={"messages": [{"role": "user", "content": "two"}], "web_search": True},
        )

    assert [call["message"] for call in browser.calls] == ["one", "two"]
    assert browser.calls[1]["search"] is True


def test_the_whole_conversation_reaches_the_composer(tmp_path: Path) -> None:
    # The bug this replaces: the API took a messages array and sent only the last
    # one, so a caller who posted a conversation got an answer that had never
    # seen it - and nothing said so.
    browser = FakeBrowser()
    with build(tmp_path, browser) as client:
        client.post(
            "/v1/chat/completions",
            json={
                "messages": [
                    {"role": "system", "content": "Be terse."},
                    {"role": "user", "content": "name a bird"},
                    {"role": "assistant", "content": "A robin."},
                    {"role": "user", "content": "and its colour?"},
                ]
            },
        )

    sent = browser.calls[0]["message"]
    assert "Be terse." in sent
    assert "name a bird" in sent
    assert "A robin." in sent
    # The turn being answered is last, which is what makes it read as the question.
    assert sent.rstrip().endswith("and its colour?")


def test_a_single_user_message_is_sent_verbatim(tmp_path: Path) -> None:
    # The common case must not acquire a "User:" preamble that could change how
    # the model reads it.
    browser = FakeBrowser()
    with build(tmp_path, browser) as client:
        client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "Say PONG"}]})

    assert browser.calls[0]["message"] == "Say PONG"


def test_a_conversation_too_long_for_the_composer_is_422(tmp_path: Path) -> None:
    # Silently truncating is the one thing this must not do.
    browser = FakeBrowser()
    with build(tmp_path, browser) as client:
        response = client.post(
            "/v1/chat/completions",
            json={"messages": [{"role": "user", "content": "x" * 40_000}]},
        )

    assert response.status_code == 422
    assert "32" in response.json()["detail"]
    assert browser.calls == []


def test_image_generation_keeps_the_existing_response_shape(tmp_path: Path) -> None:
    browser = FakeBrowser(images=[{"url": "/files/cube.png", "revised_prompt": "A red cube"}])
    with build(tmp_path, browser) as client:
        response = client.post("/v1/images/generations", json={"prompt": "a red cube"})

    assert response.status_code == 200
    body = response.json()
    assert body["data"] == [{"url": "/files/cube.png", "revised_prompt": "A red cube"}]
    assert browser.calls[0]["image"] is True


def test_image_editing_attaches_the_source_picture(tmp_path: Path) -> None:
    """Image + prompt -> image: the picture is resolved (base64 here), written
    beside the outputs, and handed to the browser to attach before the prompt."""
    import base64

    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    browser = FakeBrowser(images=[{"url": "/files/edited.png", "revised_prompt": "edited"}])
    with build(tmp_path, browser) as client:
        response = client.post(
            "/v1/images/generations",
            json={"prompt": "make the sky purple", "image": base64.b64encode(png).decode()},
        )

    assert response.status_code == 200, response.text
    call = browser.calls[0]
    assert call["image"] is True
    assert call["attachment"] is not None and call["attachment"].suffix == ".png"
    assert call["attachment"].read_bytes() == png
    assert (
        client.post("/v1/images/generations", json={"prompt": "x", "image": "bm90IGFuIGltYWdl"}).status_code == 422
    )


def test_image_generation_reports_when_the_tool_did_not_fire(tmp_path: Path) -> None:
    browser = FakeBrowser(images=[], text="I can't create images right now.")
    with build(tmp_path, browser) as client:
        response = client.post("/v1/images/generations", json={"prompt": "a red cube"})

    assert response.status_code == 422
    assert "I can't create images right now." in response.json()["detail"]


def test_search_returns_answer_and_links(tmp_path: Path) -> None:
    browser = FakeBrowser(text="Today it rained.")
    with build(tmp_path, browser) as client:
        response = client.post("/v1/search", json={"query": "weather today"})

    body = response.json()
    assert body["answer"] == "Today it rained."
    assert body["links"][0]["href"] == "https://example.com"
    assert browser.calls[0]["search"] is True


def test_health_reports_503_when_no_session(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(ready=False)) as client:
        response = client.get("/health")

    assert response.status_code == 503
    assert response.json()["ready"] is False
    assert "no signed-in ChatGPT session" in response.json()["detail"]


def test_generation_returns_503_rather_than_hanging_without_a_session(tmp_path: Path) -> None:
    browser = FakeBrowser(ready=False)

    async def failing_ask(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        raise BrowserUnavailableError("no signed-in ChatGPT session")

    browser.ask = failing_ask  # type: ignore[method-assign]
    with build(tmp_path, browser) as client:
        response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})

    assert response.status_code == 503
    assert "no signed-in ChatGPT session" in response.json()["detail"]
    assert response.json()["code"] == "browser"








def test_files_route_rejects_traversal_and_serves_saved_images(tmp_path: Path) -> None:
    (tmp_path / "cube.png").write_bytes(b"png-bytes")
    with build(tmp_path, FakeBrowser()) as client:
        assert client.get("/files/cube.png").content == b"png-bytes"
        assert client.get("/files/..%2F..%2Fetc%2Fpasswd").status_code == 404


def test_models_are_listed_from_the_account(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser()) as client:
        body = client.get("/v1/models").json()

    assert body["object"] == "list"
    assert body["data"][0]["id"] == "gpt-5-5"


def test_wrapper_api_key_is_enforced(tmp_path: Path) -> None:
    app = create_app(
        Settings(_env_file=None, OUTPUT_DIR=tmp_path, WRAPPER_API_KEY="secret"),
        browser=FakeBrowser(),
    )
    with TestClient(app) as client:
        assert client.get("/v1/models").status_code == 401
        assert client.get("/v1/models", headers={"x-api-key": "secret"}).status_code == 200


@pytest.mark.parametrize("route", ["/v1/chat/completions", "/v1/search"])
def test_empty_prompts_are_rejected(tmp_path: Path, route: str) -> None:
    payload = {"messages": [{"role": "user", "content": ""}]} if "chat" in route else {"query": ""}
    with build(tmp_path, FakeBrowser()) as client:
        assert client.post(route, json=payload).status_code == 422


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (
            "https://please.untaint.us/?url=https%3A%2F%2Fwww.bbc.co.uk%2Fnews&utm_source=chatgpt.com",
            "https://www.bbc.co.uk/news",
        ),
        ("https://example.com/a?b=1&utm_source=chatgpt.com", "https://example.com/a?b=1"),
        ("https://example.com/plain", "https://example.com/plain"),
        (None, None),
    ],
)
def test_citation_links_are_unwrapped(raw: str | None, expected: str | None) -> None:
    from wrappers.chatgpt.client import clean_link

    assert clean_link(raw) == expected


def test_a_locked_profile_is_reported_as_such() -> None:
    from wrappers.chatgpt.client import ChatGptClient

    guidance = ChatGptClient._startup_guidance(
        RuntimeError("Firefox is already running, but is not responding.")
    )

    assert "locked by another process" in guidance
    assert "CHATGPT_PROFILE_DIR" in guidance


def test_a_turn_with_only_its_heading_has_no_reply_text() -> None:
    # What a stalled generation looks like: the screen-reader heading and nothing
    # else. Anything beyond it - even a "Thinking" line - is progress.
    from wrappers.chatgpt.client import StalledReplyError, _reply_text

    assert _reply_text("ChatGPT said:") == ""
    assert _reply_text("  ChatGPT said:\n\n ") == ""
    assert _reply_text("ChatGPT said:\nThinking") == "Thinking"
    assert _reply_text("ChatGPT said:\n\n21") == "21"
    assert StalledReplyError.transient is True


# ── what a missing composer means ────────────────────────────────────────────


class _Locator:
    def __init__(self, present: bool) -> None:
        self.present = present
        self.first = self

    async def count(self) -> int:
        return 1 if self.present else 0

    async def is_visible(self) -> bool:
        return self.present


class _Page:
    """A page whose composer never appears, showing one of three things."""

    def __init__(self, *, url: str = "https://chatgpt.com/", showing: set[str] = frozenset(), title: str = "ChatGPT") -> None:
        self.url = url
        self.showing = showing
        self._title = title

    async def goto(self, url: str, **_: object) -> None:
        return None

    async def wait_for_selector(self, selector: str, **_: object) -> None:
        from core.nova_browser import TimeoutError as PlaywrightTimeoutError

        raise PlaywrightTimeoutError("no composer")

    def locator(self, selector: str) -> _Locator:
        return _Locator(any(marker in selector for marker in self.showing))

    async def title(self) -> str:
        return self._title


def _client(tmp_path: Path):
    from wrappers.chatgpt.client import ChatGptClient

    return ChatGptClient(output_dir=tmp_path, profile_dir=tmp_path / "p", timeout=0.01)


async def test_a_login_page_without_a_composer_is_signed_out(tmp_path: Path) -> None:
    from core.errors import SignedOutError

    with pytest.raises(SignedOutError, match="Sign in"):
        await _client(tmp_path)._goto_home(_Page(showing={"Log in"}))


async def test_a_cloudflare_page_without_a_composer_names_the_challenge(tmp_path: Path) -> None:
    from wrappers.chatgpt.client import BrowserUnavailableError

    with pytest.raises(BrowserUnavailableError, match="Fix challenge"):
        await _client(tmp_path)._goto_home(_Page(showing={"challenge-running"}))
    with pytest.raises(BrowserUnavailableError, match="Cloudflare is challenging"):
        await _client(tmp_path)._goto_home(_Page(title="Just a moment..."))


async def test_an_unknown_page_without_a_composer_says_so(tmp_path: Path) -> None:
    from wrappers.chatgpt.client import BrowserUnavailableError

    with pytest.raises(BrowserUnavailableError, match="neither a login form nor a Cloudflare challenge"):
        await _client(tmp_path)._goto_home(_Page())
