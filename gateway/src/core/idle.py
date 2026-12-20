"""Close browsers nobody is using, and close them sooner when memory is short.

Every account's Playwright browser used to stay open from its first request
until the gateway stopped. On the server that was seven Flow profiles and two
ChatGPT profiles, each 200-400 MB, alive for a day and a half, inside a 4 GiB
container: the kernel OOM-killed their tabs every half hour, Firefox restarted
them, and the host sat in swap with a load average near 300 (2026-09-27).

So a browser is closed once it has been idle for `BROWSER_IDLE_SECONDS`
(default 15 minutes - longer than Flow's ten-minute rest between video
batches, so a batch in progress keeps its browser), and when the container's
own memory passes `MEMORY_PRESSURE_RATIO` of its limit, any browser idle for
`BROWSER_PRESSURE_IDLE_SECONDS` goes too. The next request starts it again,
which is the path every first request already takes.

"Idle" is precise, not a guess: a client counts the pages it has open
(`PageUse.opened` follows each page's `close` event) and is busy while any is
open, or while a render holds its lock; a start in flight has just touched it. A busy
browser is never closed, under pressure or not - an OOM-killed tab loses the
render; a closed idle browser loses a few seconds of the next start.
"""

from __future__ import annotations

import asyncio
import contextlib
import ctypes
import ctypes.util
import heapq
import os
import time
import weakref
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

from core.firefox.profiles import logger

IDLE_ENV = "BROWSER_IDLE_SECONDS"
PRESSURE_IDLE_ENV = "BROWSER_PRESSURE_IDLE_SECONDS"
PRESSURE_RATIO_ENV = "MEMORY_PRESSURE_RATIO"
MAX_BROWSERS_ENV = "MAX_BROWSERS"
LAUNCH_HEADROOM_ENV = "LAUNCH_HEADROOM_MB"
#: Memory a browser start needs free under the container's limit. Measured on
#: nova: one Flow Firefox with its content processes is ~1.1 GB at launch and
#: ~1.7 GB mid-render (2026-10-04, 2026-10-20).
DEFAULT_LAUNCH_HEADROOM_MB = 1800.0
DEFAULT_IDLE = 900.0
DEFAULT_PRESSURE_IDLE = 60.0
DEFAULT_PRESSURE_RATIO = 0.8
REAP_INTERVAL = 30.0
CGROUP = Path("/sys/fs/cgroup")


class PageUse:
    """How many pages a client has open, and when it was last touched."""

    def __init__(self) -> None:
        self.open = 0
        self.last_used = time.monotonic()
        self._counted: dict[int, bool] = {}

    def touch(self) -> None:
        self.last_used = time.monotonic()

    def opened(self, page: Any) -> Any:
        """Count `page` until it closes. Returns it, so a call site stays one line."""
        self.open += 1
        self.touch()
        self._counted[id(page)] = True

        def closed(*_: Any) -> None:
            if not self._counted.pop(id(page), False):
                return  # already closed, or parked (not counted)
            self.open = max(0, self.open - 1)
            self.touch()

        try:
            page.on("close", closed)
        except Exception:  # noqa: BLE001 - an uncountable page must not stay "open" for ever
            closed()
        return page

    def park(self, page: Any) -> None:
        """`page` stays open for reuse but is not in use: it no longer keeps the
        client busy, so the reaper may still close an idle browser around it."""
        if self._counted.get(id(page)):
            self._counted[id(page)] = False
            self.open = max(0, self.open - 1)
            self.touch()

    def unpark(self, page: Any) -> None:
        """A parked page taken back into use."""
        if self._counted.get(id(page)) is False:
            self._counted[id(page)] = True
            self.open += 1
        self.touch()

    @property
    def busy(self) -> bool:
        return self.open > 0

    def idle_for(self, now: float | None = None) -> float:
        return (time.monotonic() if now is None else now) - self.last_used


class Reapable(Protocol):
    use: PageUse
    _start_lock: asyncio.Lock

    def running(self) -> bool: ...
    def busy(self) -> bool: ...
    async def close(self) -> None: ...


_clients: weakref.WeakSet[Any] = weakref.WeakSet()


