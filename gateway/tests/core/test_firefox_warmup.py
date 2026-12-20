"""Guards for the browser warm-up.

The whole point of this module is a side effect on the developer's desktop, so
every trap it has to avoid gets a test: never launching a visible browser on a
headless host, never spawning a window per retry, and never opening a *visible*
browser when an invisible refresh would do. `conftest.py` disables auto-open and
refuses a real `Popen` globally; each test here opts back in deliberately.
"""

import asyncio
import signal
import subprocess
from pathlib import Path

import pytest

from core.firefox import warmup

URL = "https://example.test/app"


class FakeProcess:
    """Stands in for a headless Firefox that exits when asked."""

    pid = 424242

    def __init__(self) -> None:
        self.terminated = False
        self.killed = False
        self._alive = True

    def send_signal(self, sig: int) -> None:
        if sig == signal.SIGKILL:
            self.kill()
        else:
            self.terminate()

    def poll(self) -> int | None:
        return None if self._alive else 0

    def terminate(self) -> None:
        self.terminated = True
        self._alive = False

    def kill(self) -> None:
        self.killed = True
        self._alive = False

    def wait(self, timeout: float | None = None) -> int:
        return 0


@pytest.fixture(autouse=True)
def no_real_process_groups(monkeypatch: pytest.MonkeyPatch) -> list[tuple[int, int]]:
    """`os.killpg` on a fake pid must never reach a real process group."""
    sent: list[tuple[int, int]] = []

    def killpg(pid: int, sig: int) -> None:
        sent.append((pid, sig))
        raise ProcessLookupError(pid)

    monkeypatch.setattr(warmup.os, "killpg", killpg)
    return sent


@pytest.fixture
def launches(monkeypatch: pytest.MonkeyPatch) -> list[list[str]]:
    """Enable warm-up and record the command lines instead of running them."""
    calls: list[list[str]] = []
    monkeypatch.setenv(warmup.AUTO_OPEN_ENV, "1")
    monkeypatch.setenv("DISPLAY", ":0")
    monkeypatch.setattr(warmup.shutil, "which", lambda _name: "/usr/bin/firefox")
    monkeypatch.setattr(warmup, "_firefox_running", lambda *_a: False)
    monkeypatch.delenv(warmup.PROFILE_DIR_ENV, raising=False)
    # Real timings only make the suite slow; the waiting itself is covered by the
    # tests that set these deliberately.
    monkeypatch.setattr(warmup, "COLD_START_GRACE", 0.0)
    monkeypatch.setattr(warmup, "COLD_START_SETTLE", 0.0)

    def record(command: list[str], **_kwargs: object) -> FakeProcess:
        calls.append(command)
        return FakeProcess()

    monkeypatch.setattr(warmup.subprocess, "Popen", record)
    return calls


