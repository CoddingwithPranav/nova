import asyncio
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from wrappers.flow.budget import commit_current_reservation
from wrappers.flow.client import BrowserUnavailableError, OutOfCreditsError
from wrappers.flow.config import Settings
from wrappers.flow.main import create_app
from wrappers.flow.pool import AccountPool


class FakeBrowser:
    """Implements the FlowBrowser protocol so tests need no real browser."""

    start_error: str | None = None

    def __init__(
        self,
        *,
        ready: bool = True,
        videos: list | None = None,
        text: str = "",
        error: str | None = None,
        slow: bool = False,
        id: str = "acct",
        credits: int | None = 100,
    ) -> None:
        self.id = id
        self._credits = credits
        self.account = SimpleNamespace(
            id=id,
            label=id,
            email=f"{id}@example.com",
            cookie_file=Path("/tmp/fake/cookies.sqlite"),
        )
        self.project_url = "https://flow.google.com/project/fake"
        self.ready = ready
        self.videos = videos or []
        self.text = text
        self.error = error
        self.slow = slow
        self.submit_fails = False
        self.broke = False
        self.calls: list[dict[str, Any]] = []

    async def start(self) -> None:
        if not self.ready:
            raise BrowserUnavailableError("no signed-in Flow session")

    async def close(self) -> None:
        pass

    async def generate_image(self, prompt: str, **_settings: Any) -> dict[str, Any]:
        self.calls.append({"image_prompt": prompt})
        if self.error:
            raise RuntimeError(self.error)
        return {"text": self.text, "videos": self.videos}

    async def credits(self) -> int | None:
        return self._credits

    def state(self) -> dict[str, Any]:
        return {
            "account": self.id,
            "email": f"{self.id}@example.com",
            "label": self.id,
            "started": self.ready,
            "ready": self.ready,
            "authentication": "fake",
            "project_url": "https://flow.google.com/project/fake",
            "profile": "/tmp/fake",
            "detail": self.start_error
            or (None if self.ready else "no signed-in Flow session"),
        }

    async def health(self) -> dict[str, Any]:
        return {
            "status": "ok" if self.ready else "unavailable",
            "ready": self.ready,
            "provider": "google-flow",
            "detail": None if self.ready else "no signed-in Flow session",
        }

    async def generate_video(
        self,
        prompt: str,
        image: Path | None = None,
        mode: str = "agent",
        **settings: Any,
    ) -> dict[str, Any]:
        self.calls.append(
            {
                "prompt": prompt,
                "image": image,
                "mode": mode,
                **settings,
            }
        )
        if self.submit_fails:
            # Failed before anything reached Flow: no slot may be spent.
            raise BrowserUnavailableError("the upload failed")
        if self.broke:
            # What the real client raises before touching the composer.
            raise OutOfCreditsError(
                f"Flow account {self.id} is out of credits (5 left, 20 needed "
                "for a video). Nothing was submitted; another account takes the job."
            )
        # What the real client does the moment it clicks Create.
        commit_current_reservation()
        if self.slow:
            raise TimeoutError("Flow did not finish the video in time.")
        if self.error:
            raise RuntimeError(self.error)
        return {"text": self.text, "videos": self.videos}


def fake_account(profile_dir: Path, *, cookies: Path | None = None):
    """A Account pointing at throwaway directories."""
    from core.accounts import Account

    return Account(
        id="acct",
        label="test",
        cookie_file=cookies or (profile_dir.parent / "firefox" / "cookies.sqlite"),
        profile_dir=profile_dir,
        email="tester@example.com",
        extra={"project_url": "https://flow.google.com/project/abc"},
    )


def build(tmp_path: Path, *browsers: FakeBrowser, **overrides) -> TestClient:
    # The pause between two videos of a batch off, for the same reason as the
    # pacing below; a test that wants it passes its own.
    overrides.setdefault("FLOW_VIDEO_GAP_MIN_SECONDS", 0)
    overrides.setdefault("FLOW_VIDEO_GAP_MAX_SECONDS", 0)
    settings = Settings(_env_file=None, OUTPUT_DIR=tmp_path, **overrides)
    # Pacing off: the real 0.5-1.5s gap between submissions is an anti-rejection
    # measure against Flow, and would only make the suite slow.
    pool = AccountPool.of(list(browsers) or [FakeBrowser()], pacing=(0, 0))
    return TestClient(create_app(settings, pool=pool))


def poll_until_done(client: TestClient, job_id: str, tries: int = 60) -> dict:
    for _ in range(tries):
        body = client.get(f"/v1/video/{job_id}").json()
        if body["status"] not in {"queued", "running"}:
            return body
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} never finished: {body}")