def register(client: Any) -> None:
    """Put a browser client under the reaper. Weak: a dropped pool is forgotten."""
    _clients.add(client)


def _seconds(name: str, default: float) -> float:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return max(0.0, float(raw))
    except ValueError:
        logger.warning(f"Ignoring non-numeric {name}={raw!r}; using {default}.")
        return default


def _cgroup_memory(root: Path) -> tuple[int, int] | None:
    """(used, limit) in bytes, droppable page cache not counted; None without a limit."""
    try:
        limit_text = (root / "memory.max").read_text().strip()
        if limit_text == "max":
            return None
        limit = int(limit_text)
        current = int((root / "memory.current").read_text().strip())
        inactive = 0
        for line in (root / "memory.stat").read_text().splitlines():
            key, _, value = line.partition(" ")
            if key == "inactive_file":
                inactive = int(value)
                break
    except (OSError, ValueError):
        return None
    if limit <= 0:
        return None
    return max(0, current - inactive), limit


def memory_free_bytes(root: Path = CGROUP) -> int | None:
    """How far this container is below its memory limit, or None with no limit."""
    read = _cgroup_memory(root)
    return None if read is None else max(0, read[1] - read[0])


def launch_headroom_bytes() -> int:
    """Free memory a browser start waits for; 0 turns the memory gate off."""
    return int(_seconds(LAUNCH_HEADROOM_ENV, DEFAULT_LAUNCH_HEADROOM_MB) * 1024 * 1024)


def _load_malloc_trim() -> Callable[[int], int] | None:
    try:
        libc = ctypes.CDLL(ctypes.util.find_library("c") or "libc.so.6")
        return libc.malloc_trim
    except (OSError, AttributeError):
        return None  # not glibc (musl, macOS): nothing to trim


_malloc_trim = _load_malloc_trim()


def trim_heap() -> bool:
    """Hand memory the gateway has already freed back to the kernel.

    glibc keeps freed heap pages for reuse rather than returning them, and a
    heap churned by multi-megabyte base64 images and videos fragments so that
    almost none come back on their own. On nova the gateway's Python process
    sat at 2.59 GB after twelve hours; `malloc_trim(0)` took it to 0.76 GB
    (2026-10-21). Those 1.8 GB counted against the container's limit, so the
    launch gate read "985 MB free, 1800 MB needed, 0 browser(s) busy" for
    hours - nothing to close, no Flow browser could start, and the lab's three
    Flow slots stayed held by renders that never reached Flow.
    """
    if _malloc_trim is None:
        return False
    try:
        _malloc_trim(0)
    except Exception:  # noqa: BLE001 - a trim is an optimisation, never a failure
        return False
    return True


class MemoryFullError(OSError):
    """No room for another browser, and none freed up in time.

    An `OSError` (ENOMEM is one) so every client's start path files it as a
    start failure, and Flow's as a *transient* one: the job waits in the queue
    and the account is tried again, rather than a browser launched into the
    kernel's OOM killer.
    """


def memory_ratio(root: Path = CGROUP) -> float | None:
    """This container's memory use as a fraction of its limit, or None.

    Page cache the kernel can drop (`inactive_file`) is not counted, the way
    `docker stats` does not: counting it reads a container that has merely
    written files as one about to be OOM-killed.
    """
    read = _cgroup_memory(root)
    return None if read is None else read[0] / read[1]


def pressure_ratio() -> float:
    """The memory fraction past which the container counts as short."""
    return _seconds(PRESSURE_RATIO_ENV, DEFAULT_PRESSURE_RATIO)


def busy_browsers() -> list[str]:
    """The browsers serving a request or holding a page right now."""
    out: list[str] = []
    for client in list(_clients):
        with contextlib.suppress(Exception):
            if client.running() and client.busy():
                out.append(_label(client))
    return out


def _label(client: Any) -> str:
    name = getattr(client, "display_name", None) or type(client).__name__
    account = getattr(client, "id", None)
    with contextlib.suppress(Exception):
        account = account or client.account.id
    return f"{name} ({account})" if account else str(name)


