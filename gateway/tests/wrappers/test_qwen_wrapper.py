import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from wrappers.qwen.client import BrowserUnavailableError
from wrappers.qwen.config import Settings
from wrappers.qwen.main import create_app


class FakeBrowser:
    """Implements the QwenBrowser protocol so tests need no real browser."""

    start_error: str | None = None
    id = "default"
    account = None

    def __init__(
        self,
        *,
        ready: bool = True,
        images: list | None = None,
        videos: list | None = None,
        text: str = "hello",
        video_error: str | None = None,
    ) -> None:
        self.ready = ready
        self.images = images or []
        self.videos = videos or []
        self.video_error = video_error
        self.text = text
        self.calls: list[dict[str, Any]] = []


    async def start(self) -> None:
        if not self.ready:
            raise BrowserUnavailableError("no signed-in Qwen session")

    async def close(self) -> None:
        pass

    async def health(self) -> dict[str, Any]:
        return {
            "status": "ok" if self.ready else "unavailable",
            "ready": self.ready,
            "provider": "qwen-web",
            "detail": None if self.ready else "no signed-in Qwen session",
        }

    async def ask(
        self, message: str, *, mode: str = "chat", image=None
    ) -> dict[str, Any]:
        self.calls.append({"message": message, "mode": mode})
        return {
            "url": "https://chat.qwen.ai/c/abc",
            "text": self.text,
            "links": [{"text": "Source", "href": "https://example.com"}],
            "images": self.images,
            "videos": self.videos,
        }

    async def generate_video(self, prompt: str, image=None) -> dict[str, Any]:
        self.calls.append({"video": prompt, "image": image})
        if self.video_error:
            raise RuntimeError(self.video_error)
        return {"text": self.text, "videos": self.videos, "images": [], "links": []}



def build(tmp_path: Path, browser: FakeBrowser) -> TestClient:
    return TestClient(create_app(Settings(_env_file=None, OUTPUT_DIR=tmp_path), browser=browser))


def test_chat_completion_is_gone(tmp_path: Path) -> None:
    # Removed on purpose: Qwen is kept for images, video and search only.
    with build(tmp_path, FakeBrowser()) as client:
        assert client.post("/v1/chat/completions", json={"messages": []}).status_code == 404


def test_search_forwards_the_search_mode(tmp_path: Path) -> None:
    browser = FakeBrowser()
    with build(tmp_path, browser) as client:
        client.post("/v1/search", json={"query": "two"})

    assert [call["message"] for call in browser.calls] == ["two"]
    assert browser.calls[0]["mode"] == "search"


def test_image_generation_keeps_the_existing_response_shape(tmp_path: Path) -> None:
    browser = FakeBrowser(images=[{"url": "/files/cube.png", "revised_prompt": "A red cube"}])
    with build(tmp_path, browser) as client:
        response = client.post("/v1/images/generations", json={"prompt": "a red cube"})

    assert response.status_code == 200
    body = response.json()
    assert body["data"] == [{"url": "/files/cube.png", "revised_prompt": "A red cube"}]
    assert browser.calls[0]["mode"] == "image"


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
    assert browser.calls[0]["mode"] == "search"


def test_health_reports_503_when_no_session(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(ready=False)) as client:
        response = client.get("/health")

    assert response.status_code == 503
    assert response.json()["ready"] is False
    assert "no signed-in Qwen session" in response.json()["detail"]


