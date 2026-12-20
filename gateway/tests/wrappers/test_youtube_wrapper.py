"""The YouTube Studio routes, against a fake Studio: jobs, pacing, dedupe and reads."""

import time
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from core.pool import AccountPool
from wrappers.youtube.client import NotBuiltYetError, UploadLimitError
from wrappers.youtube.config import Settings
from wrappers.youtube.main import create_app

CHANNEL = "UC" + "a" * 22


class FakeStudio:
    def __init__(self, *, recent: list[dict[str, Any]] | None = None, fail: Exception | None = None) -> None:
        self.id = "profile-a"
        self.account = None
        self.calls: list[tuple[str, Any]] = []
        self._recent = recent or []
        self.fail = fail

    def state(self) -> dict[str, Any]:
        return {"id": self.id, "started": True, "ready": True, "signed_out": False, "detail": None}

    async def close(self) -> None:
        pass

    async def channels(self) -> list[dict[str, Any]]:
        return [{"title": "Test", "channel_id": CHANNEL, "authuser": 0}]

    async def recent(self, channel_id: str, *, limit: int = 30) -> list[dict[str, Any]]:
        self.calls.append(("recent", channel_id))
        return self._recent

    async def upload(self, request: dict[str, Any], video: Path, thumbnail: Path | None, progress: Any) -> dict[str, Any]:
        self.calls.append(("upload", {**request, "video_bytes": video.read_bytes(), "thumbnail": thumbnail is not None}))
        if self.fail:
            raise self.fail
        await progress("uploading")
        return {"video_id": "abcdefghijk", "video": {"video_id": "abcdefghijk", "privacy": request["visibility"]}, "warnings": []}

    async def videos(self, channel_id: str, ids: list[str]) -> list[dict[str, Any]]:
        return [{"video_id": i, "privacy": "private"} for i in ids if i != "missing0000"]

    async def edit(self, channel_id: str, video_id: str, request: dict[str, Any], thumbnail: Path | None) -> dict[str, Any]:
        self.calls.append(("edit", request))
        return {"video_id": video_id, "video": {}, "warnings": []}

    async def delete(self, channel_id: str, video_id: str) -> dict[str, Any]:
        self.calls.append(("delete", video_id))
        return {"video_id": video_id, "deleted": True}

    async def video_analytics(self, channel_id: str, video_id: str, *, days: int = 28) -> dict[str, Any]:
        return {"video_id": video_id, "days": days, "headline": {"views": 3.0}}

    async def channel_analytics(self, channel_id: str, *, days: int = 28) -> dict[str, Any]:
        return {"channel_id": channel_id, "days": days, "headline": {"views": 9.0}}

    async def create_channel(self, name: str) -> dict[str, Any]:
        raise NotBuiltYetError(f'Creating channel "{name}" needs a live discovery pass first')


MP4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64


def app_with(tmp_path: Path, studio: FakeStudio, **settings: Any) -> TestClient:
    (tmp_path / "clip.mp4").write_bytes(MP4)
    config = Settings(
        _env_file=None,
        OUTPUT_DIR=tmp_path,
        YOUTUBE_GAP_MIN_SECONDS=0,
        YOUTUBE_GAP_MAX_SECONDS=0,
        **settings,
    )
    return TestClient(create_app(config, pool=AccountPool.of([studio], pacing=(0, 0))))


def wait_for(client: TestClient, job_id: str) -> dict[str, Any]:
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        body = client.get(f"/v1/uploads/{job_id}?wait=1").json()
        if body["status"] not in ("queued", "running"):
            return body
    raise AssertionError("the job never settled")


def upload(client: TestClient, **fields: Any) -> Any:
    return client.post(
        "/v1/uploads",
        json={"channel_id": CHANNEL, "video": "/files/clip.mp4", "title": "A title", **fields},
    )


