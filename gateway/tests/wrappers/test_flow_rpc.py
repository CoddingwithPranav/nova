"""Flow's own RPC traffic, parsed from bodies captured live on 2026-09-11.

Signatures and the project id are scrubbed; the shapes are exactly Flow's.
"""

from pathlib import Path

from wrappers.flow import rpc

FIXTURES = Path(__file__).parent / "fixtures" / "flow_rpc"
IMAGE_ID = "3953df97-3b00-421a-bc17-ac1e5532470b"
VIDEO_ID = "3c9c533b-1bbc-4c00-b359-f04ad8fd673c"
BATCH = "https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute"


def body(name: str) -> str:
    return (FIXTURES / name).read_text()


def test_an_image_submit_names_its_own_media_and_url() -> None:
    found = rpc.submitted(f"{BATCH}?rpcids=ogiZ0b&source-path=x", body("image_submit_ogiZ0b.txt"))

    assert found == ("image", [IMAGE_ID], "ogiZ0b")
    urls = rpc.media_urls(body("image_submit_ogiZ0b.txt"))
    assert urls[IMAGE_ID]["image"].startswith(
        f"https://flow-content.google/image/{IMAGE_ID}?Expires="
    )
    # Escapes undone: the URL is usable as-is.
    assert "\\u0026" not in urls[IMAGE_ID]["image"]
    assert "&KeyName=" in urls[IMAGE_ID]["image"]


def test_a_video_submit_names_its_media_but_not_its_workflow() -> None:
    found = rpc.submitted(f"{BATCH}?rpcids=YhhmEf", body("video_submit_YhhmEf.txt"))

    # 6aa14796-... is the workflow; only the media id is a result.
    assert found == ("video", [VIDEO_ID], "YhhmEf")
    assert rpc.media_urls(body("video_submit_YhhmEf.txt")) == {}


def test_a_status_poll_is_not_mistaken_for_a_submission() -> None:
    assert rpc.submitted(f"{BATCH}?rpcids=jwpduf", body("video_status_done_jwpduf.txt")) is None


def test_the_finished_video_url_comes_from_the_media_fetch() -> None:
    urls = rpc.media_urls(body("video_fetch_as29s.txt"))

    assert urls[VIDEO_ID]["video"].startswith(f"https://flow-content.google/video/{VIDEO_ID}?")
    # The thumbnail is the same id under /image/ - which is also the grid's key.
    assert urls[VIDEO_ID]["image"].startswith(f"https://flow-content.google/image/{VIDEO_ID}?")


def test_garbage_yields_nothing_so_the_grid_fallback_runs() -> None:
    assert rpc.frames("<html>not rpc</html>") == []
    assert rpc.submitted(f"{BATCH}?rpcids=ogiZ0b", ")]}'\n\n12\n[[\"e\",4]]") is None
    assert rpc.media_urls("nothing here") == {}


def test_the_watch_follows_one_video_from_submit_to_url() -> None:
    class Page:
        def on(self, *_args) -> None:
            pass

        def remove_listener(self, *_args) -> None:
            pass

    watch = rpc.RpcWatch(Page())
    # An unrelated earlier fetch must not be taken for this request's result.
    watch.feed(f"{BATCH}?rpcids=as29s", body("image_submit_ogiZ0b.txt"))
    assert watch.ids == [] and watch.url_for("video") is None

    watch.feed(f"{BATCH}?rpcids=YhhmEf", body("video_submit_YhhmEf.txt"))
    watch.feed(f"{BATCH}?rpcids=jwpduf", body("video_status_pending_jwpduf.txt"))
    assert (watch.kind, watch.ids) == ("video", [VIDEO_ID])
    assert watch.url_for("video") is None  # still rendering

    watch.feed(f"{BATCH}?rpcids=as29s", body("video_fetch_as29s.txt"))
    media_id, url = watch.url_for("video")
    assert media_id == VIDEO_ID and "/video/" in url


def test_an_uncaptured_submit_call_is_found_by_its_prompt_echo() -> None:
    # Image-to-video submits through a different rpc from text-to-video; an id
    # nobody has captured must still be recognised, by the prompt it echoes.
    prompt = "Generate a video: A red paper boat floating on a calm pond, gentle ripples, morning light"
    renamed = f"{BATCH}?rpcids=Zq9New"
    text = body("video_submit_YhhmEf.txt").replace('"YhhmEf"', '"Zq9New"')

    assert rpc.submitted(renamed, text) is None  # not without the prompt
    assert rpc.submitted(renamed, text, prompt=prompt) == (None, [VIDEO_ID], "Zq9New")
    assert rpc.submitted(renamed, text, prompt="a different prompt entirely") is None


def test_media_that_was_already_on_the_page_is_not_this_request() -> None:
    # The same prompt run twice: the earlier result is in the grid baseline.
    prompt = "Generate a video: A red paper boat floating on a calm pond, gentle ripples, morning light"
    renamed = f"{BATCH}?rpcids=Zq9New"
    text = body("video_submit_YhhmEf.txt").replace('"YhhmEf"', '"Zq9New"')
    baseline = [f"https://flow-content.google/image/{VIDEO_ID}"]

    assert rpc.submitted(renamed, text, prompt=prompt, known=baseline) is None


def test_rpc_ids_read_from_the_url() -> None:
    assert rpc.rpc_ids(f"{BATCH}?rpcids=ogiZ0b,WuwhI&x=1") == ["ogiZ0b", "WuwhI"]
    assert rpc.rpc_ids("https://example.com/") == []
