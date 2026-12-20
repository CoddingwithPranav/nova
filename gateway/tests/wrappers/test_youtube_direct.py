"""Studio reads without a browser: the signature, the cache, the fallback."""

import asyncio
import hashlib
from pathlib import Path

from wrappers.youtube.direct import ORIGIN, TTL, StudioDirect

CONFIG = {"key": "K", "context": {"client": {"clientName": 62}}, "channel": "UCx", "session_index": 1, "page_id": "P"}
COOKIES = [{"name": "SAPISID", "value": "abc", "domain": ".youtube.com"}, {"name": "SID", "value": "s", "domain": ".youtube.com"},
           {"name": "NID", "value": "n", "domain": ".google.com"}]


class Clock:
    def __init__(self) -> None:
        self.now = 1_000_000.0

    def __call__(self) -> float:
        return self.now


def test_the_request_is_signed_as_the_page_signs_it(tmp_path: Path) -> None:
    headers = StudioDirect.headers(CONFIG, COOKIES, 1_000_000.0)
    expected = hashlib.sha1(f"1000000 abc {ORIGIN}".encode()).hexdigest()
    assert headers is not None
    assert headers["authorization"] == f"SAPISIDHASH 1000000_{expected}"
    assert headers["x-goog-authuser"] == "1" and headers["x-goog-pageid"] == "P"
    assert headers["cookie"] == "SAPISID=abc; SID=s"  # only YouTube's cookies go to Studio


def test_no_sapisid_means_no_direct_call() -> None:
    assert StudioDirect.headers(CONFIG, [{"name": "SID", "value": "s", "domain": ".youtube.com"}], 0) is None


def test_the_channel_is_named_in_the_context() -> None:
    sent = StudioDirect.payload(CONFIG, {"videoIds": ["a"]})
    assert sent["videoIds"] == ["a"]
    assert sent["context"]["user"]["delegationContext"]["externalChannelId"] == "UCx"
    assert "user" not in CONFIG["context"]  # the cached config is never mutated


def test_a_remembered_config_lasts_its_ttl_and_survives_a_restart(tmp_path: Path) -> None:
    clock = Clock()
    path = tmp_path / "studio.json"
    direct = StudioDirect(path, clock)
    direct.remember(CONFIG)
    assert StudioDirect(path, clock).known("UCx") is not None
    clock.now += TTL + 1
    assert direct.known("UCx") is None


def test_an_unknown_channel_goes_through_the_page(tmp_path: Path) -> None:
    direct = StudioDirect(tmp_path / "s.json")
    assert asyncio.run(direct.call("UCnobody", "creator/get_creator_videos", {}, COOKIES)) is None


def test_a_half_config_is_not_remembered(tmp_path: Path) -> None:
    direct = StudioDirect(tmp_path / "s.json")
    direct.remember({"key": "K", "channel": "UCx"})  # no context
    assert direct.known("UCx") is None