def test_an_upload_is_a_job_that_hands_studio_every_setting(tmp_path: Path) -> None:
    studio = FakeStudio()
    with app_with(tmp_path, studio) as client:
        response = upload(client, tags=["a", "b"], altered_content=True, visibility="unlisted", comments="off")
        assert response.status_code == 202
        done = wait_for(client, response.json()["id"])
    assert done["status"] == "completed"
    assert done["result"]["video_id"] == "abcdefghijk"
    [(_, request)] = [call for call in studio.calls if call[0] == "upload"]
    assert request["video_bytes"] == MP4
    assert request["tags"] == ["a", "b"] and request["altered_content"] is True and request["comments"] == "off"
    assert request["visibility"] == "unlisted"
    assert not list((tmp_path / "incoming").iterdir()), "the fetched copy is deleted after the upload"


def test_the_same_title_made_in_the_last_two_hours_is_returned_not_uploaded_again(tmp_path: Path) -> None:
    twin = {"video_id": "zzzzzzzzzzz", "title": "A title", "created_at": int(time.time()) - 60}
    studio = FakeStudio(recent=[twin])
    with app_with(tmp_path, studio) as client:
        done = wait_for(client, upload(client).json()["id"])
    assert done["result"]["deduplicated"] is True
    assert done["result"]["video_id"] == "zzzzzzzzzzz"
    assert not [call for call in studio.calls if call[0] == "upload"]


def test_a_channel_at_its_daily_cap_is_a_429_before_anything_is_fetched(tmp_path: Path) -> None:
    with app_with(tmp_path, FakeStudio(), YOUTUBE_PER_CHANNEL_PER_DAY=1) as client:
        wait_for(client, upload(client).json()["id"])
        refused = upload(client, title="Another")
    assert refused.status_code == 429
    assert refused.json()["code"] == "rate_limited"


def test_youtube_s_own_upload_limit_fails_the_job_as_rate_limited(tmp_path: Path) -> None:
    studio = FakeStudio(fail=UploadLimitError("upload", "Daily upload limit reached"))
    with app_with(tmp_path, studio) as client:
        done = wait_for(client, upload(client).json()["id"])
        held = upload(client, title="Next")
    assert done["status"] == "failed" and done["error"]["code"] == "rate_limited"
    assert held.status_code == 429


def test_a_scheduled_upload_needs_its_time(tmp_path: Path) -> None:
    with app_with(tmp_path, FakeStudio()) as client:
        assert upload(client, visibility="scheduled").status_code == 422
        assert upload(client, visibility="scheduled", publish_at="2026-11-01T10:00:00Z").status_code == 202


def test_edit_and_delete_are_jobs_that_do_not_spend_the_day(tmp_path: Path) -> None:
    studio = FakeStudio()
    with app_with(tmp_path, studio, YOUTUBE_PER_CHANNEL_PER_DAY=1) as client:
        edit = client.patch("/v1/videos/abcdefghijk", json={"channel_id": CHANNEL, "title": "New"})
        assert wait_for(client, edit.json()["id"])["status"] == "completed"
        delete = client.delete(f"/v1/videos/abcdefghijk?channel_id={CHANNEL}")
        assert wait_for(client, delete.json()["id"])["result"]["deleted"] is True
        assert upload(client).status_code == 202
    assert ("edit", {"channel_id": CHANNEL, "title": "New"}) in studio.calls


def test_reads_come_back_from_studio(tmp_path: Path) -> None:
    with app_with(tmp_path, FakeStudio()) as client:
        assert client.get("/v1/channels").json()["channels"][0]["channel_id"] == CHANNEL
        listed = client.get(f"/v1/videos?channel_id={CHANNEL}&ids=abcdefghijk,missing0000").json()
        assert listed["missing"] == ["missing0000"]
        assert client.get(f"/v1/videos/missing0000?channel_id={CHANNEL}").status_code == 404
        assert client.get(f"/v1/videos/abcdefghijk/analytics?channel_id={CHANNEL}&days=7").json()["days"] == 7
        assert client.get(f"/v1/channels/{CHANNEL}/analytics").json()["headline"] == {"views": 9.0}
        assert client.get("/v1/limits").json()["accounts"][0]["state"] == "ready"


def test_an_unknown_account_names_the_known_ones(tmp_path: Path) -> None:
    with app_with(tmp_path, FakeStudio()) as client:
        response = client.get("/v1/channels?account=nobody")
    assert response.status_code == 404
    assert "profile-a" in response.json()["detail"]