async def reap(
    clients: list[Any] | None = None,
    *,
    ratio: float | None = None,
    now: float | None = None,
) -> list[str]:
    """Close every running, idle client past its threshold. Returns their labels."""
    idle = _seconds(IDLE_ENV, DEFAULT_IDLE)
    pressure_idle = _seconds(PRESSURE_IDLE_ENV, DEFAULT_PRESSURE_IDLE)
    limit = _seconds(PRESSURE_RATIO_ENV, DEFAULT_PRESSURE_RATIO)
    pressed = ratio is not None and limit > 0 and ratio >= limit
    threshold = pressure_idle if pressed else idle
    if threshold <= 0 and not pressed:
        return []  # BROWSER_IDLE_SECONDS=0 turns the idle close off
    closed: list[str] = []
    candidates = list(_clients) if clients is None else clients
    # Longest idle first, so pressure frees the browser least likely to be wanted.
    candidates.sort(key=lambda c: c.use.idle_for(now), reverse=True)
    for client in candidates:
        try:
            if not client.running() or client.busy():
                continue
            if client.use.idle_for(now) < threshold:
                continue
            # Under the start lock, and re-checked there: a request that began
            # while this was deciding owns the browser now. `start()` touches
            # before it takes the lock, so a start in flight reads as recent.
            async with client._start_lock:
                if (
                    not client.running()
                    or client.busy()
                    or client.use.idle_for(now) < threshold
                ):
                    continue
                await client.close()
        except Exception as exc:  # noqa: BLE001 - one bad client must not stop the rest
            logger.warning(f"Could not close idle browser {_label(client)}: {exc}")
            continue
        closed.append(_label(client))
    if closed:
        why = f"memory at {ratio:.0%} of the limit" if pressed and ratio is not None else f"idle {threshold:.0f}s"
        logger.info(f"Closed {len(closed)} browser(s), {why}: {', '.join(closed)}")
    return closed


BROWSER_OOM_SCORE = 1000

#: How long a start waits for a browser to free up before it starts anyway.
#: Failing open: a cap that turns into an outage is worse than the pile-up.
MAKE_ROOM_WAIT_SECONDS = 600.0
MAKE_ROOM_POLL_SECONDS = 3.0


def max_browsers() -> int:
    """The most browsers running at once; 0 (the default) is no cap."""
    raw = os.getenv(MAX_BROWSERS_ENV, "").strip()
    try:
        return max(0, int(raw)) if raw else 0
    except ValueError:
        return 0


def _running(client: Any) -> bool:
    with contextlib.suppress(Exception):
        return bool(client.running())
    return False


def _busy(client: Any) -> bool:
    with contextlib.suppress(Exception):
        return bool(client.busy())
    return True


#: One browser launches at a time. The cap is checked against *running*
#: browsers, so starts that checked at the same moment all saw room: six
#: launched together after a restart, past a cap of four, and the gateway hit
#: its limit again (nova, 2026-10-03). Held around the check and the launch,
#: the next start sees the last one running. On two cores, launches one at a
#: time are also faster than six at once.
#:
#: The gate is first in line by priority, then by arrival. A holder can wait
#: minutes inside it for a slot, so a plain FIFO put a Studio upload behind
#: every Flow render and ChatGPT drawing that asked first, and posts sat for
#: hours (nova, 2026-10-19). A client's `launch_priority` (lower first; 1 by
#: default) lets the creator dashboards - the posts - go next.
class PriorityGate:
    """An asyncio lock handed to the waiter with the lowest (priority, arrival)."""

    def __init__(self) -> None:
        self._locked = False
        self._waiters: list[tuple[int, int, asyncio.Future[None]]] = []
        self._arrivals = 0

    def locked(self) -> bool:
        return self._locked

    async def acquire(self, priority: int = 1) -> None:
        if not self._locked and not self._waiters:
            self._locked = True
            return
        future: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._arrivals += 1
        heapq.heappush(self._waiters, (priority, self._arrivals, future))
        try:
            await future
        except asyncio.CancelledError:
            if future.done() and not future.cancelled():
                self.release()  # handed over just as it was cancelled: pass it on
            raise

    def release(self) -> None:
        while self._waiters:
            _, _, future = heapq.heappop(self._waiters)
            if not future.done():
                future.set_result(None)  # ownership passes; still locked
                return
        self._locked = False

    @contextlib.asynccontextmanager
    async def hold(self, priority: int = 1) -> Any:
        await self.acquire(priority)
        try:
            yield
        finally:
            self.release()