def test_generation_returns_503_rather_than_hanging_without_a_session(tmp_path: Path) -> None:
    browser = FakeBrowser(ready=False)

    async def failing_ask(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        raise BrowserUnavailableError("no signed-in Qwen session")

    browser.ask = failing_ask  # type: ignore[method-assign]
    with build(tmp_path, browser) as client:
        response = client.post("/v1/search", json={"query": "hi"})

    assert response.status_code == 503
    assert "no signed-in Qwen session" in response.json()["detail"]








def test_files_route_rejects_traversal_and_serves_saved_images(tmp_path: Path) -> None:
    (tmp_path / "cube.png").write_bytes(b"png-bytes")
    with build(tmp_path, FakeBrowser()) as client:
        assert client.get("/files/cube.png").content == b"png-bytes"
        assert client.get("/files/..%2F..%2Fetc%2Fpasswd").status_code == 404


def test_wrapper_api_key_is_enforced(tmp_path: Path) -> None:
    app = create_app(
        Settings(_env_file=None, OUTPUT_DIR=tmp_path, WRAPPER_API_KEY="secret"),
        browser=FakeBrowser(),
    )
    with TestClient(app) as client:
        assert client.post("/v1/search", json={"query": "hi"}).status_code == 401
        assert (
            client.post("/v1/search", json={"query": "hi"}, headers={"x-api-key": "secret"})
        ).status_code == 200


@pytest.mark.parametrize("route", ["/v1/images/generations", "/v1/search"])
def test_empty_prompts_are_rejected(tmp_path: Path, route: str) -> None:
    payload = {"prompt": ""} if "images" in route else {"query": ""}
    with build(tmp_path, FakeBrowser()) as client:
        assert client.post(route, json=payload).status_code == 422




def test_a_locked_profile_is_reported_as_such() -> None:
    from wrappers.qwen.client import QwenClient

    guidance = QwenClient._startup_guidance(
        RuntimeError("Firefox is already running, but is not responding.")
    )

    assert "locked by another process" in guidance
    assert "QWEN_PROFILE_DIR" in guidance


# -- video jobs ------------------------------------------------------------


def poll_until_done(client: TestClient, job_id: str, tries: int = 50) -> dict:
    for _ in range(tries):
        body = client.get(f"/v1/video/{job_id}").json()
        if body["status"] not in {"queued", "running"}:
            return body
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} never finished: {body}")


def test_video_returns_a_job_then_completes_with_the_asset(tmp_path: Path) -> None:
    browser = FakeBrowser(
        videos=[{"url": "/files/clip.mp4", "revised_prompt": "A puppy"}], text="Here it is."
    )
    with build(tmp_path, browser) as client:
        created = client.post("/v1/video", json={"prompt": "a puppy on a lawn"})
        assert created.status_code == 202
        assert created.json()["status"] in {"queued", "running"}

        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "completed"
    assert done["assets"] == [{"url": "/files/clip.mp4", "revised_prompt": "A puppy"}]
    assert done["prompt"] == "a puppy on a lawn"
    assert browser.calls[0]["video"] == "a puppy on a lawn"


def test_video_job_records_the_upstream_failure(tmp_path: Path) -> None:
    browser = FakeBrowser(video_error="daily video quota exhausted")
    with build(tmp_path, browser) as client:
        created = client.post("/v1/video", json={"prompt": "a puppy"})
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "failed"
    # Qwen's own wording has to survive to the caller.
    assert "daily video quota exhausted" in done["error"]


def test_video_job_reports_when_no_video_came_back(tmp_path: Path) -> None:
    browser = FakeBrowser(videos=[], text="I can't create videos right now.")
    with build(tmp_path, browser) as client:
        created = client.post("/v1/video", json={"prompt": "a puppy"})
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "failed"
    assert "I can't create videos right now." in done["error"]


def test_unknown_video_job_is_404(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser()) as client:
        assert client.get("/v1/video/nope").status_code == 404


def test_video_is_refused_without_a_session(tmp_path: Path) -> None:
    # No job id should be handed out for work that cannot run.
    with build(tmp_path, FakeBrowser(ready=False)) as client:
        response = client.post("/v1/video", json={"prompt": "a puppy"})

    assert response.status_code == 503
    assert "no signed-in Qwen session" in response.json()["detail"]


# -- session ---------------------------------------------------------------


class FakeCookie:
    def __init__(self, name: str, value: str, domain: str, expired: bool = False) -> None:
        self.name, self.value, self.domain = name, value, domain
        self.path = "/"
        self._expired = expired

    def is_expired(self) -> bool:
        return self._expired


def test_session_keeps_each_cookie_on_its_original_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Qwen's cookies span .qwen.ai and chat.qwen.ai and it checks both.
    import browser_cookie3 as bc3

    from wrappers.qwen import session as session_module

    monkeypatch.setattr(
        session_module, "discover_firefox_profiles", lambda **_: [Path("/p/cookies.sqlite")]
    )
    monkeypatch.setattr(session_module, "read_local_storage", lambda profile, origin, key: "jwt-token")
    monkeypatch.setattr(
        bc3,
        "firefox",
        lambda cookie_file, domain_name="": [
            FakeCookie("token", "t", ".qwen.ai"),
            FakeCookie("acw_tc", "w", "chat.qwen.ai"),
            FakeCookie("stale", "s", ".qwen.ai", expired=True),
        ],
    )

    found = session_module.load_qwen_session()

    assert found is not None
    assert found.token == "jwt-token"
    assert {c["name"]: c["domain"] for c in found.cookies} == {
        "token": ".qwen.ai",
        "acw_tc": "chat.qwen.ai",
    }
    assert found.source == "firefox:/p"