def test_video_job_completes_with_the_saved_clip(tmp_path: Path) -> None:
    browser = FakeBrowser(videos=[{"url": "/files/clip.mp4", "revised_prompt": None}])
    with build(tmp_path, browser) as client:
        created = client.post("/v1/video", json={"prompt": "a puppy on a lawn"})
        assert created.status_code == 202
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "completed"
    assert done["assets"] == [{"url": "/files/clip.mp4", "revised_prompt": None}]
    assert browser.calls[0]["prompt"] == "a puppy on a lawn"


def test_video_job_records_the_upstream_failure(tmp_path: Path) -> None:
    browser = FakeBrowser(error="Veo credit balance exhausted")
    with build(tmp_path, browser) as client:
        created = client.post("/v1/video", json={"prompt": "a puppy"})
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "failed"
    # Flow's own wording has to survive to the caller.
    assert "Veo credit balance exhausted" in done["error"]


def test_an_account_out_of_credits_hands_the_job_to_the_next_one(
    tmp_path: Path,
) -> None:
    """Nothing was submitted on the broke account, so the job simply moves on."""
    broke = FakeBrowser(id="broke")
    broke.broke = True
    flush = FakeBrowser(
        id="flush", videos=[{"url": "/files/clip.mp4", "revised_prompt": None}]
    )
    with build(tmp_path, broke, flush) as client:
        job = poll_until_done(
            client, client.post("/v1/video", json={"prompt": "a"}).json()["id"]
        )
        assert job["status"] == "completed", job
        assert job["account"] == "flush"
        assert [c["prompt"] for c in broke.calls] == ["a"]
        assert [c["prompt"] for c in flush.calls] == ["a"]

        # Rested, and out of the budget's count, until credits come back.
        limits = client.get("/v1/limits").json()
        by_id = {row["account"]: row for row in limits["accounts"]}
        assert by_id["broke"]["usable"] is False
        assert limits["usable_accounts"] == 1

        # A job pinned to it waits for it rather than silently swapping accounts.
        pinned = client.post("/v1/video", json={"prompt": "b", "account": "broke"})
        body = client.get(f"/v1/video/{pinned.json()['id']}").json()
        assert body["status"] == "queued"
        assert "'broke'" in body["waiting_for"]


def test_a_rejected_generation_cools_the_account_and_the_next_job_avoids_it(
    tmp_path: Path,
) -> None:
    # The grid tile Flow shows for a profile it has flagged, verbatim. The
    # client raises it the moment the tile appears (GenerationFailedError) and
    # the pool recognises the wording as a rejection.
    benched = FakeBrowser(
        id="benched",
        error="Flow failed the generation: Failed We noticed some unusual activity. "
        "Please visit the Help Center for more information. You have not been "
        "charged for this generation.",
    )
    healthy = FakeBrowser(
        id="healthy", videos=[{"url": "/files/clip.mp4", "revised_prompt": None}]
    )
    with build(tmp_path, benched, healthy) as client:
        first = poll_until_done(
            client,
            client.post("/v1/video", json={"prompt": "a", "account": "benched"}).json()[
                "id"
            ],
        )
        assert first["status"] == "failed"
        assert "unusual activity" in first["error"]

        limits = client.get("/v1/limits").json()
        by_id = {row["account"]: row for row in limits["accounts"]}
        assert by_id["benched"]["usable"] is False
        assert by_id["healthy"]["usable"] is True
        assert limits["usable_accounts"] == 1

        # Unpinned work now lands on the account Google has not flagged.
        second = poll_until_done(
            client, client.post("/v1/video", json={"prompt": "b"}).json()["id"]
        )
        assert second["status"] == "completed"
        assert second["account"] == "healthy"


def test_video_job_times_out_naming_the_setting(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(slow=True)) as client:
        created = client.post("/v1/video", json={"prompt": "a puppy"})
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "timed_out"
    assert "did not finish the video in time" in done["error"]


def test_video_job_reports_when_no_clip_came_back(tmp_path: Path) -> None:
    browser = FakeBrowser(videos=[], text="Flow is busy right now.")
    with build(tmp_path, browser) as client:
        created = client.post("/v1/video", json={"prompt": "a puppy"})
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "failed"
    assert "Flow is busy right now." in done["error"]


def test_image_to_video_passes_the_resolved_file(tmp_path: Path) -> None:
    (tmp_path / "cube.png").write_bytes(b"\x89PNG\r\n\x1a\npayload")
    browser = FakeBrowser(videos=[{"url": "/files/clip.mp4", "revised_prompt": None}])
    with build(tmp_path, browser) as client:
        created = client.post(
            "/v1/video", json={"prompt": "animate it", "image": "/files/cube.png"}
        )
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "completed"
    attached = browser.calls[0]["image"]
    assert attached is not None
    assert Path(attached).read_bytes().startswith(b"\x89PNG")


