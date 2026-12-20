"""Idle browsers are closed; busy ones never are, even under memory pressure."""

import asyncio
from pathlib import Path
from typing import Any

import pytest

from core import idle
from core.idle import PageUse


class FakePage:
    def __init__(self) -> None:
        self.handlers: list[Any] = []

    def on(self, event: str, handler: Any) -> None:
        assert event == "close"
        self.handlers.append(handler)

    def close(self) -> None:
        for handler in self.handlers:
            handler(self)


class FakeClient:
    display_name = "Fake"

    def __init__(self, id: str, *, idle_for: float, running: bool = True) -> None:
        self.id = id
        self.use = PageUse()
        self.use.last_used = 1_000.0 - idle_for
        self._running = running
        self._start_lock = asyncio.Lock()
        self.rendering = False
        self.closed = False

    def running(self) -> bool:
        return self._running and not self.closed

    def busy(self) -> bool:
        return self.use.busy or self.rendering

    async def close(self) -> None:
        self.closed = True


@pytest.fixture(autouse=True)
def defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (idle.IDLE_ENV, idle.PRESSURE_IDLE_ENV, idle.PRESSURE_RATIO_ENV):
        monkeypatch.delenv(name, raising=False)
    # The memory gate reads the machine's own cgroup; the count tests are not about it.
    monkeypatch.setenv(idle.LAUNCH_HEADROOM_ENV, "0")


async def test_a_browser_idle_past_the_limit_is_closed() -> None:
    old = FakeClient("old", idle_for=idle.DEFAULT_IDLE + 1)
    recent = FakeClient("recent", idle_for=idle.DEFAULT_IDLE - 60)
    closed = await idle.reap([old, recent], ratio=0.2, now=1_000.0)
    assert closed == ["Fake (old)"]
    assert old.closed and not recent.closed


async def test_memory_pressure_closes_sooner() -> None:
    recent = FakeClient("recent", idle_for=idle.DEFAULT_PRESSURE_IDLE + 1)
    just_used = FakeClient("just-used", idle_for=5)
    await idle.reap([recent, just_used], ratio=0.9, now=1_000.0)
    assert recent.closed and not just_used.closed


async def test_a_busy_browser_is_never_closed_even_under_pressure() -> None:
    page_open = FakeClient("page", idle_for=10_000)
    page_open.use.opened(FakePage())
    rendering = FakeClient("render", idle_for=10_000)
    rendering.rendering = True
    await idle.reap([page_open, rendering], ratio=0.99, now=1_000.0)
    assert not page_open.closed and not rendering.closed


async def test_a_stopped_browser_is_left_alone() -> None:
    stopped = FakeClient("stopped", idle_for=10_000, running=False)
    assert await idle.reap([stopped], ratio=0.99, now=1_000.0) == []


async def test_zero_turns_the_idle_close_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(idle.IDLE_ENV, "0")
    old = FakeClient("old", idle_for=10_000)
    await idle.reap([old], ratio=0.1, now=1_000.0)
    assert not old.closed


def test_page_use_counts_until_each_page_closes() -> None:
    use = PageUse()
    first, second = FakePage(), FakePage()
    use.opened(first)
    use.opened(second)
    assert use.open == 2 and use.busy
    first.close()
    first.close()  # a second close event must not count twice
    assert use.open == 1
    second.close()
    assert not use.busy


def test_memory_ratio_reads_cgroup_v2(tmp_path: Path) -> None:
    (tmp_path / "memory.max").write_text("1000\n")
    (tmp_path / "memory.current").write_text("900\n")
    (tmp_path / "memory.stat").write_text("anon 700\ninactive_file 100\n")
    assert idle.memory_ratio(tmp_path) == pytest.approx(0.8)


def test_memory_ratio_without_a_limit_is_none(tmp_path: Path) -> None:
    (tmp_path / "memory.max").write_text("max\n")
    assert idle.memory_ratio(tmp_path) is None
    assert idle.memory_ratio(tmp_path / "missing") is None


async def test_the_reaper_closes_under_the_clients_own_start_lock() -> None:
    # The real clients' `busy()` must not count the start lock, or the reaper
    # - which holds it while closing - would never close anything.
    seen: list[bool] = []
    client = FakeClient("locked", idle_for=10_000)

    async def close() -> None:
        seen.append(client._start_lock.locked())
        client.closed = True

    client.close = close  # type: ignore[method-assign]
    await idle.reap([client], ratio=0.1, now=1_000.0)
    assert seen == [True]


async def test_a_start_that_began_meanwhile_keeps_its_browser() -> None:
    client = FakeClient("starting", idle_for=10_000)
    await client._start_lock.acquire()
    reaping = asyncio.create_task(idle.reap([client], ratio=0.1, now=1_000.0))
    await asyncio.sleep(0)
    client.use.last_used = 1_000.0  # what `start()` does before taking the lock
    client._start_lock.release()
    assert await reaping == []
    assert not client.closed