def test_create_channel_is_a_501_until_a_live_discovery_pass_exists(tmp_path: Path) -> None:
    with app_with(tmp_path, FakeStudio()) as client:
        response = client.post("/v1/channels/create", json={"name": "A new channel"})
    assert response.status_code == 501
    assert response.json()["code"] == "not_implemented"


def test_studio_verify_dialog_is_a_person_step_not_a_disabled_button():
    import asyncio
    from unittest.mock import AsyncMock, MagicMock

    import pytest

    from wrappers.youtube.client import CHALLENGE, SignedOutError, YouTubeStudioClient

    assert CHALLENGE.search("Verify that it's you")
    dialog = MagicMock()
    dialog.count = AsyncMock(return_value=1)
    dialog.first.is_visible = AsyncMock(return_value=True)
    page = MagicMock()
    page.get_by_role.return_value = dialog
    client = YouTubeStudioClient.__new__(YouTubeStudioClient)
    client.account = None
    with pytest.raises(SignedOutError, match="verify that it is them"):
        asyncio.run(client._refuse_verification(page))


def test_a_published_upload_is_read_until_studio_stops_listing_it_as_a_draft() -> None:
    # Studio's list lags its own "Video published" dialog: GeleeMagic's Short
    # read DRAFT straight after Publish, was reported "Publish did not take",
    # and the lab uploaded it a second time (nova, 2026-10-20).
    import asyncio
    from unittest.mock import AsyncMock, MagicMock

    from wrappers.youtube.client import YouTubeStudioClient

    readings = [
        [{"video_id": "v1", "status": "processing", "draft": True}],
        [{"video_id": "v1", "status": "processing", "draft": True}],
        [{"video_id": "v1", "status": "processed", "draft": False, "privacy": "public"}],
    ]
    client = YouTubeStudioClient.__new__(YouTubeStudioClient)
    client._read_videos = AsyncMock(side_effect=lambda *_a, **_k: readings.pop(0) if len(readings) > 1 else readings[0])
    page = MagicMock()
    page.wait_for_timeout = AsyncMock()
    listed = asyncio.run(client._settled(page, "v1", published=True))
    assert listed is not None and listed["draft"] is False


def test_a_draft_upload_settles_on_its_first_listing() -> None:
    import asyncio
    from unittest.mock import AsyncMock, MagicMock

    from wrappers.youtube.client import YouTubeStudioClient

    client = YouTubeStudioClient.__new__(YouTubeStudioClient)
    client._read_videos = AsyncMock(return_value=[{"video_id": "v1", "status": "processing", "draft": True}])
    page = MagicMock()
    page.wait_for_timeout = AsyncMock()
    listed = asyncio.run(client._settled(page, "v1"))
    assert listed is not None and listed["draft"] is True
    assert client._read_videos.await_count == 1


def test_studio_s_appeal_page_is_a_terminated_channel_not_a_page_that_never_opened(tmp_path: Path):
    import asyncio
    from unittest.mock import AsyncMock, MagicMock

    import pytest

    from wrappers.youtube.client import ChannelTerminatedError, YouTubeStudioClient

    page = MagicMock()
    page.url = "https://studio.youtube.com/channel-appeal?authuser=0"
    # What Studio showed OddlyReal's owner on 2026-11-06.
    page.locator.return_value.inner_text = AsyncMock(
        return_value="OddlyReal was removed from YouTube\n\nYour channel, OddlyReal, wasn’t following our policy on Spam, deceptive practices and scams."
    )
    client = YouTubeStudioClient.__new__(YouTubeStudioClient)
    client.account = None
    client._evidence = AsyncMock(return_value=["debug/shot.png"])
    with pytest.raises(ChannelTerminatedError, match="Spam, deceptive practices and scams") as raised:
        asyncio.run(client._refuse_terminated(page, CHANNEL))
    assert raised.value.code == "channel_terminated"

    page.url = f"https://studio.youtube.com/channel/{CHANNEL}"
    asyncio.run(client._refuse_terminated(page, CHANNEL))  # a live channel passes
