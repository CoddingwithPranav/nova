"""Flow lite: render state from captured replies, the HTTP wait, and the submit gate."""

import asyncio
from pathlib import Path

from wrappers.flow import lite, rpc
from wrappers.flow.direct import DirectError

FIXTURES = Path(__file__).parent / "fixtures" / "flow_rpc"
VIDEO_ID = "3c9c533b-1bbc-4c00-b359-f04ad8fd673c"


def payload(name: str, rpc_id: str):
    return dict(rpc.frames((FIXTURES / name).read_text()))[rpc_id]


def test_render_state_is_read_from_the_status_poll() -> None:
    assert lite.media_status(payload("video_status_pending_jwpduf.txt", "jwpduf"), VIDEO_ID) == lite.RENDERING
    assert lite.media_status(payload("video_status_done_jwpduf.txt", "jwpduf"), VIDEO_ID) == lite.DONE
    assert lite.media_status(payload("video_fetch_as29s.txt", "as29s"), VIDEO_ID) == lite.DONE
    assert lite.media_status(payload("video_fetch_as29s.txt", "as29s"), "someone-else") is None


class FakeDirect:
    def __init__(self, replies) -> None:
        self.replies = list(replies)
        self.calls = 0

    async def aclose(self) -> None:
        self.closed = True

    async def call(self, rpc_id, args):
        self.calls += 1
        self.args = args
        reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        if isinstance(reply, Exception):
            raise reply
        return reply


def item(state: int, url: str | None = None) -> list:
    meta = [[1, 0], "prompt", None, None, None, None, [None, [["model", 1]]], None, [state], 1]
    if url:
        meta.append(url)
    return [VIDEO_ID, "p", "w", "CAE", None, meta]


async def run(direct, deadline_s: float = 5.0):
    loop = asyncio.get_running_loop()
    return await lite.await_media(direct, VIDEO_ID, want="video", deadline=loop.time() + deadline_s, poll=0)


async def test_the_clip_url_is_returned_once_flow_has_it() -> None:
    url = f"https://flow-content.google/video/{VIDEO_ID}?Expires=1&Signature=x"
    direct = FakeDirect([item(2), item(lite.RENDERING), item(lite.DONE, url)])

    assert await run(direct) == url
    assert direct.calls == 3
    assert direct.args == [VIDEO_ID, None, [2]]  # [1] would answer with the thumbnail


async def test_done_without_a_clip_url_falls_back_to_the_page() -> None:
    poster = f"https://flow-content.google/image/{VIDEO_ID}?Expires=1"
    assert await run(FakeDirect([item(lite.DONE, poster)])) is None


async def test_an_unknown_state_falls_back_to_the_page() -> None:
    assert await run(FakeDirect([item(99)])) is None


async def test_reads_that_keep_failing_fall_back_to_the_page() -> None:
    direct = FakeDirect([DirectError("refused")])

    assert await run(direct) is None
    assert direct.calls == lite.MAX_READ_FAILURES


async def test_a_passing_deadline_falls_back() -> None:
    assert await run(FakeDirect([item(lite.RENDERING)]), deadline_s=0.05) is None


async def test_the_gate_admits_one_page_at_a_time_and_releases_once() -> None:
    gate = asyncio.Semaphore(1)
    first = await lite.GateHold(gate).acquire()
    waiting = asyncio.create_task(lite.GateHold(gate).acquire())
    await asyncio.sleep(0)
    assert not waiting.done()

    first.release()
    first.release()  # a second release must not open a second slot
    second = await asyncio.wait_for(waiting, 1)
    assert gate.locked()
    second.release()
    assert not gate.locked()


def test_blocked_hosts_leave_the_app_and_recaptcha_alone() -> None:
    def blocked(url: str) -> bool:
        return any(p.match(url) for p in lite.BLOCKED)

    assert blocked("https://www.google-analytics.com/g/collect?v=2")
    assert not blocked(f"https://flow-content.google/image/{VIDEO_ID}?Expires=1")  # the picker shows uploads
    assert not blocked("https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=YhhmEf")
    assert not blocked("https://www.google.com/recaptcha/enterprise.js?render=k")
    assert not blocked("https://www.gstatic.com/recaptcha/releases/x/recaptcha__en.js")


