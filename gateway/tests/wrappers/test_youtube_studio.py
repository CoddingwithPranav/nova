"""YouTube Studio's JSON, read the way the wrapper reads it - against captured answers."""

import json
from datetime import date
from pathlib import Path

from wrappers.youtube import studio
from wrappers.youtube.client import comments_from, mismatches

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "youtube"


def fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text())


def test_a_listed_video_reads_as_a_private_draft_with_its_checks() -> None:
    [video] = studio.videos_of(fixture("list_creator_videos.json")["response"])
    assert video["video_id"] == "demoVid0003"
    assert video["privacy"] == "private"
    assert video["draft"] is True
    assert video["status"] == "processed"
    assert video["processing"] is False
    assert video["made_for_kids"] is False
    assert video["checks"]["copyright"] == "completed"
    assert video["checks"]["restricted"] is False
    assert video["is_short"] is False
    assert video["url"] == "https://www.youtube.com/watch?v=demoVid0003"
    assert video["duration_seconds"] == 754.12


def test_the_dashboard_keeps_typical_and_lifetime_apart_from_the_current_reading() -> None:
    flat = studio.flatten_analytics([fixture("get_channel_dashboard.json")["response"]])
    assert flat["totals"] == {"EXTERNAL_VIEWS": 0, "EXTERNAL_WATCH_TIME_SECONDS": 0.0, "SUBSCRIBERS_NET_CHANGE": 0}
    assert "DASHBOARD_FACT_ANALYTICS_LIFETIME_SUBSCRIBERS" in flat["sections"]


def test_analytics_tables_carry_their_labels_and_the_headline_reads_studio_names() -> None:
    answers = fixture("analytics_answers.json")["answers"]
    flat = studio.flatten_analytics(answers)
    tables = {table["source"].split(".")[-1]: table for table in flat["tables"]}

    traffic = tables["BY_TRAFFIC_SOURCE"]["rows"]
    assert traffic[0] == {"TRAFFIC_SOURCE_TYPE": "YT_SEARCH", "EXTERNAL_VIEWS": 115, "EXTERNAL_WATCH_TIME_SECONDS": 1034.931}
    assert tables["BY_DAY"]["rows"][0]["DAY"] == 20251008
    assert {row["DEVICE_PLATFORM_TYPE"] for row in tables["BY_DEVICE"]["rows"]} >= {"MOBILE", "TABLET"}
    top = tables["TOP_VIDEOS"]["rows"][0]
    assert top["VIDEO"] == "Ha72oU4HCyA" and top["VIDEO_THUMBNAIL_IMPRESSIONS_VTR"] == 1.44

    headline = studio.headline(flat["totals"])
    assert headline["views"] == 119
    assert headline["average_view_percent"] == 53.04
    assert headline["shorts_viewed_rate"] == 60
    assert headline["engaged_views"] == 59


def test_every_query_restricts_to_its_channel_and_a_video_query_to_its_video() -> None:
    channel = studio.analytics_queries("UC" + "x" * 22, video_id=None, start=date(2026, 9, 1), end=date(2026, 10, 1))
    video = studio.analytics_queries("UC" + "x" * 22, video_id="abcdefghijk", start=date(2026, 9, 1), end=date(2026, 10, 1))
    assert "TOP_VIDEOS" in channel and "TOP_VIDEOS" not in video
    for query in video.values():
        restricts = {r["dimension"]["type"]: r["inValues"] for r in query["query"]["restricts"]}
        assert restricts == {"USER": ["UC" + "x" * 22], "VIDEO": ["abcdefghijk"]}
        assert query["query"]["timeRange"] == {"dateIdRange": {"inclusiveStart": 20260901, "exclusiveEnd": 20261001}}
    body = studio.dashboard_body("UC" + "x" * 22, {"TOTALS": channel["TOTALS"]})
    assert body["dashboardParams"]["factsAnalyticsParams"]["nodes"][0]["key"] == "TOTALS"


def test_the_switcher_names_each_google_account_with_its_authuser_and_channel() -> None:
    channels = studio.channels_from_switcher(fixture("account_switcher.json")["response"])
    assert [(c["title"], c["channel_id"], c["authuser"]) for c in channels] == [
        ("Pranav Mishra", "UCdemochannel03xxxxxxxxx", 0),
        ("Demo Kitchen", "UCdemochannel05xxxxxxxxx", 1),
    ]
    assert channels[0]["selected"] is True


def test_a_video_id_is_read_out_of_any_youtube_link() -> None:
    assert studio.video_id_from("https://youtube.com/shorts/demoVid0001") == "demoVid0001"
    assert studio.video_id_from("https://www.youtube.com/watch?v=demoVid0003&t=3") == "demoVid0003"
    assert studio.video_id_from("https://youtu.be/demoVid0003") == "demoVid0003"
    assert studio.video_id_from("no link here") is None


def test_comments_are_found_wherever_a_screen_carries_them() -> None:
    captured = [{"body": {"cards": [{"commentsSnapshotItem": {"commentId": "c1", "content": {"runs": [{"text": "great"}]}, "authorText": {"simpleText": "@a"}}}]}}]
    assert comments_from(captured) == [
        {"id": "c1", "video_id": None, "text": "great", "author": "@a", "likes": None, "published": None, "replies": None}
    ]


def test_comments_are_read_from_the_real_comment_get_comments_shape() -> None:
    # `comment/get_comments` — the Comments Inbox's real RPC, captured live
    # 2026-10-09 — nests a comment under commentThreadRenderer.comment.commentRenderer,
    # not under a `commentsSnapshotItem` as the synthetic fixture above assumes.
    # `comments_from`'s recursive walk is generic enough to read both.
    captured = [{"body": fixture("get_comments.json")["response"]}]
    assert comments_from(captured) == [
        {
            "id": "UgzfpnG5nH9loz70teJ4AaABAg",
            "video_id": None,
            "text": "Paul death 😢😢😢😢😢😢😢😢😢",
            "author": "@viewer-two",
            "likes": None,
            "published": "2 years ago",
            "replies": None,
        }
    ]


def test_a_read_back_that_differs_from_the_request_is_named() -> None:
    video = {"title": "Old", "description": "same", "made_for_kids": False, "privacy": "private"}
    assert mismatches({"title": "New", "description": "same", "visibility": "public"}, video) == [
        "title reads back as 'Old'",
        "visibility reads back as private",
    ]
    assert mismatches({"title": "Old", "draft": True, "visibility": "public"}, video) == []
    assert mismatches({"title": "x"}, None) == ["Studio did not list the video yet; its settings could not be read back"]


def test_with_next_points_a_switcher_link_at_studio():
    link = studio.with_next(
        "/signin?action_handle_signin=true&authuser=1&next=%2Fchannel_switcher&skip_identity_prompt=true",
        "https://studio.youtube.com/channel/UCdemochannel05xxxxxxxxx",
    )
    assert link.startswith("https://www.youtube.com/signin?")
    assert "authuser=1" in link and "skip_identity_prompt=true" in link
    assert link.endswith("next=https%3A%2F%2Fstudio.youtube.com%2Fchannel%2FUCdemochannel05xxxxxxxxx")
    assert link.count("next=") == 1
