"""Meta Business Suite: its GraphQL read against captures, and the routes against a fake Suite."""

import json
import time
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from core.pool import AccountPool
from wrappers.facebook import graph
from wrappers.facebook.client import NotBuiltYetError
from wrappers.facebook.config import Settings
from wrappers.facebook.main import create_app

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "facebook"
PAGE = "1306604862539176"


def fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text())


def test_a_multi_document_answer_is_split_and_every_page_read() -> None:
    body = fixture("scoping_pages.json")["response"]
    assert len(graph.documents(body)) > 1
    pages = graph.pages_from([body])
    assert [(p["page_id"], p["name"]) for p in pages] == [
        ("1306604862539176", "WildStory"),
        ("1277511455449155", "Sabzi Squad"),
        ("1331969423333588", "Build Big"),
    ]


def test_a_published_row_reads_with_its_metrics_and_a_refused_metric_is_none() -> None:
    [post, *_] = graph.posts_from([fixture("published_posts.json")["body"]])
    assert post["post_id"] == "122098995381500956"
    assert post["stage"] == "published" and post["can_delete"] is True
    assert post["url"] == "https://www.facebook.com/reel/1645521430315087"
    assert post["metrics"]["views"] == 4 and post["metrics"]["reach"] == 1
    assert post["metrics"]["average_watch_ms"] == 6945
    assert post["metrics"]["link_clicks"] is None


def test_a_scheduled_row_carries_its_publish_time_and_title() -> None:
    node = {
        "entity_id": "2069564353922991",
        "entity_type": "SCHEDULED_POST",
        "entity_info": {
            "title": "",
            "post_type": "VIDEOS",
            "tofu_business_content_info": {"unpublished_content_publishing_stage": "SCHEDULED", "post_actions": {"can_delete": True}},
            "business_pending_publish_content": [{"publish_time": 1792644315, "creation_time": 1791400944, "content_message": {"text": "caption"}}],
            "video": {"id": "28281049714900529", "publishing_state_enum": "SCHEDULED", "savable_title": {"text": "Gateway schedule test"}},
        },
    }
    [post] = graph.posts_from([{"data": {"entity_list": {"content": {"edges": [{"node": node}]}}}}])
    assert (post["stage"], post["scheduled"], post["scheduled_at"]) == ("scheduled", True, 1792644315)
    assert (post["title"], post["description"]) == ("Gateway schedule test", "caption")


class FakeSuite:
    def __init__(self, *, recent: list[dict[str, Any]] | None = None) -> None:
        self.id = "profile-a"
        self.account = None
        self.calls: list[tuple[str, Any]] = []
        self._recent = recent or []

    def state(self) -> dict[str, Any]:
        return {"id": self.id, "started": True, "ready": True, "signed_out": False, "detail": None}

    async def close(self) -> None:
        pass

    async def pages(self) -> dict[str, Any]:
        return {"person": {"name": "P"}, "pages": [{"page_id": PAGE, "name": "WildStory"}]}

    async def posts(self, page_id: str, *, state: str = "published", limit: int = 25) -> list[dict[str, Any]]:
        return self._recent

    async def post_reel(self, request: dict[str, Any], video: Path, thumbnail: Path | None, progress: Any) -> dict[str, Any]:
        self.calls.append(("post", request))
        return {"post_id": "999", "post": {"post_id": "999"}, "state": "scheduled", "warnings": []}

    async def delete_post(self, page_id: str, post_id: str) -> dict[str, Any]:
        self.calls.append(("delete", post_id))
        return {"post_id": post_id, "deleted": True}

    async def create_page(self, name: str, category: str | None) -> dict[str, Any]:
        raise NotBuiltYetError(f'Creating Page "{name}" needs a live discovery pass first')


def client_with(tmp_path: Path, suite: FakeSuite, **settings: Any) -> TestClient:
    (tmp_path / "clip.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64)
    config = Settings(_env_file=None, OUTPUT_DIR=tmp_path, FACEBOOK_GAP_MIN_SECONDS=0, FACEBOOK_GAP_MAX_SECONDS=0, **settings)
    return TestClient(create_app(config, pool=AccountPool.of([suite], pacing=(0, 0))))


def settle(client: TestClient, job_id: str) -> dict[str, Any]:
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        body = client.get(f"/v1/jobs/{job_id}?wait=1").json()
        if body["status"] not in ("queued", "running"):
            return body
    raise AssertionError("never settled")


def test_a_reel_is_a_job_carrying_every_share_option(tmp_path: Path) -> None:
    suite = FakeSuite()
    with client_with(tmp_path, suite) as client:
        response = client.post(
            "/v1/reels",
            json={"page_id": PAGE, "video": "/files/clip.mp4", "description": "hi", "schedule_at": "2026-11-01T10:00:00+05:45", "remix": "off", "audience": "public", "share_to_story": False},
        )
        assert response.status_code == 202
        done = settle(client, response.json()["id"])
    assert done["status"] == "completed" and done["result"]["post_id"] == "999"
    [(_, request)] = suite.calls
    assert request["remix"] == "off" and request["share_to_story"] is False and request["schedule_at"].startswith("2026-11-01")


def test_the_same_caption_posted_in_the_last_two_hours_is_returned_not_posted_again(tmp_path: Path) -> None:
    suite = FakeSuite(recent=[{"post_id": "111", "description": "hi", "created_at": int(time.time()) - 30}])
    with client_with(tmp_path, suite) as client:
        done = settle(client, client.post("/v1/reels", json={"page_id": PAGE, "video": "/files/clip.mp4", "description": "hi"}).json()["id"])
    assert done["result"]["deduplicated"] is True and done["result"]["post_id"] == "111"
    assert suite.calls == []


def test_a_draft_and_a_schedule_are_not_both_asked_for(tmp_path: Path) -> None:
    with client_with(tmp_path, FakeSuite()) as client:
        response = client.post("/v1/reels", json={"page_id": PAGE, "video": "/files/clip.mp4", "draft": True, "schedule_at": "2026-11-01T10:00:00Z"})
    assert response.status_code == 422


def test_a_page_at_its_daily_cap_is_a_429(tmp_path: Path) -> None:
    with client_with(tmp_path, FakeSuite(), FACEBOOK_PER_PAGE_PER_DAY=1) as client:
        settle(client, client.post("/v1/reels", json={"page_id": PAGE, "video": "/files/clip.mp4", "dedupe": False}).json()["id"])
        refused = client.post("/v1/reels", json={"page_id": PAGE, "video": "/files/clip.mp4", "dedupe": False})
        deleted = client.delete(f"/v1/posts/999?page_id={PAGE}")
        assert settle(client, deleted.json()["id"])["result"]["deleted"] is True
    assert refused.status_code == 429


def test_pages_are_listed_with_the_person(tmp_path: Path) -> None:
    with client_with(tmp_path, FakeSuite()) as client:
        body = client.get("/v1/pages").json()
    assert body["pages"][0]["name"] == "WildStory" and body["person"] == {"name": "P"}


def test_create_page_is_a_501_until_a_live_discovery_pass_exists(tmp_path: Path) -> None:
    with client_with(tmp_path, FakeSuite()) as client:
        response = client.post("/v1/pages/create", json={"name": "A new Page"})
    assert response.status_code == 501
    assert response.json()["code"] == "not_implemented"