class _Tokens:
    def __init__(self, ok: bool) -> None:
        self.ok = ok
        self.closed = False

    async def _tokens(self, *, fresh: bool = False):
        if not self.ok:
            raise DirectError("signed out")
        return object()

    async def aclose(self) -> None:
        self.closed = True


def _lite_client(tmp_path: Path):
    from core.accounts import Account
    from wrappers.flow.client import FlowClient

    account = Account(id="p", label="p", cookie_file=tmp_path / "c.sqlite", profile_dir=tmp_path / "n",
                      extra={"project_url": "https://flow.google.com/project/abc"})
    return FlowClient(account=account, output_dir=tmp_path / "out", lite_mode=True)


async def test_a_lite_start_proves_the_login_without_loading_flow(tmp_path: Path) -> None:
    client = _lite_client(tmp_path)
    reader = _Tokens(ok=True)

    async def direct():
        return reader

    async def no_page():
        raise AssertionError("a signed-in lite start must not open the Flow app")

    client._direct = direct  # type: ignore[method-assign]
    client._new_page = no_page  # type: ignore[method-assign]
    await client._probe()
    assert reader.closed


async def test_a_lite_start_not_proved_over_http_checks_the_page(tmp_path: Path) -> None:
    client = _lite_client(tmp_path)

    async def direct():
        return _Tokens(ok=False)

    opened: list[bool] = []

    async def page():
        opened.append(True)
        raise RuntimeError("page check reached")

    client._direct = direct  # type: ignore[method-assign]
    client._new_page = page  # type: ignore[method-assign]
    try:
        await client._probe()
    except RuntimeError:
        pass
    assert opened == [True]


async def test_a_refused_reader_is_rebuilt_on_the_current_login() -> None:
    """The keeper rotated the login mid-render: the old reader is refused until replaced."""
    url = f"https://flow-content.google/video/{VIDEO_ID}?Expires=1&Signature=x"
    stale = FakeDirect([DirectError("superseded session")])
    fresh = FakeDirect([item(lite.DONE, url)])
    built: list[FakeDirect] = []

    async def reconnect():
        built.append(fresh)
        return fresh

    loop = asyncio.get_running_loop()
    got = await lite.await_media(stale, VIDEO_ID, want="video", deadline=loop.time() + 5, poll=0, reconnect=reconnect)

    assert got == url
    assert built == [fresh] and stale.calls == lite.RECONNECT_AFTER
    assert getattr(stale, "closed", False) and getattr(fresh, "closed", False)


# Captured from the gateway log, 2026-11-07: every read of a dropped Omni 1.2 clip.
DROPPED = ')]}\'\n\n106\n[["wrb.fr","as29s",null,null,null,[5],"generic"],["di",268],["af.httprm",268,"-76044"]]'


def test_an_error_frame_is_read_as_flows_status() -> None:
    from wrappers.flow.direct import RpcStatusError, payload

    try:
        payload(DROPPED, "as29s")
    except RpcStatusError as exc:
        assert exc.code == 5
    else:
        raise AssertionError("an error frame must raise")


async def test_a_clip_flow_removed_after_taking_it_fails_at_once() -> None:
    import pytest

    from wrappers.flow.direct import RpcStatusError

    gone = RpcStatusError("as29s status 5", lite.NOT_FOUND)
    direct = FakeDirect([item(2), *[gone] * lite.MAX_READ_FAILURES])
    with pytest.raises(lite.MediaDroppedError, match="removed it"):
        await run(direct)


async def test_not_found_before_the_clip_was_ever_seen_is_only_a_failed_read() -> None:
    from wrappers.flow.direct import RpcStatusError

    direct = FakeDirect([RpcStatusError("as29s status 5", lite.NOT_FOUND)])
    assert await run(direct) is None