_LAUNCH_GATE: PriorityGate | None = None


def _launch_gate() -> PriorityGate:
    global _LAUNCH_GATE
    if _LAUNCH_GATE is None:
        _LAUNCH_GATE = PriorityGate()
    return _LAUNCH_GATE


def launch_priority(client: Any) -> int:
    with contextlib.suppress(Exception):
        return int(getattr(client, "launch_priority", 1))
    return 1


# One launch at a time is the gate's point, so a launch that never ends stops
# every other: a Nova Browser command Firefox never answered held it for good
# (nova, 2026-10-31), and Flow, ChatGPT and YouTube starts all queued behind it.
SLOT_TIMEOUT_ENV = "BROWSER_SLOT_TIMEOUT_SECONDS"
DEFAULT_SLOT_TIMEOUT = 180.0


class LaunchTimeoutError(TimeoutError):
    """A browser start held the launch gate past its deadline and was abandoned."""


def slot_timeout() -> float:
    try:
        value = float(os.getenv(SLOT_TIMEOUT_ENV, DEFAULT_SLOT_TIMEOUT))
    except ValueError:
        return DEFAULT_SLOT_TIMEOUT
    return value if value > 0 else DEFAULT_SLOT_TIMEOUT


@contextlib.asynccontextmanager
async def browser_slot(starting: Any) -> Any:
    """Hold the launch gate, make room under the cap, and launch inside it.

    The launch itself gets `slot_timeout()`; waiting for the gate and for room
    does not count against it.
    """
    async with _launch_gate().hold(launch_priority(starting)):
        await make_room(starting)
        limit = slot_timeout()
        deadline = asyncio.timeout(limit)
        try:
            async with deadline:
                yield
        except TimeoutError as exc:
            if not deadline.expired():
                raise  # the launch's own timeout, with its own message
            raise LaunchTimeoutError(
                f"Starting {_label(starting)} took longer than {limit:.0f}s; abandoned it so other "
                "browsers can start"
            ) from exc


