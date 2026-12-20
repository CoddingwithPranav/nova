import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, AsyncMock

import pytest
from gemini_webapi import GeneratedImage, WebImage
from gemini_webapi.exceptions import AuthError

from wrappers.gemini.service import GeminiService, MediaNotReturnedError
from wrappers.gemini.session import GeminiSignedOutError


def output(*, text="done", videos=None, media=None):
    return SimpleNamespace(
        text=text,
        thoughts=None,
        metadata=["chat-id"],
        images=[],
        videos=videos or [],
        media=media or [],
    )


def fake_client(response):
    return SimpleNamespace(
        generate_content=AsyncMock(return_value=response),
        list_models=list,
    )


def service_for(client, output_dir: Path) -> GeminiService:
    """Wrap a fake client in the minimal session interface GeminiService needs."""
    return GeminiService(SimpleNamespace(require_client=lambda: client), output_dir)


@pytest.mark.asyncio
async def test_generate_video_saves_the_natively_generated_video(tmp_path: Path):
    video = SimpleNamespace(
        save=AsyncMock(
            return_value={
                "video": str(tmp_path / "clip.mp4"),
                "video_thumbnail": str(tmp_path / "clip.jpg"),
            }
        )
    )
    client = fake_client(output(videos=[video]))
    service = service_for(client, tmp_path)

    response = await service.generate_video("a puppy on a lawn")

    assert {(asset.kind, asset.url) for asset in response.assets} == {
        ("video", "/files/clip.mp4"),
        ("video_thumbnail", "/files/clip.jpg"),
    }
    assert response.model == "gemini-3-video"
    video.save.assert_awaited_once_with(path=str(tmp_path.resolve()), client=ANY)
    sent_prompt = client.generate_content.await_args.args[0]
    assert "video generation tool (Veo)" in sent_prompt
    assert "a puppy on a lawn" in sent_prompt


@pytest.mark.asyncio
async def test_generate_music_forwards_download_type(tmp_path: Path):
    media = SimpleNamespace(
        save=AsyncMock(return_value={"audio": str(tmp_path / "track.mp3")})
    )
    client = fake_client(output(media=[media]))
    service = service_for(client, tmp_path)

    response = await service.generate_music("make music", download_type="audio")

    assert response.assets[0].kind == "audio"
    media.save.assert_awaited_once_with(path=str(tmp_path.resolve()), client=ANY, download_type="audio")
    assert "music generation tool" in client.generate_content.await_args.args[0]


@pytest.mark.asyncio
async def test_video_reports_when_gemini_refuses_the_tool(tmp_path: Path):
    client = fake_client(output(text="I can't create videos right now."))
    service = service_for(client, tmp_path)

    with pytest.raises(MediaNotReturnedError, match="did not invoke its video"):
        await service.generate_video("make a video")


@pytest.mark.asyncio
async def test_generate_image_forces_tool_and_saves_generated_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    image = GeneratedImage(url="https://example.test/generated.png")
    save = AsyncMock(return_value=str(tmp_path / "picture.png"))
    monkeypatch.setattr(GeneratedImage, "save", save)
    client = fake_client(output())
    client.generate_content.return_value.images = [image]
    service = service_for(client, tmp_path)

    response = await service.generate_image("a man in a blue dress")

    assert response.assets[0].url == "/files/picture.png"
    sent_prompt = client.generate_content.await_args.args[0]
    assert "image generation tool" in sent_prompt
    assert "a man in a blue dress" in sent_prompt


@pytest.mark.asyncio
async def test_generate_image_attaches_a_source_image_to_edit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """Image + prompt → image: the picture goes up as a named file and the
    prompt stays a short natural request, as the video path learned."""
    image = GeneratedImage(url="https://example.test/edited.png")
    monkeypatch.setattr(GeneratedImage, "save", AsyncMock(return_value=str(tmp_path / "edited.png")))
    client = fake_client(output())
    client.generate_content.return_value.images = [image]
    service = service_for(client, tmp_path)

    response = await service.generate_image("make the sky purple", image=b"\x89PNG\r\n\x1a\npayload")

    assert response.assets[0].url == "/files/edited.png"
    kwargs = client.generate_content.await_args.kwargs
    assert kwargs["files"] is not None and kwargs["files"][0].suffix == ".png"
    assert kwargs["files"][0].read_bytes().startswith(b"\x89PNG")
    sent = client.generate_content.await_args.args[0]
    assert sent == "make the sky purple\n\nEdit this image accordingly and return the edited image."
    assert "image generation tool" not in sent