def test_session_requires_the_local_storage_token(monkeypatch: pytest.MonkeyPatch) -> None:
    # Cookies alone leave Qwen's app signed out, so a profile without the token
    # is not a usable session.
    from wrappers.qwen import session as session_module

    monkeypatch.setattr(
        session_module, "discover_firefox_profiles", lambda **_: [Path("/p/cookies.sqlite")]
    )
    monkeypatch.setattr(session_module, "read_local_storage", lambda profile, origin, key: None)

    assert session_module.load_qwen_session() is None






@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("Thinking completed\nPONG", "PONG"),
        ("Thought for 3s\nThe answer is 42.", "The answer is 42."),
        ("A plain answer", "A plain answer"),
        # Nothing after the marker: keep what there is rather than blanking it.
        ("Thinking completed", "Thinking completed"),
        ("", ""),
    ],
)
def test_reasoning_preamble_is_stripped(raw: str, expected: str) -> None:
    from wrappers.qwen.client import _strip_thinking

    assert _strip_thinking(raw) == expected


@pytest.mark.parametrize(
    ("data", "expected"),
    [
        (b"\x00\x00\x00\x20ftypisom", ".mp4"),
        (b"\x1a\x45\xdf\xa3rest", ".webm"),
        (b"\xff\xd8\xff\xe0rest", ".jpeg"),
        (b"\x89PNG\r\n\x1a\nrest", ".png"),
        (b"not-media", None),
    ],
)
def test_media_type_comes_from_magic_bytes(data: bytes, expected: str | None) -> None:
    from wrappers.qwen.client import _media_extension

    assert _media_extension(data) == expected




@pytest.mark.parametrize(
    ("src", "generated"),
    [
        # The spinner Qwen shows *while* an image renders is itself an <img>;
        # counting it as the result ended the wait early and returned nothing.
        (
            "https://assets.alicdn.com/g/qwenweb/qwen-chat-fe/0.2.89/static/images/image-generating-ico.png",
            False,
        ),
        ("https://cdn.qwen.ai/output/generated-image.png", True),
        ("data:image/png;base64,AAAA", True),
        ("blob:https://chat.qwen.ai/abc", True),
        ("/static/images/logo.svg", False),
        (None, False),
    ],
)
def test_ui_chrome_is_not_mistaken_for_generated_media(
    src: str | None, generated: bool
) -> None:
    from wrappers.qwen.client import _is_generated_media

    assert _is_generated_media(src) is generated


def test_video_accepts_a_source_image_for_image_to_video(tmp_path: Path) -> None:
    (tmp_path / "cube.png").write_bytes(b"\x89PNG\r\n\x1a\npayload")
    browser = FakeBrowser(videos=[{"url": "/files/clip.mp4", "revised_prompt": None}])
    with build(tmp_path, browser) as client:
        created = client.post(
            "/v1/video", json={"prompt": "animate it", "image": "/files/cube.png"}
        )
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "completed"
    # The resolved image reaches the browser client as a file it can upload.
    attached = browser.calls[0]["image"]
    assert attached is not None
    assert Path(attached).read_bytes().startswith(b"\x89PNG")


def test_video_rejects_an_unusable_source_image(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser()) as client:
        response = client.post(
            "/v1/video", json={"prompt": "animate it", "image": "/files/missing.png"}
        )

    assert response.status_code == 422
    assert "No such generated file" in response.json()["detail"]


def test_a_profile_missing_from_profiles_ini_still_counts(monkeypatch: pytest.MonkeyPatch) -> None:
    # Found live: current Firefox keeps some profiles only in its "Profile
    # Groups" store, and the Qwen login sat in one of them - so the wrapper
    # reported "not signed in" to a user who plainly was. Unlisted profiles are
    # searched too, after the listed ones.
    import browser_cookie3 as bc3

    from wrappers.qwen import session as session_module

    listed, unlisted = Path("/listed/cookies.sqlite"), Path("/unlisted/cookies.sqlite")

    def discover(*, include_unlisted: bool = False) -> list[Path]:
        return [listed, unlisted] if include_unlisted else [listed]

    monkeypatch.setattr(session_module, "discover_firefox_profiles", discover)
    monkeypatch.setattr(
        session_module,
        "read_local_storage",
        lambda profile, origin, key: "jwt" if profile == unlisted.parent else None,
    )
    monkeypatch.setattr(bc3, "firefox", lambda cookie_file, domain_name="": [])

    found = session_module.load_qwen_session()

    assert found is not None and found.source == "firefox:/unlisted"