async def make_room(
    starting: Any,
    *,
    clients: list[Any] | None = None,
    limit: int | None = None,
    wait_seconds: float = MAKE_ROOM_WAIT_SECONDS,
    poll_seconds: float = MAKE_ROOM_POLL_SECONDS,
    free_memory: Callable[[], int | None] | None = None,
    headroom: int | None = None,
    release_heap: Callable[[], object] | None = None,
) -> None:
    """Hold a browser start until fewer than `MAX_BROWSERS` are running.

    Idle-closing alone was not enough: busy browsers are never idle, and a
    film's shots rotating across Flow accounts plus a ChatGPT account walk
    opened twelve Firefoxes at once, filled the gateway's 7 GiB and wedged it
    (nova, 2026-10-03, twice in an hour). So a start first closes the
    longest-idle browser that is not busy; when every one is busy it waits for
    one to free up - a render waiting a minute for a slot, not every render
    lost. After `wait_seconds` it starts anyway rather than fail.

    The count was not enough either: four browsers past a 1.6 GB gateway do not
    fit in 5 GiB, and the kernel killed Firefoxes mid-launch 21 times in a
    night (nova, 2026-10-03). So a start also needs `LAUNCH_HEADROOM_MB` free
    under the container's limit, and that one never fails open: past
    `wait_seconds` it raises `MemoryFullError`, a transient start failure the
    queue waits out, instead of launching into the OOM killer.
    """
    cap = max_browsers() if limit is None else limit
    if headroom is None:
        # A Nova account joining its platform's running browser needs room for
        # its own pages only, not a whole Firefox (core.nova_browser).
        declared = getattr(starting, "launch_headroom", None)
        headroom = declared() if callable(declared) else None
    need = launch_headroom_bytes() if headroom is None else headroom
    read_free = memory_free_bytes if free_memory is None else free_memory
    trim = trim_heap if release_heap is None else release_heap
    if cap <= 0 and need <= 0:
        return
    deadline = time.monotonic() + wait_seconds
    told = False
    while True:
        pool = [c for c in (list(_clients) if clients is None else clients) if c is not starting and _running(c)]
        # Accounts sharing one Nova Browser count once against the cap, and one
        # joining a browser that is already running adds no browser at all.
        shared = {k for c in pool if (k := getattr(c, "shared_browser_key", None))}
        browsers = len([c for c in pool if not getattr(c, "shared_browser_key", None)]) + len(shared)
        joining = getattr(starting, "shared_browser_key", None) in shared
        free = read_free() if need > 0 else None
        short = free is not None and free < need
        if short:
            # Freed-but-kept heap is the cheapest room there is: take it back
            # before closing a browser someone may want, or waiting on one.
            await asyncio.to_thread(trim)
            free = read_free()
            short = free is not None and free < need
        if (cap <= 0 or browsers < cap or joining) and not short:
            return
        idle = sorted((c for c in pool if not _busy(c)), key=lambda c: c.use.idle_for(None), reverse=True)
        for client in idle:
            lock = getattr(client, "_start_lock", None)
            if lock is not None and lock.locked():
                continue  # starting or closing right now
            try:
                if lock is not None:
                    async with lock:
                        if _busy(client) or not _running(client):
                            continue
                        await client.close()
                else:
                    await client.close()
            except Exception as exc:  # noqa: BLE001 - one bad client must not block a start
                logger.warning(f"Could not close {_label(client)} to make room: {exc}")
                continue
            why = f"{free // 2**20} MB free, {need // 2**20} MB needed" if short else f"{cap} at most"
            logger.info(f"Closed idle browser {_label(client)} to make room for {_label(starting)} ({why})")
            if short:
                # A closed browser's memory is back within moments; read it
                # again before closing a second one.
                await asyncio.sleep(poll_seconds)
            break
        else:
            if time.monotonic() >= deadline:
                if short:
                    raise MemoryFullError(
                        f"No memory for another browser: {free // 2**20} MB free of the "
                        f"{need // 2**20} MB a start needs, and every open browser is busy. "
                        "Tried again when one finishes."
                    )
                logger.warning(f"Starting {_label(starting)} past the cap of {cap}: no browser freed up in {wait_seconds:.0f}s")
                return
            if not told:
                if short:
                    logger.info(
                        f"{_label(starting)} waits for memory: {free // 2**20} MB free, "
                        f"{need // 2**20} MB needed, {len(pool)} browser(s) busy"
                    )
                else:
                    logger.info(f"{_label(starting)} waits for a browser slot: {len(pool)} running, all busy ({cap} at most)")
                told = True
            await asyncio.sleep(poll_seconds)
            continue


def mark_browsers_expendable(proc: Path = Path("/proc")) -> int:
    """Make every Firefox process the kernel's first choice when memory runs out.

    At its cgroup's limit the kernel killed the gateway's own Python process -
    the largest single process - and every render in it went with it (nova,
    2026-10-03, twice in an hour). A killed browser loses one render, which
    the lab retries. Raising a process's own score needs no privilege.
    Returns how many were marked.
    """
    marked = 0
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            if b"firefox" not in (entry / "cmdline").read_bytes():
                continue
            score = entry / "oom_score_adj"
            if score.read_text().strip() != str(BROWSER_OOM_SCORE):
                score.write_text(str(BROWSER_OOM_SCORE))
                marked += 1
        except OSError:
            continue  # gone, or not ours
    return marked


async def reap_forever() -> None:
    """The lifespan task."""
    while True:
        await asyncio.sleep(REAP_INTERVAL)
        with contextlib.suppress(Exception):
            await asyncio.to_thread(mark_browsers_expendable)
        await asyncio.to_thread(trim_heap)
        try:
            await reap(ratio=await asyncio.to_thread(memory_ratio))
        except Exception as exc:  # noqa: BLE001 - the loop must outlive any one pass
            logger.warning(f"Browser reaper pass failed: {exc}")


__all__ = ["LaunchTimeoutError", "MemoryFullError", "PageUse", "browser_slot", "busy_browsers", "launch_headroom_bytes", "make_room", "mark_browsers_expendable", "max_browsers", "memory_free_bytes", "memory_ratio", "pressure_ratio", "reap", "reap_forever", "register", "trim_heap"]