def test_a_last_frame_reaches_the_browser_beside_the_first(tmp_path: Path) -> None:
    # Frames mode's End slot: animate from one picture to another.
    (tmp_path / "start.png").write_bytes(b"\x89PNG\r\n\x1a\nstart")
    (tmp_path / "end.png").write_bytes(b"\x89PNG\r\n\x1a\nend")
    browser = FakeBrowser(videos=[{"url": "/files/clip.mp4", "revised_prompt": None}])
    with build(tmp_path, browser) as client:
        created = client.post(
            "/v1/video",
            json={"prompt": "the bud opens", "image": "/files/start.png", "last_frame": "/files/end.png"},
        )
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "completed"
    call = browser.calls[0]
    assert Path(call["image"]).read_bytes().endswith(b"start")
    assert Path(call["last_frame"]).read_bytes().endswith(b"end")
    assert "images" not in call


def test_references_reach_the_browser_as_ingredients_each_under_its_own_name(tmp_path: Path) -> None:
    for name in ("sheet", "place", "prop"):
        (tmp_path / f"{name}.png").write_bytes(b"\x89PNG\r\n\x1a\n" + name.encode())
    browser = FakeBrowser(videos=[{"url": "/files/clip.mp4", "revised_prompt": None}])
    with build(tmp_path, browser) as client:
        created = client.post(
            "/v1/video",
            json={"prompt": "she walks in", "images": ["/files/sheet.png", "/files/place.png", "/files/prop.png"]},
        )
        done = poll_until_done(client, created.json()["id"])

    assert done["status"] == "completed"
    references = browser.calls[0]["images"]
    assert [Path(path).read_bytes()[8:] for path in references] == [b"sheet", b"place", b"prop"]
    # The pickers find an upload by its file name, so no two may share one.
    assert len({Path(path).name for path in references}) == 3
    assert browser.calls[0]["image"] is None


def test_ingredients_and_frames_cannot_be_asked_for_together(tmp_path: Path) -> None:
    (tmp_path / "a.png").write_bytes(b"\x89PNG\r\n\x1a\na")
    with build(tmp_path, FakeBrowser()) as client:
        both = client.post("/v1/video", json={"prompt": "x", "image": "/files/a.png", "images": ["/files/a.png"]})
        four = client.post("/v1/video", json={"prompt": "x", "images": ["/files/a.png"] * 4})
        none = client.post("/v1/video", json={"prompt": "x", "images": []})

    assert both.status_code == 422
    assert "one mode per generation" in str(both.json()["detail"])
    assert four.status_code == 422
    assert none.status_code == 422


def test_unusable_source_image_is_rejected(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser()) as client:
        response = client.post(
            "/v1/video", json={"prompt": "animate it", "image": "/files/missing.png"}
        )

    assert response.status_code == 422
    assert "No such generated file" in response.json()["detail"]


def test_unknown_job_is_404(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser()) as client:
        assert client.get("/v1/video/nope").status_code == 404


def test_health_reports_503_without_a_session(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(ready=False)) as client:
        response = client.get("/health")

    assert response.status_code == 503
    assert "no signed-in Flow session" in response.json()["detail"]


def test_video_is_refused_without_a_session(tmp_path: Path) -> None:
    # No job id should be handed out for work that cannot run.
    with build(tmp_path, FakeBrowser(ready=False)) as client:
        response = client.post("/v1/video", json={"prompt": "a puppy"})

    assert response.status_code == 503


def test_files_route_rejects_traversal(tmp_path: Path) -> None:
    (tmp_path / "clip.mp4").write_bytes(b"bytes")
    with build(tmp_path, FakeBrowser()) as client:
        assert client.get("/files/clip.mp4").content == b"bytes"
        assert client.get("/files/..%2F..%2Fetc%2Fpasswd").status_code == 404


def test_wrapper_api_key_is_enforced(tmp_path: Path) -> None:
    app = create_app(
        Settings(_env_file=None, OUTPUT_DIR=tmp_path, WRAPPER_API_KEY="secret"),
        pool=AccountPool.of([FakeBrowser()], pacing=(0, 0)),
    )
    with TestClient(app) as client:
        assert client.get("/v1/video/x").status_code == 401
        assert (
            client.get("/v1/video/x", headers={"x-api-key": "secret"}).status_code
            == 404
        )


class FakeCookie:
    def __init__(
        self, name: str, value: str, domain: str, expired: bool = False
    ) -> None:
        self.name, self.value, self.domain = name, value, domain
        self.path = "/"
        self._expired = expired

    def is_expired(self) -> bool:
        return self._expired