@pytest.mark.asyncio
async def test_generate_image_rejects_web_search_image(tmp_path: Path):
    client = fake_client(output(text="Here is an image from the web"))
    client.generate_content.return_value.images = [
        WebImage(url="https://example.test/search-result.png")
    ]
    service = service_for(client, tmp_path)

    with pytest.raises(MediaNotReturnedError, match="did not invoke"):
        await service.generate_image("a man in a blue dress")


class FakeSession:
    """Minimal GeminiSessionManager surface, with a scriptable renewal."""

    def __init__(self, client, *, renews: bool = True) -> None:
        self._client = client
        self.renews = renews
        self.renewals = 0

    def require_client(self):
        return self._client

    async def renew_now(self) -> bool:
        self.renewals += 1
        return self.renews


@pytest.mark.asyncio
async def test_expired_session_is_renewed_and_the_request_retried(tmp_path: Path):
    # Google can invalidate the session between requests; the caller should not see it.
    client = fake_client(output(text="PONG"))
    client.generate_content = AsyncMock(
        side_effect=[AuthError("expired"), output(text="PONG")]
    )
    session = FakeSession(client)
    service = GeminiService(session, tmp_path)

    response = await service.generate("hello")

    assert response.text == "PONG"
    assert session.renewals == 1
    assert client.generate_content.await_count == 2


@pytest.mark.asyncio
async def test_auth_error_propagates_when_renewal_fails(tmp_path: Path):
    client = fake_client(output())
    client.generate_content = AsyncMock(side_effect=AuthError("expired"))
    session = FakeSession(client, renews=False)
    service = GeminiService(session, tmp_path)

    # A renewal that fails means the account is signed out - typed as such, so
    # the pool skips it and the gateway answers 401 `signed_out`.
    with pytest.raises(GeminiSignedOutError, match="expired"):
        await service.generate("hello")

    # No retry when the session could not be renewed.
    assert client.generate_content.await_count == 1


@pytest.mark.asyncio
async def test_retry_is_single_shot(tmp_path: Path):
    client = fake_client(output())
    client.generate_content = AsyncMock(side_effect=AuthError("still expired"))
    session = FakeSession(client)
    service = GeminiService(session, tmp_path)

    with pytest.raises(GeminiSignedOutError, match="still expired"):
        await service.generate("hello")

    # A second consecutive failure must surface rather than loop.
    assert client.generate_content.await_count == 2
    assert session.renewals == 1


@pytest.mark.asyncio
async def test_video_attaches_a_source_image_for_image_to_video(tmp_path: Path):
    video = SimpleNamespace(save=AsyncMock(return_value={"video": str(tmp_path / "c.mp4")}))
    client = fake_client(output(videos=[video]))
    service = GeminiService(FakeSession(client), tmp_path)

    await service.generate_video("make it move", image=b"\x89PNG\r\n\x1a\npayload")

    kwargs = client.generate_content.await_args.kwargs
    files = kwargs["files"]
    # A named file, not bare bytes: gemini_webapi names an in-memory upload
    # `input_<n>.txt` and sends it as text/plain, so Gemini got the picture as a
    # text file and the video request never even became a conversation.
    assert files is not None and isinstance(files[0], Path)
    assert files[0].suffix == ".png"
    assert files[0].read_bytes().startswith(b"\x89PNG")
    # The prompt must stay a short natural request: Gemini refuses the
    # instruction-heavy text-to-video phrasing when an image is attached.
    sent = client.generate_content.await_args.args[0]
    assert sent == "make it move\n\nMake a video of it."
    assert "video generation tool" not in sent


@pytest.mark.asyncio
async def test_video_without_an_image_sends_no_files(tmp_path: Path):
    video = SimpleNamespace(save=AsyncMock(return_value={"video": str(tmp_path / "c.mp4")}))
    client = fake_client(output(videos=[video]))
    service = GeminiService(FakeSession(client), tmp_path)

    await service.generate_video("a puppy on a lawn")

    assert client.generate_content.await_args.kwargs["files"] is None