async def test_disabled_setting_launches_nothing(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(warmup.AUTO_OPEN_ENV, "0")
    result = await warmup.warm_up(URL, wait=0)
    assert not result.launched
    assert launches == []
    assert warmup.AUTO_OPEN_ENV in result.detail


async def test_headless_host_uses_background_firefox(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Firefox's own headless mode does not need a display, so a server can refresh
    # a free profile without Xvfb.
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    result = await warmup.warm_up(URL, wait=0)
    assert result.launched
    assert launches[0] == ["/usr/bin/firefox", "--headless", "--no-remote", "--allow-downgrade", URL]


async def test_headless_host_reports_when_visible_firefox_is_required(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.setenv(warmup.MODE_ENV, "window")
    result = await warmup.warm_up(URL, wait=0)
    assert not result.launched
    assert launches == []
    assert "graphical session" in result.detail


async def test_missing_firefox_is_reported_not_raised(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(warmup.shutil, "which", lambda _name: None)
    result = await warmup.warm_up(URL, wait=0)
    assert not result.launched
    assert launches == []
    assert warmup.BINARY_ENV in result.detail


async def test_launch_failure_is_reported_not_raised(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    def explode(*_args: object, **_kwargs: object) -> None:
        raise OSError("no exec")

    monkeypatch.setattr(warmup.subprocess, "Popen", explode)
    result = await warmup.warm_up(URL, wait=0)
    assert not result.launched
    assert "no exec" in result.detail


async def test_cooldown_stops_a_retry_loop_spawning_a_browser_each_time(
    launches: list[list[str]],
) -> None:
    # A degraded session retries from 60s and doubles, so without this the wrapper
    # would open a browser every minute for as long as it stayed signed out.
    first = await warmup.warm_up(URL, wait=0)
    second = await warmup.warm_up(URL, wait=0)
    assert first.launched
    assert not second.launched
    assert len(launches) == 1
    assert "recently" in second.detail


async def test_force_bypasses_the_cooldown(launches: list[list[str]]) -> None:
    await warmup.warm_up(URL, wait=0)
    assert (await warmup.warm_up(URL, wait=0, force=True)).launched
    assert len(launches) == 2


async def test_a_free_profile_is_refreshed_headlessly(launches: list[list[str]]) -> None:
    # No window may appear when nothing is holding the profile: the refresh is
    # invisible, which is what makes automatic recovery tolerable on a desktop.
    result = await warmup.warm_up(URL, wait=0)
    assert result.launched
    assert launches[0] == ["/usr/bin/firefox", "--headless", "--no-remote", "--allow-downgrade", URL]


async def test_a_running_firefox_gets_a_tab_instead(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Headless needs the profile to itself, so a second instance would only hit the
    # profile lock. The browser that is already open gets the tab.
    monkeypatch.setattr(warmup, "_firefox_running", lambda *_a: True)
    await warmup.warm_up(URL, wait=0)
    assert launches[0] == ["/usr/bin/firefox", "--new-tab", URL]


async def test_window_mode_never_goes_headless(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(warmup.MODE_ENV, "window")
    await warmup.warm_up(URL, wait=0)
    assert launches[0] == ["/usr/bin/firefox", "--new-tab", URL]


async def test_an_explicit_profile_is_named_by_its_ini_name(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # `-P <name>` takes the profiles.ini Name, which is not derivable from the
    # directory - Mozilla's "<hash>.<name>" layout is a convention, not a rule.
    profile = tmp_path / "a1b2c3d4.work"
    profile.mkdir()
    monkeypatch.setenv(warmup.PROFILE_DIR_ENV, str(profile))
    monkeypatch.setattr(warmup, "profile_names", lambda: {profile: "My Profile"})
    await warmup.warm_up(URL, wait=0)
    assert launches[0][1:3] == ["-P", "My Profile"]


async def test_an_unknown_profile_directory_is_passed_by_path(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv(warmup.PROFILE_DIR_ENV, str(tmp_path))
    monkeypatch.setattr(warmup, "profile_names", dict)
    await warmup.warm_up(URL, wait=0)
    assert launches[0][1:3] == ["--profile", str(tmp_path)]


async def test_a_refreshed_session_returns_before_the_settle_elapses(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(warmup, "COLD_START_GRACE", 0.0)
    monkeypatch.setattr(warmup, "POLL_INTERVAL", 0.01)
    seen = iter([False, False, True])
    result = await warmup.warm_up(URL, ready=lambda: next(seen, True), wait=30)
    assert result.launched
    assert result.ready


async def test_unchanged_cookies_are_not_reported_as_a_failure(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Providers rotate their cookies on their own cadence - Google does not touch
    # `__Secure-1PSIDTS` just because a page loaded - so `ready` is an early exit,
    # never the verdict. `launched` is what tells the caller to re-read.
    monkeypatch.setattr(warmup, "COLD_START_GRACE", 0.0)
    monkeypatch.setattr(warmup, "POLL_INTERVAL", 0.01)
    result = await warmup.warm_up(URL, ready=lambda: False, wait=0.05)
    assert result.launched
    assert not result.ready
    assert "normal" in result.detail


async def test_a_probe_that_raises_does_not_abort_the_warm_up(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # The probe reads the live profile while Firefox may be writing to it.
    monkeypatch.setattr(warmup, "COLD_START_GRACE", 0.0)
    monkeypatch.setattr(warmup, "POLL_INTERVAL", 0.01)

    def flaky() -> bool:
        raise OSError("database is locked")

    result = await warmup.warm_up(URL, ready=flaky, wait=0.05)
    assert result.launched
    assert not result.ready


async def test_the_headless_instance_is_shut_down_again(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Leaving it running would hold the profile lock and stop the user starting
    # their own Firefox.
    process = FakeProcess()
    monkeypatch.setattr(warmup.subprocess, "Popen", lambda command, **_k: process)
    monkeypatch.setattr(warmup, "COLD_START_GRACE", 0.0)
    monkeypatch.setattr(warmup, "POLL_INTERVAL", 0.01)
    await warmup.warm_up(URL, ready=lambda: False, wait=0.05)
    assert process.terminated


async def test_a_visible_browser_is_left_running(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # That one is the user's own browser and must outlive the wrapper.
    process = FakeProcess()
    monkeypatch.setattr(warmup, "_firefox_running", lambda *_a: True)
    monkeypatch.setattr(warmup.subprocess, "Popen", lambda command, **_k: process)
    monkeypatch.setattr(warmup, "COLD_START_GRACE", 0.0)
    monkeypatch.setattr(warmup, "POLL_INTERVAL", 0.01)
    await warmup.warm_up(URL, ready=lambda: False, wait=0.05)
    assert not process.terminated


async def test_a_hung_headless_instance_is_killed(monkeypatch: pytest.MonkeyPatch) -> None:
    process = FakeProcess()

    def refuse(timeout: float | None = None) -> int:
        if not process.killed:
            raise subprocess.TimeoutExpired("firefox", timeout or 0)
        return 0

    monkeypatch.setattr(process, "wait", refuse)
    warmup._shut_down(process)
    assert process.killed


def test_shut_down_signals_the_whole_process_group(
    no_real_process_groups: list[tuple[int, int]],
) -> None:
    # Signalling only the parent orphaned Firefox's content processes, and
    # under a PID 1 that does not reap they piled up as zombies (2026-09-27).
    process = FakeProcess()
    warmup._shut_down(process)
    assert no_real_process_groups == [
        (FakeProcess.pid, signal.SIGTERM),
        (FakeProcess.pid, signal.SIGKILL),
    ]
    assert process.terminated


async def test_concurrent_warm_ups_do_not_race_a_booting_firefox(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Firefox refuses a second launch while a cold instance is still coming up
    # ("already running but is not responding") and silently opens nothing, so
    # four wrappers recovering at once have to queue.
    monkeypatch.setattr(warmup, "COLD_START_SETTLE", 0.2)
    order: list[str] = []

    def record(command: list[str], **_kwargs: object) -> FakeProcess:
        order.append(command[-1])
        return FakeProcess()

    monkeypatch.setattr(warmup.subprocess, "Popen", record)
    urls = [f"{URL}/{index}" for index in range(3)]
    await asyncio.gather(*(warmup.warm_up(url, wait=0) for url in urls))
    assert sorted(order) == sorted(urls)


async def test_the_accounts_own_profile_is_opened_not_the_default(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # A bare `firefox` with several profiles stops at the profile picker and
    # loads nothing - and without the picker it refreshes a different account.
    profile = tmp_path / "abcd1234.Profile 1"
    profile.mkdir()
    monkeypatch.setattr(warmup, "profile_names", dict)
    await warmup.warm_up(URL, profile=profile, wait=0)
    assert launches[0][1:3] == ["--profile", str(profile)]


async def test_two_profiles_on_one_url_have_separate_cooldowns(
    launches: list[list[str]], tmp_path: Path
) -> None:
    first, second = tmp_path / "one", tmp_path / "two"
    assert (await warmup.warm_up(URL, profile=first, wait=0)).launched
    assert (await warmup.warm_up(URL, profile=second, wait=0)).launched
    assert not (await warmup.warm_up(URL, profile=first, wait=0)).launched


def test_a_lock_left_by_a_crashed_firefox_does_not_count(tmp_path: Path) -> None:
    # A stale lock made every refresh fall back to a visible `--new-tab`.
    import os

    (tmp_path / "lock").symlink_to("127.0.0.1:+999999999")
    assert not warmup._lock_is_live(tmp_path)
    (tmp_path / "lock").unlink()
    (tmp_path / "lock").symlink_to(f"127.0.0.1:+{os.getpid()}")
    assert warmup._lock_is_live(tmp_path)


async def test_a_headless_refresh_waits_for_memory_rather_than_launching_into_the_limit(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # A headless warm-up is a whole Firefox (~1.1 GB on nova) launched beside
    # the capped browsers, outside `core.idle.make_room`: two Flow renders plus
    # one refresh took the gateway past 5 GiB and it was restarted three times
    # in a night, losing every render in it (nova, 2026-10-20). A refresh is
    # optional - the session is re-read later anyway - so with no room it is
    # skipped, and its cooldown is not spent.
    monkeypatch.setattr(warmup, "memory_free_bytes", lambda: 200 * 2**20)
    monkeypatch.setattr(warmup, "launch_headroom_bytes", lambda: 1300 * 2**20)
    result = await warmup.warm_up(URL, wait=0)
    assert not result.launched
    assert launches == []
    assert "memory" in result.detail
    monkeypatch.setattr(warmup, "memory_free_bytes", lambda: 2000 * 2**20)
    assert (await warmup.warm_up(URL, wait=0)).launched


async def test_a_refresh_with_no_memory_limit_is_not_held(
    launches: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # A desktop has no cgroup limit: nothing to measure, nothing to hold.
    monkeypatch.setattr(warmup, "memory_free_bytes", lambda: None)
    assert (await warmup.warm_up(URL, wait=0)).launched