def test_firefox_processes_are_marked_for_the_oom_killer_first(tmp_path) -> None:
    """At the limit the kernel killed the gateway itself; a browser should go first."""
    from core.idle import BROWSER_OOM_SCORE, mark_browsers_expendable

    def proc(pid: str, cmdline: bytes, score: str = "500") -> None:
        (tmp_path / pid).mkdir()
        (tmp_path / pid / "cmdline").write_bytes(cmdline)
        (tmp_path / pid / "oom_score_adj").write_text(score)

    proc("10", b"/app/.venv/bin/python\x00homelab-gateway")
    proc("11", b"/ms-playwright/firefox-1538/firefox/firefox\x00-contentproc")
    proc("12", b"/usr/lib/firefox-esr/firefox-esr\x00-profile", str(BROWSER_OOM_SCORE))
    (tmp_path / "self").mkdir()

    assert mark_browsers_expendable(tmp_path) == 1
    assert (tmp_path / "10" / "oom_score_adj").read_text() == "500"
    assert (tmp_path / "11" / "oom_score_adj").read_text() == str(BROWSER_OOM_SCORE)


async def test_a_start_at_the_cap_closes_the_longest_idle_browser() -> None:
    oldest = FakeClient("oldest", idle_for=500)
    newer = FakeClient("newer", idle_for=50)
    busy = FakeClient("busy", idle_for=10_000)
    busy.rendering = True
    starting = FakeClient("starting", idle_for=0, running=False)
    await idle.make_room(starting, clients=[oldest, newer, busy], limit=3)
    assert oldest.closed and not newer.closed and not busy.closed


async def test_a_start_under_the_cap_closes_nothing() -> None:
    one = FakeClient("one", idle_for=500)
    await idle.make_room(FakeClient("s", idle_for=0, running=False), clients=[one], limit=3)
    assert not one.closed


async def test_a_start_waits_while_every_browser_is_busy_then_goes_when_one_frees() -> None:
    a, b = FakeClient("a", idle_for=0), FakeClient("b", idle_for=0)
    a.rendering = b.rendering = True

    async def finish_a() -> None:
        await asyncio.sleep(0.05)
        a.rendering = False

    started = asyncio.create_task(idle.make_room(FakeClient("s", idle_for=0, running=False), clients=[a, b], limit=2, poll_seconds=0.01))
    await finish_a()
    await asyncio.wait_for(started, 1)
    assert a.closed and not b.closed


async def test_a_start_goes_anyway_once_the_wait_runs_out() -> None:
    a = FakeClient("a", idle_for=0)
    a.rendering = True
    await asyncio.wait_for(idle.make_room(FakeClient("s", idle_for=0, running=False), clients=[a], limit=1, wait_seconds=0.03, poll_seconds=0.01), 1)
    assert not a.closed


async def test_no_cap_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(idle.MAX_BROWSERS_ENV, raising=False)
    a = FakeClient("a", idle_for=500)
    await idle.make_room(FakeClient("s", idle_for=0, running=False), clients=[a])
    assert not a.closed


async def test_simultaneous_starts_cannot_pass_the_cap_together(monkeypatch: pytest.MonkeyPatch) -> None:
    """Six launched at once after a restart, past a cap of four, because each checked before any ran."""
    monkeypatch.setenv(idle.MAX_BROWSERS_ENV, "2")
    monkeypatch.setattr(idle, "_clients", __import__("weakref").WeakSet())
    clients = [FakeClient(f"c{i}", idle_for=0, running=False) for i in range(3)]
    for client in clients:
        idle.register(client)

    async def start(client: FakeClient) -> None:
        async with idle.browser_slot(client):
            await asyncio.sleep(0.01)  # the launch itself
            client._running = True

    await asyncio.wait_for(asyncio.gather(*(start(c) for c in clients)), 2)
    assert sum(c.running() for c in clients) <= 2


MB = 2**20


def test_memory_free_bytes_reads_cgroup_v2(tmp_path: Path) -> None:
    (tmp_path / "memory.max").write_text(str(5000 * MB))
    (tmp_path / "memory.current").write_text(str(4000 * MB))
    (tmp_path / "memory.stat").write_text(f"anon 1\ninactive_file {500 * MB}\n")
    assert idle.memory_free_bytes(tmp_path) == 1500 * MB
    (tmp_path / "memory.max").write_text("max")
    assert idle.memory_free_bytes(tmp_path) is None