def _model(name: str):
    return SimpleNamespace(
        model_name=name,
        display_name=name,
        aliases=[],
        is_available=True,
        description="",
    )


@pytest.mark.asyncio
async def test_music_pro_picks_the_pro_model_and_off_picks_flash(tmp_path: Path):
    # Pro is what makes Gemini write a full-length (~2 min) track; without it the
    # tool returns a ~30 second clip. That is the whole difference the switch
    # exists for, so it must reach the model choice.
    models = [_model("gemini-pro"), _model("gemini-flash")]

    async def run(pro: bool) -> str | None:
        media = SimpleNamespace(
            save=AsyncMock(return_value={"audio": str(tmp_path / "track.mp3")})
        )
        client = fake_client(output(media=[media]))
        client.list_models = lambda: models
        service = service_for(client, tmp_path)
        return (await service.generate_music("a song", pro=pro)).model

    assert await run(True) == "gemini-pro"
    assert await run(False) == "gemini-flash"


@pytest.mark.asyncio
async def test_an_explicit_music_model_overrides_the_pro_switch(tmp_path: Path):
    media = SimpleNamespace(
        save=AsyncMock(return_value={"audio": str(tmp_path / "track.mp3")})
    )
    client = fake_client(output(media=[media]))
    client.resolve_model = lambda name: SimpleNamespace(model_name=name)
    service = service_for(client, tmp_path)

    response = await service.generate_music("a song", model="gemini-flash-lite", pro=True)

    assert response.model == "gemini-flash-lite"


def test_a_long_generation_is_reported_as_a_timeout_not_a_lost_connection():
    # gemini-webapi says "the connection to Gemini was lost ... recovery timed
    # out" for a track it was still writing, which reads like a network fault and
    # names nothing the user can change.
    from wrappers.gemini.heartbeat import recovery_timeout_detail

    detail = recovery_timeout_detail(
        RuntimeError(
            "The connection to Gemini was lost while generating the response, "
            "and recovery timed out. Please try sending your prompt again."
        )
    )

    assert detail is not None
    assert "GEMINI_WATCHDOG_TIMEOUT" in detail
    assert recovery_timeout_detail(RuntimeError("Permission denied")) is None


async def test_a_sign_in_drops_the_error_it_replaced(tmp_path: Path) -> None:
    """`state()` reports `last_error` as the account's whole status, so a row
    went on saying "signed out" after a successful sign-in — until some later
    refresh happened to clear it. A stale reason is worse than none."""
    refreshed: list[bool] = []

    async def refresh(*, force: bool = False) -> bool:
        refreshed.append(force)
        return True

    session = SimpleNamespace(
        last_error="UNAUTHENTICATED - Session is not authenticated or cookies have expired",
        refresh=refresh,
    )
    service = GeminiService(session, tmp_path)

    service.note_source_changed()
    # Cleared at once, not when the background re-read happens to finish.
    assert session.last_error is None
    await asyncio.sleep(0)
    assert refreshed == [True]


async def test_settle_waits_for_the_re_read_the_sign_in_started(tmp_path: Path) -> None:
    """The hook can only *schedule* the re-read — it is called from a
    synchronous pool callback — and `signed_out` does not change until that
    lands. So the dashboard refetched the roster and drew the state of the
    session that had just been replaced: "the Sign in button didn't disappear".

    `settle()` is what the admin Finish route awaits before answering.
    """
    started = asyncio.Event()
    release = asyncio.Event()
    finished: list[bool] = []

    async def refresh(*, force: bool = False) -> bool:
        started.set()
        await release.wait()
        finished.append(force)
        return True

    session = SimpleNamespace(last_error="expired", refresh=refresh)
    service = GeminiService(session, tmp_path)

    service.note_source_changed()
    await started.wait()
    # Still running: this is exactly the window the dashboard used to read in.
    assert finished == []

    release.set()
    await service.settle()
    assert finished == [True]