def test_session_reads_labs_google_and_google_com(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Flow's session lives on labs.google; loading only google.com silently lands
    # on the marketing page, which is what broke the first implementation.
    import browser_cookie3 as bc3

    from wrappers.flow import session as session_module

    per_domain = {
        "labs.google": [
            FakeCookie("__Secure-next-auth.session-token", "tok", "labs.google"),
            FakeCookie("EMAIL", "a@b.c", "labs.google"),
        ],
        "google.com": [FakeCookie("__Secure-1PSID", "psid", ".google.com")],
    }
    monkeypatch.setattr(
        session_module,
        "discover_firefox_profiles",
        lambda **_kwargs: [Path("/p/cookies.sqlite")],
    )
    monkeypatch.setattr(
        bc3, "firefox", lambda cookie_file, domain_name="": per_domain[domain_name]
    )

    found = session_module.load_flow_session()

    assert found is not None
    assert {c["name"]: c["domain"] for c in found.cookies} == {
        "__Secure-next-auth.session-token": "labs.google",
        "EMAIL": "labs.google",
        "__Secure-1PSID": ".google.com",
    }


def test_the_google_sso_cookies_are_the_session_not_the_labs_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # This assertion is the inverse of what it used to be, deliberately. Flow's
    # app moved to flow.google.com, which is a different registrable domain from
    # labs.google and never receives `__Secure-next-auth.session-token` - sending
    # it is measurably indistinguishable from sending nothing. The Google SSO
    # cookies are what authenticate the app, so they alone are a usable session.
    import browser_cookie3 as bc3

    from wrappers.flow import session as session_module

    monkeypatch.setattr(
        session_module,
        "discover_firefox_profiles",
        lambda **_kwargs: [Path("/p/cookies.sqlite")],
    )
    monkeypatch.setattr(
        bc3,
        "firefox",
        lambda cookie_file, domain_name="": (
            [FakeCookie("__Secure-1PSID", "psid", ".google.com")]
            if domain_name == "google.com"
            else []
        ),
    )

    found = session_module.load_flow_session()

    assert found is not None
    assert [c["name"] for c in found.cookies] == ["__Secure-1PSID"]


def test_a_profile_with_no_google_session_is_not_an_account(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A profile that merely visited Flow is not signed in to it.
    import browser_cookie3 as bc3

    from wrappers.flow import session as session_module

    monkeypatch.setattr(
        session_module,
        "discover_firefox_profiles",
        lambda **_kwargs: [Path("/p/cookies.sqlite")],
    )
    monkeypatch.setattr(
        bc3,
        "firefox",
        lambda cookie_file, domain_name="": [FakeCookie("NID", "x", ".google.com")],
    )

    assert session_module.load_flow_session() is None


# -- opening Firefox on the request path ------------------------------------


def flow_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A FlowClient with the browser layer stubbed out."""
    from wrappers.flow import client as client_module

    return client_module.FlowClient(
        account=fake_account(tmp_path / "flow_profile"),
        output_dir=tmp_path / "out",
    )


@pytest.mark.asyncio
async def test_a_request_forces_the_warm_up_but_health_does_not(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # This is the bug: the gateway warms Flow at boot, which claims warm_up's
    # 300s per-URL cooldown. Every video request for the next five minutes was
    # then refused the launch, got launched=False, and failed with "sign in at
    # labs.google" without a tab ever being opened. A request is the user asking
    # for work, so it bypasses the cooldown; a health poll must not, or polling
    # health would spawn browsers.
    client = flow_client(tmp_path, monkeypatch)
    calls: list[dict] = []

    async def record(**kwargs) -> None:
        calls.append(kwargs)

    monkeypatch.setattr(client, "start", record)

    await client._ensure_ready()
    assert calls[-1]["force"] is True

    calls.clear()
    monkeypatch.setattr(client, "start", record)
    await client.health()
    assert calls[-1].get("force") is not True
    # And bounded, so /health can never hang on a full warm-up timeout.
    assert calls[-1]["wait"] is not None


@pytest.mark.asyncio
async def test_renewing_forces_the_warm_up_too(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # renew() runs *because* a request already failed, so a cooldown would only
    # guarantee the retry is as useless as the first attempt.

    client = flow_client(tmp_path, monkeypatch)
    seen: list[dict] = []

    async def fake_load(**kwargs):
        seen.append(kwargs)

    monkeypatch.setattr(client, "_load_session", fake_load)
    assert await client.renew() is False
    assert seen[-1]["force"] is True


@pytest.mark.asyncio
async def test_a_session_that_dies_mid_flight_is_renewed_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # start() returns early whenever a context exists and never re-validates the
    # cookies it injected, so a session that expires while the gateway is up used
    # to stay broken until a restart.
    from wrappers.flow import client as client_module

    client = flow_client(tmp_path, monkeypatch)
    monkeypatch.setattr(client, "_ensure_ready", lambda: asyncio.sleep(0))

    renewals: list[int] = []

    async def renew() -> bool:
        renewals.append(1)
        return True

    monkeypatch.setattr(client, "renew", renew)
    attempts: list[int] = []

    async def operation() -> str:
        attempts.append(1)
        if len(attempts) == 1:
            raise client_module.BrowserUnavailableError("Flow loaded signed out.")
        return "clip"

    assert await client._with_renew(operation) == "clip"
    assert len(attempts) == 2
    assert len(renewals) == 1


@pytest.mark.asyncio
async def test_a_dead_session_still_fails_fast(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from wrappers.flow import client as client_module

    client = flow_client(tmp_path, monkeypatch)
    monkeypatch.setattr(client, "_ensure_ready", lambda: asyncio.sleep(0))

    async def no_renew() -> bool:
        return False

    monkeypatch.setattr(client, "renew", no_renew)
    attempts: list[int] = []

    async def operation() -> str:
        attempts.append(1)
        raise client_module.BrowserUnavailableError("Flow loaded signed out.")

    with pytest.raises(client_module.BrowserUnavailableError):
        await client._with_renew(operation)
    # Single-shot: no retry storm against an account that is genuinely signed out.
    assert len(attempts) == 1


class FakePage:
    """Just enough of a Playwright Page for `_probe()` to close it."""

    async def close(self) -> None:
        pass


@pytest.mark.asyncio
async def test_probe_recovers_a_session_expired_on_start(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # This is the bug from the field: `start()` only checks the cookie *file* is
    # readable before launching, but Flow can still render signed-out (its
    # marketing page) once the browser actually loads the project - the file was
    # stale even though it existed. Previously this failed the account outright
    # and it stayed broken (retried in full, every request) until someone signed
    # in by hand. `_probe()` must force one Firefox refresh and retry.
    from wrappers.flow import client as client_module

    client = flow_client(tmp_path, monkeypatch)
    monkeypatch.setattr(
        client, "_new_page", lambda: asyncio.sleep(0, result=FakePage())
    )

    renewals: list[int] = []

    async def renew() -> bool:
        renewals.append(1)
        return True

    monkeypatch.setattr(client, "renew", renew)

    attempts: list[int] = []

    async def open_project(_page) -> None:
        attempts.append(1)
        if len(attempts) == 1:
            raise client_module.SessionExpiredError("Flow loaded signed out.")

    monkeypatch.setattr(client, "_open_project", open_project)

    await client._probe()

    assert len(attempts) == 2
    assert len(renewals) == 1


@pytest.mark.asyncio
async def test_probe_fails_fast_when_the_forced_renew_cannot_recover(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A genuinely dead account (needs a human to sign in) must not be retried
    # forever inside one start() call.
    from wrappers.flow import client as client_module

    client = flow_client(tmp_path, monkeypatch)
    monkeypatch.setattr(
        client, "_new_page", lambda: asyncio.sleep(0, result=FakePage())
    )

    async def no_renew() -> bool:
        return False

    monkeypatch.setattr(client, "renew", no_renew)

    attempts: list[int] = []

    async def open_project(_page) -> None:
        attempts.append(1)
        raise client_module.SessionExpiredError("Flow loaded signed out.")

    monkeypatch.setattr(client, "_open_project", open_project)

    with pytest.raises(client_module.SessionExpiredError):
        await client._probe()
    assert len(attempts) == 1


@pytest.mark.asyncio
async def test_renew_escalates_reread_then_rotate_then_firefox(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Cheapest first. The profile is the source of truth and is usually already
    # ahead; a rotation is one POST; opening Firefox is the last resort.
    from wrappers.flow import client as client_module
    from wrappers.flow.session import FlowSession

    client = flow_client(tmp_path, monkeypatch)
    installed: list[str] = []

    class Context:
        async def add_cookies(self, cookies) -> None:
            installed.append(
                next(c["value"] for c in cookies if c["name"] == "__Secure-1PSIDTS")
            )

    def jar(value: str) -> list[dict]:
        return [
            {"name": "__Secure-1PSID", "value": "psid", "domain": ".google.com"},
            {"name": "__Secure-1PSIDTS", "value": value, "domain": ".google.com"},
        ]

    client.context = Context()
    client._psidts = "stale"
    on_disk = {"value": "moved-on"}
    monkeypatch.setattr(
        client_module,
        "session_for",
        lambda f: FlowSession(cookies=jar(on_disk["value"]), profile_path=f),
    )
    warmed: list[bool] = []

    async def fake_load(**kwargs):
        warmed.append(kwargs["refresh"])
        return FlowSession(cookies=jar("from-firefox"), profile_path=tmp_path)

    monkeypatch.setattr(client, "_load_session", fake_load)

    async def rotated(_cookie_file):
        return jar("rotated")

    monkeypatch.setattr(client_module, "rotate", rotated)

    # 1. The profile already holds a newer value: just take it.
    assert await client.renew()
    assert installed == ["moved-on"] and warmed == []

    # 2. Nothing newer on disk: rotate.
    assert await client.renew()
    assert installed[-1] == "rotated" and warmed == []

    # 3. Rotation not possible (Firefox running, or Google refused): Firefox.
    async def refused(_cookie_file):
        return None

    monkeypatch.setattr(client_module, "rotate", refused)
    on_disk["value"] = "rotated"
    assert await client.renew()
    assert installed[-1] == "from-firefox" and warmed == [True]


@pytest.mark.asyncio
async def test_flows_browser_can_never_rotate_the_login_itself() -> None:
    # Measured: Google's page loads RotateCookiesPage within 3s. The value it
    # produced lived only in this browser's memory and superseded Firefox's.
    from wrappers.flow import client as client_module

    for url in (
        "https://accounts.google.com/RotateCookiesPage?og_pid=1&rot=3",
        "https://accounts.google.com/RotateCookies",
    ):
        assert client_module.ROTATION_ENDPOINT.match(url)
    assert not client_module.ROTATION_ENDPOINT.match(
        "https://accounts.google.com/ListAccounts"
    )


@pytest.mark.asyncio
async def test_every_route_recovers_not_just_video(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Recovery belongs on the one helper every caller-facing method goes through,
    # not on the one that happened to need it first: a stale session used to make
    # every route but generate_video 503 until the process was restarted.
    from wrappers.flow import client as client_module

    client = flow_client(tmp_path, monkeypatch)
    monkeypatch.setattr(client, "_ensure_ready", lambda: asyncio.sleep(0))
    renewals: list[str] = []

    async def renew() -> bool:
        renewals.append("renewed")
        return True

    monkeypatch.setattr(client, "renew", renew)

    for name, stub, call in [
        ("_generate", lambda: {"videos": []}, lambda: client.generate_image("p")),
        (
            "_generate",
            lambda: {"videos": []},
            lambda: client.generate_video("p"),
        ),
    ]:
        renewals.clear()
        failed: list[int] = []

        async def operation(*_args, _stub=stub, _failed=failed, **_kwargs):
            _failed.append(1)
            if len(_failed) == 1:
                raise client_module.BrowserUnavailableError("signed out")
            return _stub()

        monkeypatch.setattr(client, name, operation)
        await call()
        assert renewals == ["renewed"], f"{name} did not recover"


@pytest.mark.asyncio
async def test_the_warm_ups_own_account_reaches_the_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # "Sign in at labs.google" is useless on a headless host with no browser to
    # sign in with. What the warm-up actually did is the part that tells the three
    # cases apart.
    from core.firefox import WarmupResult
    from wrappers.flow import client as client_module

    client = flow_client(tmp_path, monkeypatch)
    monkeypatch.setattr(client_module, "session_for", lambda _cookie_file: None)

    async def fake_warm_up(url: str, **_kwargs) -> WarmupResult:
        return WarmupResult(False, False, "No graphical session (DISPLAY unset)")

    monkeypatch.setattr(client_module, "warm_up", fake_warm_up)

    with pytest.raises(client_module.BrowserUnavailableError) as caught:
        await client.start(force=True)

    assert "DISPLAY unset" in str(caught.value)
    assert "did not open Firefox" in str(caught.value)


# -- the blocking one-shot ---------------------------------------------------


def test_the_one_shot_route_returns_the_finished_clip(tmp_path: Path) -> None:
    browser = FakeBrowser(
        videos=[{"url": "/files/clip.mp4", "revised_prompt": "a puppy"}], text="done"
    )
    with build(tmp_path, browser) as client:
        response = client.post("/v1/video/generate", json={"prompt": "a puppy"})

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "completed"
    assert body["assets"][0]["url"] == "/files/clip.mp4"


def test_the_one_shot_route_reports_a_failure_rather_than_hanging(
    tmp_path: Path,
) -> None:
    browser = FakeBrowser(error="Flow ran out of credits")
    with build(tmp_path, browser) as client:
        response = client.post("/v1/video/generate", json={"prompt": "a puppy"})

    assert response.status_code == 200
    assert response.json()["status"] == "failed"
    assert "credits" in response.json()["error"]


def test_a_slow_render_is_504_with_the_job_id_not_a_lost_video(
    tmp_path: Path,
) -> None:
    # The render is still running and still being paid for, so the caller has to be
    # told where to collect it.
    browser = FakeBrowser(videos=[{"url": "/files/clip.mp4", "revised_prompt": None}])
    with build(tmp_path, browser) as client:
        jobs = client.app.state.video_jobs
        real_wait = jobs.wait

        async def never_finishes(job_id: str, timeout: float):
            job = jobs.get(job_id)
            if job is not None:
                job.status = "running"
            return job

        jobs.wait = never_finishes
        response = client.post("/v1/video/generate", json={"prompt": "a puppy"})
        assert response.status_code == 504
        detail = response.json()["detail"]
        assert "still rendering" in detail["message"]
        job_id = detail["job_id"]

        jobs.wait = real_wait
        assert client.get(f"/v1/video/{job_id}").status_code == 200


@pytest.mark.asyncio
async def test_waiting_on_an_unknown_job_says_so() -> None:
    from wrappers.flow.jobs import VideoJobs

    jobs = VideoJobs(FakeBrowser())
    assert await jobs.wait("nope", 0.1) is None


@pytest.mark.asyncio
async def test_the_job_registry_stays_bounded() -> None:
    # It used to keep every prompt and asset list of every video for the life of
    # the process.
    from wrappers.flow import jobs as jobs_module

    registry = jobs_module.VideoJobs(FakeBrowser())
    for index in range(jobs_module.MAX_FINISHED_JOBS + 20):
        job = registry.submit(f"prompt {index}")
        await registry.wait(job.id, 1)

    assert len(registry.jobs) <= jobs_module.MAX_FINISHED_JOBS + 1
    await registry.close()


class FakeLocator:
    """A composer element: clickable, typeable, and enabled or not."""

    def __init__(self, *, enabled: bool = True, text: str = "") -> None:
        self.enabled = enabled
        self.text = text
        self.clicks = 0
        self.typed: list[str] = []
        # What typing does besides appending: Flow submits on Enter, so a
        # page can empty the box and disable Create the moment text goes in.
        self.on_type: Callable[[str], None] | None = None

    @property
    def first(self) -> "FakeLocator":
        return self

    async def click(self, **_: Any) -> None:
        self.clicks += 1

    async def type(self, text: str, **_: Any) -> None:
        self.typed.append(text)
        self.text += text
        if self.on_type is not None:
            self.on_type(text)

    async def wait_for(self, **_: Any) -> None:
        pass

    async def is_enabled(self) -> bool:
        return self.enabled

    async def inner_text(self, **_: Any) -> str:
        return self.text


class ComposerPage:
    """Just the prompt box and the Create button, as `_submit_prompt` sees them."""

    def __init__(self, *, create_enabled: bool, tiles: int = 0) -> None:
        self.box = FakeLocator()
        self.create = FakeLocator(enabled=create_enabled)
        self.tiles = tiles

    def locator(self, selector: str) -> FakeLocator:
        return self.box if selector == '[contenteditable="true"]' else self.create

    async def evaluate(self, script: str) -> Any:
        if "flow-grid-tile-container').length" in script:
            return self.tiles
        return []


class FakeWatch:
    """An `RpcWatch` whose submit event a test flips by hand."""

    def __init__(self, page: Any, **kw: Any) -> None:
        self.page = page
        self.prompt = kw.get("prompt")
        self.submitted = False
        self.closed = False

    async def wait_submitted(self, _timeout: float) -> bool:
        return self.submitted

    def close(self) -> None:
        self.closed = True


def _composer_client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Any:
    from core.accounts import Account
    from wrappers.flow import client as flow_client
    from wrappers.flow.client import FlowClient

    account = Account(
        id="a",
        label="a",
        cookie_file=tmp_path / "a" / "cookies.sqlite",
        profile_dir=tmp_path / "a",
    )
    client = FlowClient(account=account, output_dir=tmp_path, timeout=1)
    client.snapshots: list[str] = []  # type: ignore[attr-defined]

    async def snapshot(_page: Any, reason: str) -> None:
        client.snapshots.append(reason)  # type: ignore[attr-defined]

    monkeypatch.setattr(client, "_snapshot", snapshot)
    real_sleep = asyncio.sleep
    monkeypatch.setattr(asyncio, "sleep", lambda *_: real_sleep(0))
    monkeypatch.setattr(flow_client.rpc, "RpcWatch", FakeWatch)
    return client


@pytest.mark.asyncio
async def test_a_create_button_that_never_enables_fails_fast_with_a_picture(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    client = _composer_client(monkeypatch, tmp_path)
    page = ComposerPage(create_enabled=False)

    with pytest.raises(BrowserUnavailableError) as info:
        await client._submit_prompt(page, "a butterfly", set())

    message = str(info.value)
    assert message.startswith("Flow did not accept the prompt")
    assert "never became clickable" in message
    assert "holds 11 chars" in message
    # Not clicked: Playwright would have waited the whole default timeout for it.
    assert page.create.clicks == 0
    assert client.snapshots == ["compose-failed"]


@pytest.mark.asyncio
async def test_an_enabled_create_button_is_clicked_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    client = _composer_client(monkeypatch, tmp_path)
    page = ComposerPage(create_enabled=True)

    watch, failed_before = await client._submit_prompt(page, "a butterfly", set())

    assert page.box.text == "a butterfly"
    assert page.create.clicks == 1
    assert failed_before == 0
    assert watch.prompt == "a butterfly"


@pytest.mark.asyncio
async def test_a_prompt_flow_submits_while_typing_is_collected_not_failed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Flow submits on Enter and empties the box; the watch sees the submit.

    Before, this was reported as "did not accept the prompt" while the clip
    rendered unclaimed - and then again on the next account.
    """
    client = _composer_client(monkeypatch, tmp_path)
    page = ComposerPage(create_enabled=True)
    watches: list[FakeWatch] = []

    def watching(p: Any, **kw: Any) -> FakeWatch:
        watches.append(FakeWatch(p, **kw))
        return watches[-1]

    from wrappers.flow import client as flow_client

    monkeypatch.setattr(flow_client.rpc, "RpcWatch", watching)

    def submit_on_type(_text: str) -> None:
        page.box.text = ""
        page.create.enabled = False
        watches[-1].submitted = True

    page.box.on_type = submit_on_type

    watch, _ = await client._submit_prompt(page, "a butterfly", set())

    assert watch is watches[0]
    assert page.create.clicks == 0
    assert client.snapshots == []


@pytest.mark.asyncio
async def test_an_emptied_box_and_a_new_tile_also_count_as_submitted(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    client = _composer_client(monkeypatch, tmp_path)
    page = ComposerPage(create_enabled=True, tiles=3)

    def submit_on_type(_text: str) -> None:
        page.box.text = ""
        page.create.enabled = False
        page.tiles += 1

    page.box.on_type = submit_on_type

    await client._submit_prompt(page, "a butterfly", set())

    assert page.create.clicks == 0
    assert client.snapshots == []


@pytest.mark.asyncio
async def test_an_emptied_box_with_no_new_tile_is_still_a_failure(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Typing into the wrong element leaves the box empty too - not a submit."""
    client = _composer_client(monkeypatch, tmp_path)
    page = ComposerPage(create_enabled=False, tiles=3)
    page.box.on_type = lambda _t: setattr(page.box, "text", "")

    with pytest.raises(BrowserUnavailableError, match="holds 0 chars"):
        await client._submit_prompt(page, "a butterfly", set())


def test_a_prompt_is_typed_as_one_line() -> None:
    from wrappers.flow.client import _one_line

    assert _one_line('"a butterfly in roses",\n') == '"a butterfly in roses",'
    assert _one_line("first\r\nsecond\n\nthird") == "first second third"
    assert _one_line("already one line") == "already one line"


class _Locator:
    def __init__(self, hits: int) -> None:
        self.hits = hits

    async def count(self) -> int:
        return self.hits


class _LoadingPage:
    """A page that shows neither an avatar nor a sign-in prompt - still loading."""

    url = "https://flow.google.com/project/abc"

    def __init__(self, markers: set[str] | None = None) -> None:
        self.markers = markers or set()

    def locator(self, selector: str) -> _Locator:
        # Selectors are matched on a word they contain: the oracle and the
        # markers spell "Sign in" several ways, and this page either has a
        # sign-in prompt or it does not.
        return _Locator(1 if any(word in selector for word in self.markers) else 0)


@pytest.mark.asyncio
async def test_a_page_showing_nothing_is_not_signed_out() -> None:
    # A page still loading shows neither an avatar nor a sign-in prompt. That
    # used to read as signed out, renew() rotated a good session on the
    # strength of it, and Google - handed a superseded token - signed the
    # account out for real. Nineteen credit reads in a row on two cores did
    # exactly that, every time Read credits was pressed.
    from wrappers.flow.client import SIGNED_OUT_MARKERS, FlowClient

    assert await FlowClient._looks_signed_out(_LoadingPage()) is False
    assert await FlowClient._looks_signed_out(_LoadingPage({"Sign in"})) is True
    assert any("Sign in" in marker for marker in SIGNED_OUT_MARKERS)
    about = _LoadingPage()
    about.url = "https://labs.google/fx/about"
    assert await FlowClient._looks_signed_out(about) is True


@pytest.mark.asyncio
async def test_a_credit_read_never_renews_the_session(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # A balance nobody can read is a gap in a number, never a reason to rotate
    # the account's Google session - that is the generation path's call.
    from wrappers.flow import client as client_module

    client = flow_client(tmp_path, monkeypatch)
    renewals: list[int] = []

    async def renew() -> bool:
        renewals.append(1)
        return True

    async def ready() -> None:
        pass

    async def sync() -> bool:
        return False

    async def credits_once() -> int | None:
        raise client_module.SessionExpiredError("Flow loaded signed out.")

    monkeypatch.setattr(client, "renew", renew)
    monkeypatch.setattr(client, "_ensure_ready", ready)
    monkeypatch.setattr(client, "_sync_session", sync)
    monkeypatch.setattr(client, "_credits_once", credits_once)

    assert await client.credits() is None
    assert renewals == []