async def test_a_start_short_of_memory_closes_an_idle_browser_even_under_the_count() -> None:
    """Four browsers past a 1.6 GB gateway do not fit in 5 GiB: the count alone let the OOM killer in."""
    idle_one = FakeClient("idle", idle_for=500)
    free = iter([500 * MB, 500 * MB, 2000 * MB])  # the trim's re-read frees nothing here
    await idle.make_room(
        FakeClient("s", idle_for=0, running=False),
        clients=[idle_one],
        limit=4,
        free_memory=lambda: next(free),
        headroom=1300 * MB,
        release_heap=lambda: None,
        poll_seconds=0.01,
    )
    assert idle_one.closed


async def test_a_start_waits_for_memory_then_goes_when_a_render_frees_it() -> None:
    busy = FakeClient("busy", idle_for=0)
    busy.rendering = True
    free = {"now": 500 * MB}

    async def render_ends() -> None:
        await asyncio.sleep(0.05)
        free["now"] = 2000 * MB

    started = asyncio.create_task(
        idle.make_room(
            FakeClient("s", idle_for=0, running=False),
            clients=[busy],
            limit=0,
            free_memory=lambda: free["now"],
            headroom=1300 * MB,
            poll_seconds=0.01,
        )
    )
    await render_ends()
    await asyncio.wait_for(started, 1)
    assert not busy.closed


async def test_memory_never_fails_open() -> None:
    """Past the wait, a count cap lets the start through; a memory shortfall raises instead."""
    busy = FakeClient("busy", idle_for=0)
    busy.rendering = True
    with pytest.raises(idle.MemoryFullError):
        await asyncio.wait_for(
            idle.make_room(
                FakeClient("s", idle_for=0, running=False),
                clients=[busy],
                limit=4,
                free_memory=lambda: 500 * MB,
                headroom=1300 * MB,
                wait_seconds=0.03,
                poll_seconds=0.01,
            ),
            1,
        )
    assert not busy.closed


async def test_an_unreadable_limit_does_not_gate() -> None:
    await idle.make_room(
        FakeClient("s", idle_for=0, running=False),
        clients=[],
        limit=0,
        free_memory=lambda: None,
        headroom=1300 * MB,
    )


async def test_a_start_short_of_memory_gives_freed_heap_back_before_closing_anything() -> None:
    """glibc kept 1.8 GB the gateway had already freed (nova, 2026-10-21): "985 MB free, 0 busy", for hours."""
    idle_one = FakeClient("idle", idle_for=500)
    free = {"now": 900 * MB}
    trims: list[int] = []

    def trim() -> None:
        trims.append(1)
        free["now"] = 2700 * MB

    await idle.make_room(
        FakeClient("s", idle_for=0, running=False),
        clients=[idle_one],
        limit=4,
        free_memory=lambda: free["now"],
        headroom=1800 * MB,
        release_heap=trim,
        poll_seconds=0.01,
    )
    assert trims == [1]
    assert not idle_one.closed


async def test_a_start_with_room_does_not_trim() -> None:
    trims: list[int] = []
    await idle.make_room(
        FakeClient("s", idle_for=0, running=False),
        clients=[],
        limit=4,
        free_memory=lambda: 3000 * MB,
        headroom=1800 * MB,
        release_heap=lambda: trims.append(1),
    )
    assert trims == []


def test_trim_heap_never_raises_without_glibc(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(idle, "_malloc_trim", None)
    assert idle.trim_heap() is False


async def test_a_launch_that_never_ends_gives_the_gate_back(monkeypatch: pytest.MonkeyPatch) -> None:
    """A Firefox command nobody answered held the gate for good, and every Flow start queued behind it (nova, 2026-10-31)."""
    monkeypatch.setattr(idle, "_LAUNCH_GATE", None)
    monkeypatch.setenv(idle.SLOT_TIMEOUT_ENV, "0.2")
    monkeypatch.setattr(idle, "launch_headroom_bytes", lambda: 0)
    monkeypatch.setattr(idle, "max_browsers", lambda: 0)
    stuck, next_one = FakeClient("stuck", idle_for=0, running=False), FakeClient("next", idle_for=0, running=False)

    async def hang() -> None:
        async with idle.browser_slot(stuck):
            await asyncio.Event().wait()

    async def start() -> None:
        async with idle.browser_slot(next_one):
            next_one._running = True

    hung = asyncio.create_task(hang())
    await asyncio.sleep(0)
    await asyncio.wait_for(start(), 2)
    with pytest.raises(idle.LaunchTimeoutError, match="took longer than"):
        await hung
    assert next_one.running()


async def test_a_launchs_own_timeout_keeps_its_message(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(idle, "_LAUNCH_GATE", None)
    monkeypatch.setattr(idle, "launch_headroom_bytes", lambda: 0)
    monkeypatch.setattr(idle, "max_browsers", lambda: 0)
    with pytest.raises(TimeoutError, match="the page never loaded") as caught:
        async with idle.browser_slot(FakeClient("s", idle_for=0, running=False)):
            raise TimeoutError("the page never loaded")
    assert not isinstance(caught.value, idle.LaunchTimeoutError)