async def test_settle_is_a_no_op_before_any_sign_in(tmp_path: Path) -> None:
    """And never raises when the re-read failed, or never started: Finish must
    close the browser whatever the profile turns out to hold."""

    async def refresh(*, force: bool = False) -> bool:
        raise RuntimeError("Google said no")

    service = GeminiService(SimpleNamespace(last_error=None, refresh=refresh), tmp_path)
    await service.settle()

    service.note_source_changed()
    await service.settle()


def test_a_download_session_carries_the_media_timeout():
    """curl_cffi's 30 s default cut a 2.7 MB track off on nova (2026-10-03)."""
    from wrappers.gemini.service import download_session

    session = download_session(SimpleNamespace(client_ref=None, proxy=None), 1800)
    try:
        assert session.timeout == 1800
    finally:
        asyncio.run(session.close())


@pytest.mark.asyncio
async def test_media_without_a_session_is_saved_through_one_with_the_timeout(tmp_path: Path):
    media = SimpleNamespace(client=None, client_ref=None, proxy=None, save=AsyncMock(return_value={"audio": "a.mp3"}))
    service = GeminiService(SimpleNamespace(require_client=lambda: None), tmp_path, media_download_timeout=1234)
    await service._save(media, download_type="audio")
    kwargs = media.save.await_args.kwargs
    assert kwargs["client"].timeout == 1234
    assert kwargs["download_type"] == "audio"


@pytest.mark.asyncio
async def test_analyze_media_attaches_a_video_path_and_returns_text_not_media(tmp_path: Path):
    """The analysis path never expects generated media back — unlike
    generate_image/generate_video, a plain `response.text` is the whole
    point, with the caller's already-resolved video file passed straight
    through as `files`."""
    client = fake_client(output(text="A fast three-beat cut, warm morning light, upbeat percussive bed."))
    service = service_for(client, tmp_path)
    video_path = tmp_path / "reel.mp4"
    video_path.write_bytes(b"not a real mp4, just a path to attach")

    response = await service.analyze_media("Describe the motion, visual style and music.", video_path=video_path)

    assert response.text == "A fast three-beat cut, warm morning light, upbeat percussive bed."
    assert response.assets == []
    kwargs = client.generate_content.await_args.kwargs
    assert kwargs["files"] == [video_path]
    sent = client.generate_content.await_args.args[0]
    assert sent == "Describe the motion, visual style and music."


@pytest.mark.asyncio
async def test_analyze_media_attaches_image_bytes_when_no_video_is_given(tmp_path: Path):
    client = fake_client(output(text="A still of a blue mug on a wooden table."))
    service = service_for(client, tmp_path)

    response = await service.analyze_media("What is in this picture?", image=b"\x89PNG\r\n\x1a\npayload")

    assert response.text == "A still of a blue mug on a wooden table."
    kwargs = client.generate_content.await_args.kwargs
    assert kwargs["files"] is not None and kwargs["files"][0].suffix == ".png"
    assert kwargs["files"][0].read_bytes().startswith(b"\x89PNG")


@pytest.mark.asyncio
async def test_analyze_media_prefers_video_over_image_when_both_are_given(tmp_path: Path):
    client = fake_client(output())
    service = service_for(client, tmp_path)
    video_path = tmp_path / "reel.mp4"
    video_path.write_bytes(b"x")

    await service.analyze_media("Describe it.", video_path=video_path, image=b"\x89PNG\r\n\x1a\npayload")

    kwargs = client.generate_content.await_args.kwargs
    assert kwargs["files"] == [video_path]


def probing(*, available: bool, signed_out: bool) -> GeminiService:
    session = SimpleNamespace(
        account=None,
        refresh=AsyncMock(),
        available=available,
        signed_out=signed_out,
        status_detail="Gemini session unavailable: UNAUTHENTICATED - cookies have expired",
        # What `state()` says when the refresh failed: a cookie exists, so ready.
        state=lambda: {"ready": True, "signed_out": False, "email": "a@example.com", "detail": None},
    )
    return GeminiService(session, Path("/tmp"))


@pytest.mark.asyncio
async def test_probe_reports_a_refused_refresh_not_the_cookie_fallback():
    answer = await probing(available=False, signed_out=True).probe()
    assert answer["verdict"] == "signed_out"
    assert "UNAUTHENTICATED" in answer["detail"]


@pytest.mark.asyncio
async def test_probe_reports_a_failed_refresh_as_an_error_when_not_signed_out():
    assert (await probing(available=False, signed_out=False).probe())["verdict"] == "error"


@pytest.mark.asyncio
async def test_probe_says_ok_only_for_a_started_available_client():
    answer = await probing(available=True, signed_out=False).probe()
    assert answer == {"account": "default", "email": "a@example.com", "verdict": "ok", "detail": None}


@pytest.mark.asyncio
async def test_music_is_made_in_the_gemini_app_when_the_service_has_an_account(tmp_path: Path):
    # The legacy web route answered "music generation limit" while the app made
    # the track on the same account a minute later (nova, 2026-10-19).
    client = fake_client(output(text="should not be asked"))
    service = service_for(client, tmp_path)
    track = tmp_path / "t_app_music.mp4"
    track.write_bytes(b"x")
    app = SimpleNamespace(make_music=AsyncMock(return_value={"path": track, "text": "Made it", "mime": "video/mp4"}))
    service._app_client = lambda: app

    response = await service.generate_music("a lofi beat")

    assert response.assets[0].kind == "audio"
    assert response.assets[0].url == "/files/t_app_music.mp4"
    client.generate_content.assert_not_awaited()


@pytest.mark.asyncio
async def test_an_app_refusal_reads_as_the_tool_not_running(tmp_path: Path):
    from wrappers.gemini.app_music import AppMusicRefused

    service = service_for(fake_client(output()), tmp_path)
    service._app_client = lambda: SimpleNamespace(make_music=AsyncMock(side_effect=AppMusicRefused("You've reached your music generation limit.")))

    with pytest.raises(MediaNotReturnedError, match="did not invoke its music generation tool"):
        await service.generate_music("a lofi beat")


@pytest.mark.asyncio
async def test_an_app_that_fails_on_this_account_sends_the_lab_to_the_next(tmp_path: Path):
    # The legacy web route is no fallback: on the same accounts it answered
    # false limits (nova, 2026-10-19). The lab walks on this wording.
    from wrappers.gemini.app_music import AppStepError

    client = fake_client(output())
    service = service_for(client, tmp_path)
    service._app_client = lambda: SimpleNamespace(make_music=AsyncMock(side_effect=AppStepError("Locator.click: Timeout")))

    with pytest.raises(MediaNotReturnedError, match="did not invoke its music generation tool"):
        await service.generate_music("a lofi beat", download_type="audio")
    client.generate_content.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_busy_app_browser_answers_busy_instead_of_queueing(tmp_path: Path):
    from core.accounts import Account
    from core.errors import PoolBusyError
    from wrappers.gemini.app_music import GeminiAppClient

    account = Account(id="acct-1", label="a", cookie_file=tmp_path / "c.sqlite", profile_dir=tmp_path / "p")
    app = GeminiAppClient(account=account, output_dir=tmp_path)
    await app._slots.acquire()  # another track is being made
    with pytest.raises(PoolBusyError):
        await app.make_music("a lofi beat")
    app._slots.release()


@pytest.mark.asyncio
async def test_one_account_gets_ten_minutes_for_a_track_not_the_whole_watchdog(tmp_path: Path):
    # A page that never drew a player held its account for the full 1800 s
    # while the lab had long given up at ~950 s and retried into "busy": one
    # hung track starved the one-at-a-time music lane for hours (nova,
    # 2026-10-20). A track takes ~95 s; past ten minutes the next account is
    # asked instead, inside the lab's own wait.
    from wrappers.gemini.app_music import APP_TRACK_WAIT_SECONDS

    service = service_for(fake_client(output(text="unused")), tmp_path)
    service._media_download_timeout = 1800
    track = tmp_path / "t.mp4"
    track.write_bytes(b"x")
    app = SimpleNamespace(make_music=AsyncMock(return_value={"path": track, "text": "", "mime": "video/mp4"}))
    service._app_client = lambda: app
    await service.generate_music("a lofi beat")
    assert app.make_music.await_args.kwargs["timeout"] == APP_TRACK_WAIT_SECONDS
    assert APP_TRACK_WAIT_SECONDS <= 600
