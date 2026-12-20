"""Account discovery, round-robin, cooldown, credits and the profile lease."""

import asyncio
import json
import os
import sqlite3
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from test_flow_wrapper import FakeBrowser

from wrappers.flow.config import Settings
from wrappers.flow.main import create_app
from wrappers.flow.pool import AccountPool, NoAccountAvailableError, looks_rejected

# -- discovery ---------------------------------------------------------------


def write_profile(root: Path, name: str, *, listed: bool) -> Path:
    """A Firefox profile directory with a cookies.sqlite, optionally in the ini."""
    profile = root / name
    profile.mkdir(parents=True, exist_ok=True)
    sqlite3.connect(profile / "cookies.sqlite").close()
    if listed:
        ini = root / "profiles.ini"
        existing = ini.read_text() if ini.is_file() else "[General]\nVersion=2\n"
        index = existing.count("[Profile")
        ini.write_text(
            f"{existing}\n[Profile{index}]\nName={name.split('.')[-1]}\n"
            f"IsRelative=1\nPath={name}\n"
        )
    return profile


def test_an_unlisted_profile_is_found_but_never_ahead_of_a_listed_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Firefox drops a profile from profiles.ini when it is removed through the
    # profile manager but leaves the directory - cookies and all - on disk. That
    # is a live signed-in account, and it was invisible. It must be found, and it
    # must come *after* the listed ones: every other wrapper picks "the first
    # signed-in profile", and reordering would silently switch their account.
    from core.firefox import profiles

    root = tmp_path / "firefox"
    root.mkdir()
    listed = write_profile(root, "aaaaaaaa.listed", listed=True)
    orphan = write_profile(root, "bbbbbbbb.orphan", listed=False)
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", (root,))
    monkeypatch.delenv(profiles.PROFILE_DIR_ENV, raising=False)

    default = profiles.discover_firefox_profiles()
    widened = profiles.discover_firefox_profiles(include_unlisted=True)

    assert default == [listed / "cookies.sqlite"]
    assert widened == [listed / "cookies.sqlite", orphan / "cookies.sqlite"]


def test_an_explicit_profile_override_stays_exclusive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # FIREFOX_PROFILE_DIR names one account on purpose. Widening discovery must
    # not quietly add others to it.
    from core.firefox import profiles

    root = tmp_path / "firefox"
    root.mkdir()
    write_profile(root, "aaaaaaaa.listed", listed=True)
    chosen = write_profile(root, "cccccccc.chosen", listed=False)
    monkeypatch.setattr(profiles, "FIREFOX_ROOTS", (root,))
    monkeypatch.setenv(profiles.PROFILE_DIR_ENV, str(chosen))

    assert profiles.discover_firefox_profiles(include_unlisted=True) == [
        chosen / "cookies.sqlite"
    ]


def test_only_profiles_with_a_google_session_become_accounts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from core import accounts as accounts_module

    root = tmp_path / "firefox"
    root.mkdir()
    signed_in = write_profile(root, "aaaaaaaa.signed-in", listed=True)
    visited = write_profile(root, "bbbbbbbb.visited", listed=True)

    def cookies_for(cookie_file: Path, _domains: Any = None) -> list[dict[str, Any]]:
        if cookie_file.parent == signed_in:
            return [{"name": "__Secure-1PSID", "value": "x"}]
        # A profile that merely visited Flow carries cookies but no session.
        return [{"name": "NID", "value": "x"}]

    monkeypatch.setattr("core.accounts.cookies_for", cookies_for)
    monkeypatch.setattr(
        accounts_module,
        "discover_firefox_profiles",
        lambda **_kwargs: [signed_in / "cookies.sqlite", visited / "cookies.sqlite"],
    )
    monkeypatch.setattr(accounts_module, "profile_names", dict)

    found = accounts_module.discover_accounts(profile_root=tmp_path / "profiles")

    assert [account.id for account in found] == ["signed-in"]
    # Each account gets its own Playwright profile: one directory cannot serve
    # two accounts, and a second process on one dies on a browser lock.
    assert found[0].profile_dir == tmp_path / "profiles" / "signed-in"


def test_two_profiles_with_the_same_firefox_name_get_distinct_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Firefox names are not unique - this machine has two called
    # "default-release". Colliding ids would make two accounts share one profile
    # directory and one lock.
    from core import accounts as accounts_module

    root = tmp_path / "firefox"
    root.mkdir()
    first = write_profile(root, "aaaaaaaa.default-release", listed=True)
    second = write_profile(root, "bbbbbbbb.default-release", listed=False)

    monkeypatch.setattr(
        "core.accounts.cookies_for",
        lambda _cookie_file, _domains=None: [{"name": "SAPISID", "value": "x"}],
    )
    monkeypatch.setattr(
        accounts_module,
        "discover_firefox_profiles",
        lambda **_kwargs: [first / "cookies.sqlite", second / "cookies.sqlite"],
    )
    monkeypatch.setattr(
        accounts_module,
        "profile_names",
        lambda: {first: "default-release", second: "default-release"},
    )

    ids = [account.id for account in accounts_module.discover_accounts(profile_root=tmp_path)]

    assert len(ids) == len(set(ids)) == 2


def test_the_accounts_setting_pins_the_list(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from core import accounts as accounts_module

    root = tmp_path / "firefox"
    root.mkdir()
    pinned = write_profile(root, "aaaaaaaa.pinned", listed=True)
    write_profile(root, "bbbbbbbb.ignored", listed=True)
    monkeypatch.setattr(
        "core.accounts.cookies_for",
        lambda _cookie_file, _domains=None: [{"name": "SAPISID", "value": "x"}],
    )
    monkeypatch.setattr(accounts_module, "profile_names", dict)

    found = accounts_module.discover_accounts(
        profile_root=tmp_path / "profiles",
        accounts_setting=f"work:{pinned}:https://flow.google.com/project/abc",
    )

    assert [(a.id, a.project_url) for a in found] == [
        ("work", "https://flow.google.com/project/abc")
    ]


def test_a_project_url_survives_the_colon_in_its_scheme() -> None:
    # A naive split(":") would take "https" as the profile path.
    from core.accounts import parse_accounts_setting

    parsed = parse_accounts_setting(
        "a:/tmp/one:https://flow.google.com/project/x, b:/tmp/two"
    )

    assert parsed == [
        ("a", Path("/tmp/one"), "https://flow.google.com/project/x"),
        ("b", Path("/tmp/two"), None),
    ]


def test_what_a_live_session_reveals_is_remembered(tmp_path: Path) -> None:
    # The email and the project each cost a page load, so they are cached.
    from core.accounts import Account, read_cache, remember

    account = Account(
        id="a", label="a", cookie_file=tmp_path / "cookies.sqlite",
        profile_dir=tmp_path / "profile",
    )

    updated = remember(account, email="a@b.c", project_url="https://p/1")

    assert (updated.email, updated.project_url) == ("a@b.c", "https://p/1")
    assert read_cache(tmp_path / "profile")["email"] == "a@b.c"


# -- the pool ----------------------------------------------------------------


def pool_of(*ids: str, **kwargs: Any) -> AccountPool:
    return AccountPool.of([FakeBrowser(id=name) for name in ids], pacing=(0, 0), **kwargs)


@pytest.mark.asyncio
async def test_unnamed_requests_rotate_over_the_accounts() -> None:
    pool = pool_of("a", "b", "c")

    served = [(await pool.acquire()).id for _ in range(6)]

    assert served == ["a", "b", "c", "a", "b", "c"]


@pytest.mark.asyncio
async def test_a_named_account_is_used_even_out_of_turn() -> None:
    # Serving a different account than the one asked for would spend the wrong
    # credits.
    pool = pool_of("a", "b")

    assert (await pool.acquire("b")).id == "b"
    assert (await pool.acquire("b")).id == "b"


@pytest.mark.asyncio
async def test_an_unknown_account_is_the_callers_mistake() -> None:
    pool = pool_of("a")

    with pytest.raises(KeyError):
        await pool.acquire("nope")


@pytest.mark.asyncio
async def test_a_rejected_account_is_rested_not_retried() -> None:
    # Every rejected request raises that profile's score, so retrying into a wall
    # is how a short block becomes a long one. Rotation skips it instead.
    pool = pool_of("a", "b")

    pool.note_failure("a", RuntimeError("PUBLIC_ERROR_UNUSUAL_ACTIVITY"))

    assert pool.states["a"].cooling
    assert [(await pool.acquire()).id for _ in range(3)] == ["b", "b", "b"]


@pytest.mark.asyncio
async def test_an_ordinary_failure_does_not_rest_an_account() -> None:
    # A timeout or a selector change is not Flow pushing back; cooling on it
    # would take a working account out of rotation for the better part of an hour.
    pool = pool_of("a", "b")

    pool.note_failure("a", TimeoutError("Flow did not finish in time"))

    assert not pool.states["a"].cooling


def test_what_counts_as_flow_pushing_back() -> None:
    assert looks_rejected(RuntimeError("HTTP 403 from batchGenerateImages"))
    assert looks_rejected(RuntimeError("PUBLIC_ERROR_UNUSUAL_ACTIVITY"))
    assert not looks_rejected(TimeoutError("the composer never appeared"))


@pytest.mark.asyncio
async def test_no_account_available_names_every_account_and_its_reason() -> None:
    pool = pool_of("a", "b")
    pool.note_failure("a", RuntimeError("403 unusual activity"))
    pool.note_failure("b", RuntimeError("403 unusual activity"))

    with pytest.raises(NoAccountAvailableError) as raised:
        await pool.acquire()

    # "unusual activity" is a flag now (a day's bench), and the message says so per account.
    assert "a: flagged" in str(raised.value) and "b: flagged" in str(raised.value)


@pytest.mark.asyncio
async def test_an_empty_pool_says_what_to_do() -> None:
    with pytest.raises(NoAccountAvailableError) as raised:
        await AccountPool([]).acquire()

    # The message has to say what to do about it, not merely that it happened.
    assert "Sign in" in str(raised.value)


# -- credits -----------------------------------------------------------------


@pytest.mark.asyncio
async def test_credits_are_summed_across_accounts() -> None:
    pool = AccountPool.of(
        [FakeBrowser(id="a", credits=1026), FakeBrowser(id="b", credits=748)],
        pacing=(0, 0),
    )

    report = await pool.report()

    assert report["total_credits"] == 1774
    assert report["credits_complete"] is True


@pytest.mark.asyncio
async def test_an_unreadable_balance_makes_the_total_incomplete() -> None:
    # A partial sum presented as the real total is worse than no total: the
    # caller would plan against a number that is quietly missing an account.
    pool = AccountPool.of(
        [FakeBrowser(id="a", credits=100), FakeBrowser(id="b", credits=None)],
        pacing=(0, 0),
    )

    report = await pool.report()

    assert report["total_credits"] == 100
    assert report["credits_complete"] is False
    assert [a["credits"] for a in report["accounts"]] == [100, None]


@pytest.mark.asyncio
async def test_a_balance_is_not_re_read_on_every_call() -> None:
    # Reading a balance costs a page load; it must never be on the request path.
    reads: list[int] = []

    class Counting(FakeBrowser):
        async def credits(self) -> int | None:
            reads.append(1)
            return 5

    pool = AccountPool.of([Counting(id="a")], pacing=(0, 0))

    await pool.credits()
    await pool.credits()

    assert len(reads) == 1


# -- routes ------------------------------------------------------------------


def build(tmp_path: Path, *browsers: FakeBrowser, **overrides: Any) -> TestClient:
    settings = Settings(_env_file=None, OUTPUT_DIR=tmp_path, **overrides)
    return TestClient(create_app(settings, pool=AccountPool.of(list(browsers), pacing=(0, 0))))


def test_the_accounts_route_reports_each_account_and_the_total(tmp_path: Path) -> None:
    with build(
        tmp_path,
        FakeBrowser(id="one", credits=1026),
        FakeBrowser(id="two", credits=748),
    ) as client:
        body = client.get("/v1/accounts").json()

    assert [a["id"] for a in body["accounts"]] == ["one", "two"]
    assert body["total_credits"] == 1774
    assert body["credits_complete"] is True


def test_a_video_request_reports_which_account_served_it(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(id="one"), FakeBrowser(id="two")) as client:
        first = client.post("/v1/video", json={"prompt": "a"}).json()
        second = client.post("/v1/video", json={"prompt": "b"}).json()

    # Visible, because with a pool the caller cannot otherwise know whose
    # credits were spent - and one account is drained before the next, with
    # no pacing to push the second video elsewhere (operator, 2026-10-31).
    assert (first["account"], second["account"]) == ("one", "one")


def test_a_named_account_serves_the_request(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(id="one"), FakeBrowser(id="two")) as client:
        body = client.post("/v1/video", json={"prompt": "a", "account": "two"}).json()

    assert body["account"] == "two"


def test_an_unknown_account_is_404_listing_the_real_ones(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(id="one")) as client:
        response = client.post("/v1/video", json={"prompt": "a", "account": "ghost"})

    assert response.status_code == 404
    assert "one" in response.json()["detail"]


def test_health_is_ok_while_any_account_can_work(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(id="down", ready=False), FakeBrowser(id="up")) as client:
        response = client.get("/health")

    assert response.status_code == 200
    assert [a["account"] for a in response.json()["accounts"]] == ["down", "up"]


def test_health_is_503_only_when_no_account_can_work(tmp_path: Path) -> None:
    with build(tmp_path, FakeBrowser(id="down", ready=False)) as client:
        response = client.get("/health")

    assert response.status_code == 503
    # The account's own reason, not a bare "unavailable".
    assert "no signed-in Flow session" in response.json()["detail"]


# -- the profile lease -------------------------------------------------------


def test_a_live_holder_blocks_the_profile_and_names_it(tmp_path: Path) -> None:
    from core.lease import ProfileBusyError, acquire

    profile = tmp_path / "profile"
    profile.mkdir()
    # A pid that is certainly alive and is not us.
    (profile / "profile.lock").write_text(json.dumps({"pid": 1, "account": "other"}))

    with pytest.raises(ProfileBusyError) as raised:
        acquire(profile, account_id="mine")

    assert "mine" in str(raised.value) and "1" in str(raised.value)


def test_a_dead_holders_lease_is_reclaimed(tmp_path: Path) -> None:
    # Otherwise a crashed run would lock an account out permanently.
    from core.lease import acquire

    profile = tmp_path / "profile"
    profile.mkdir()
    dead = 999_999
    assert not Path(f"/proc/{dead}").exists()
    (profile / "profile.lock").write_text(json.dumps({"pid": dead, "account": "old"}))

    lease = acquire(profile, account_id="mine")

    assert lease.pid == os.getpid()
    assert json.loads((profile / "profile.lock").read_text())["account"] == "mine"


def test_a_recycled_pid_does_not_keep_an_old_lease(tmp_path: Path) -> None:
    # After a reboot the old pid belonged to an unrelated root thread, and the
    # lease stayed "held" forever. Pid 1 is alive but started long after 2000.
    from core.lease import acquire

    profile = tmp_path / "profile"
    profile.mkdir()
    (profile / "profile.lock").write_text(
        json.dumps({"pid": 1, "account": "old", "taken_at": "2000-01-01T00:00:00+00:00"})
    )

    assert acquire(profile, account_id="mine").pid == os.getpid()


def test_a_holder_that_started_at_another_time_is_not_the_holder(tmp_path: Path) -> None:
    from core.lease import acquire

    profile = tmp_path / "profile"
    profile.mkdir()
    (profile / "profile.lock").write_text(
        json.dumps({"pid": 1, "started": 0.0, "account": "old"})
    )

    assert acquire(profile, account_id="mine").pid == os.getpid()


def test_the_same_process_still_holds_its_lease(tmp_path: Path) -> None:
    from core.lease import ProfileBusyError, _process_started, acquire

    profile = tmp_path / "profile"
    profile.mkdir()
    (profile / "profile.lock").write_text(
        json.dumps({"pid": 1, "started": _process_started(1), "account": "other"})
    )

    with pytest.raises(ProfileBusyError):
        acquire(profile, account_id="mine")


def test_releasing_leaves_someone_elses_lease_alone(tmp_path: Path) -> None:
    from core.lease import ProfileLease, acquire

    profile = tmp_path / "profile"
    profile.mkdir()
    acquire(profile, account_id="mine")
    # A stale object from a previous run, whose claim has since been taken over.
    stale = ProfileLease(path=profile / "profile.lock", pid=424_242)

    stale.release()

    assert (profile / "profile.lock").is_file()


def test_a_lease_is_released_when_the_profile_is_given_up(tmp_path: Path) -> None:
    from core.lease import acquire

    profile = tmp_path / "profile"
    profile.mkdir()

    acquire(profile, account_id="mine").release()

    assert not (profile / "profile.lock").exists()


# -- the DOM layer -----------------------------------------------------------


def test_a_tile_is_keyed_on_its_media_id_or_its_thumbnail() -> None:
    # Image tiles carry data-media-id; video tiles do not, so the thumbnail URL
    # stands in. Keying on the prompt would be wrong - the same prompt can be run
    # twice, which is exactly what happened on the live account.
    from wrappers.flow.grid import _key

    assert _key({"mediaId": "abc", "thumbnail": "https://x/y=s512-rw"}) == "abc"
    assert _key({"mediaId": None, "thumbnail": "https://x/y=s512-rw"}) == "https://x/y"
    # A tile still rendering its placeholder has nothing to key on and is not a
    # result; treating it as one would make every poll see something new.
    assert _key({"mediaId": None, "thumbnail": None}) is None


def test_two_runs_of_one_prompt_are_different_tiles() -> None:
    from wrappers.flow.grid import _key

    first = _key({"mediaId": None, "thumbnail": "https://flow.google.com/asb/AAA=s512-rw"})
    second = _key({"mediaId": None, "thumbnail": "https://flow.google.com/asb/BBB=s512-rw"})

    assert first != second


def test_an_images_original_is_asked_for_rather_than_its_thumbnail() -> None:
    from wrappers.flow.grid import SIZE_SUFFIX

    assert SIZE_SUFFIX.sub("=s0", "https://x/y=s512-rw") == "https://x/y=s0"


@pytest.mark.asyncio
async def test_a_new_tile_is_only_the_one_that_was_not_there_before() -> None:
    from wrappers.flow import grid

    class Page:
        def __init__(self, entries: list[dict[str, Any]]) -> None:
            self.entries = entries

        async def evaluate(self, _script: str) -> list[dict[str, Any]]:
            return self.entries

    before = {"old"}
    page = Page(
        [
            {"mediaId": "new", "kind": "video", "label": "a", "thumbnail": None},
            {"mediaId": "old", "kind": "video", "label": "b", "thumbnail": None},
        ]
    )

    found = await grid.newest_new_tile(page, before)

    assert found is not None and found.key == "new"
    assert await grid.newest_new_tile(page, {"new", "old"}) is None


@pytest.mark.asyncio
async def test_an_older_tile_scrolled_into_view_is_not_the_new_one() -> None:
    # The grid only renders what is near the viewport. A new generation at the
    # top pushes everything down, and an old video that was not rendered when
    # the baseline was read comes into view below the known tiles - which was
    # taken for the result, and an image request failed as "produced video".
    from wrappers.flow import grid

    class Page:
        def __init__(self, entries: list[dict[str, Any]]) -> None:
            self.entries = entries

        async def evaluate(self, _script: str) -> list[dict[str, Any]]:
            return self.entries

    rendering = {"mediaId": None, "kind": "image", "label": "boat", "thumbnail": None}
    known = {"mediaId": "known", "kind": "video", "label": "a", "thumbnail": None}
    scrolled_in = {"mediaId": "older", "kind": "video", "label": "b", "thumbnail": None}

    page = Page([rendering, known, scrolled_in])
    assert await grid.newest_new_tile(page, {"known"}) is None

    page.entries[0] = {**rendering, "mediaId": "boat-image"}
    found = await grid.newest_new_tile(page, {"known"})
    assert found is not None and found.key == "boat-image" and found.kind == "image"


def test_the_credit_balance_is_read_from_flows_own_wording() -> None:
    from wrappers.flow.grid import CREDITS_TEXT

    panel = "close\nPranav\na@b.c\nSwitch account\n748 Google Flow credits\nUpgrade"

    assert CREDITS_TEXT.search(panel).group(1) == "748"
    assert CREDITS_TEXT.search("1,026 Google Flow credits").group(1) == "1,026"




# -- the composer settings panel ---------------------------------------------


@pytest.mark.asyncio
async def test_an_unreachable_settings_panel_does_not_fail_an_ordinary_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Seen live: a project left in agent mode renders its chat panel over the
    # composer, so the settings trigger exists but is never visible. The wrapper
    # asks for `kind` on every generation as its own hint, and failing the whole
    # request over a hint the caller never made would take a working account out
    # of service. The kind check still verifies what actually came back.
    from core.nova_browser import TimeoutError as PWTimeout
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)

    class Trigger:
        async def wait_for(self, **_kwargs: Any) -> None:
            raise PWTimeout("not visible")

    class Page:
        def locator(self, _selector: str) -> Any:
            return SimpleNamespace(first=Trigger())

    assert await client._apply_settings(Page(), kind="Image") == ({}, [])


@pytest.mark.asyncio
async def test_an_unreachable_settings_panel_refuses_a_length_it_cannot_set(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Every video is Omni 1.2 at 15 s (operator, 2026-11-07): a caller who
    # asked for a length must never get the project's own instead.
    from core.nova_browser import TimeoutError as PWTimeout
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import BrowserUnavailableError, FlowClient

    client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)

    class Trigger:
        async def wait_for(self, **_kwargs: Any) -> None:
            raise PWTimeout("not visible")

    class Page:
        def locator(self, _selector: str) -> Any:
            return SimpleNamespace(first=Trigger())

        @property
        def keyboard(self) -> Any:
            return SimpleNamespace(press=lambda _key: asyncio.sleep(0))

    with pytest.raises(BrowserUnavailableError, match="duration=15s"):
        await client._apply_settings(Page(), kind="Video", duration=15)
    # Nothing asked for, nothing refused: an image request still goes ahead.
    assert await client._apply_settings(Page(), kind="Image") == ({}, ["kind=Image"][:0])


def _panel_client(tmp_path: Path, offered: set[str]) -> tuple[Any, Any]:
    """A client, and a page whose settings panel offers only `offered`."""
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)

    async def select(_page: Any, label: str) -> bool:
        return label in offered

    client._select_toggle = select  # type: ignore[method-assign]

    class Trigger:
        async def wait_for(self, **_kwargs: Any) -> None:
            return None

        async def click(self, **_kwargs: Any) -> None:
            return None

    class Backdrop:
        async def count(self) -> int:
            return 0

    class Toggles:
        # The panel is open: its radios are on the page.
        async def count(self) -> int:
            return 3

    class Page:
        def locator(self, selector: str) -> Any:
            if "backdrop" in selector:
                return Backdrop()
            if "mat-button-toggle" in selector:
                return Toggles()
            if "duration-slider" in selector:
                # Omni 1.1's panel: a toggle row for the length, no slider.
                return SimpleNamespace(first=Backdrop())
            return SimpleNamespace(first=Trigger())

        @property
        def keyboard(self) -> Any:
            return SimpleNamespace(press=lambda _key: asyncio.sleep(0))

    return client, Page()


@pytest.mark.asyncio
async def test_a_panel_that_did_not_open_is_clicked_once_more(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Captured live (2026-10-02): the panel's second opening in one page does
    # nothing — the trigger still thinks it is open — so switching Ingredients
    # to Frames failed with "does not offer kind=Video, source=Frames".
    monkeypatch.setattr(asyncio, "sleep", lambda *_a, **_k: _noop())
    client, page = _panel_client(tmp_path, {"Video", "Frames"})
    clicks: list[int] = []

    class Trigger:
        async def wait_for(self, **_kwargs: Any) -> None:
            return None

        async def click(self, **_kwargs: Any) -> None:
            clicks.append(1)

    class Toggles:
        async def count(self) -> int:
            return 3 if len(clicks) >= 2 else 0

    original = page.locator

    def locator(selector: str) -> Any:
        if "mat-button-toggle" in selector:
            return Toggles()
        if "Settings trigger" in selector:
            return SimpleNamespace(first=Trigger())
        return original(selector)

    page.locator = locator  # type: ignore[method-assign]
    applied, _ = await client._apply_settings(page, kind="Video", source="Frames")
    assert len(clicks) == 2
    assert applied == {"kind": "Video", "source": "Frames"}


@pytest.mark.asyncio
async def test_a_length_the_account_does_not_offer_fails_but_resolution_is_skipped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Resolution is still a preference; the length is not (operator, 2026-11-07).
    from wrappers.flow.client import BrowserUnavailableError

    monkeypatch.setattr(asyncio, "sleep", lambda *_a, **_k: _noop())
    client, page = _panel_client(tmp_path, {"Video", "Frames", "16:9"})

    with pytest.raises(BrowserUnavailableError, match="duration=15s"):
        await client._apply_settings(
            page, kind="Video", source="Frames", duration=15, resolution="720p", aspect_ratio="16:9"
        )
    applied, skipped = await client._apply_settings(
        page, kind="Video", source="Frames", resolution="720p", aspect_ratio="16:9"
    )
    assert applied == {"kind": "Video", "source": "Frames", "aspect_ratio": "16:9"}
    assert skipped == ["resolution=720p"]


@pytest.mark.asyncio
async def test_the_output_kind_and_frame_source_stay_required(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # These decide *what* comes back: without them an image-to-video request
    # would quietly produce something else.
    from wrappers.flow.client import BrowserUnavailableError

    monkeypatch.setattr(asyncio, "sleep", lambda *_a, **_k: _noop())
    client, page = _panel_client(tmp_path, {"Video"})

    with pytest.raises(BrowserUnavailableError, match="source=Frames"):
        await client._apply_settings(page, kind="Video", source="Frames")


async def _noop() -> None:
    return None


def test_the_route_asks_the_panel_for_the_kind_it_wants() -> None:
    # The panel decides the output kind, not the prompt (lesson 24): account 2's
    # composer was pinned to Video and returned a clip for an image request.
    from wrappers.flow.client import KIND_TOGGLES

    assert KIND_TOGGLES["image"] == "Image"
    assert KIND_TOGGLES["video"] == "Video"


@pytest.mark.asyncio
async def test_a_panel_that_will_not_open_is_survivable_too(tmp_path: Path) -> None:
    # The probe can pass and the click still fail: with a reference image
    # attached Flow rearranges the composer and the trigger stops being
    # clickable, which failed image-to-video on an account that works fine.
    from core.nova_browser import Error as PWError
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)

    class Trigger:
        async def wait_for(self, **_kwargs: Any) -> None:
            return None

        async def click(self, **_kwargs: Any) -> None:
            raise PWError("element is not clickable")

    class Backdrop:
        async def count(self) -> int:
            return 0

        @property
        def first(self) -> Any:
            return self

    class Page:
        def locator(self, selector: str) -> Any:
            if "backdrop" in selector:
                return Backdrop()
            return SimpleNamespace(first=Trigger())

        @property
        def keyboard(self) -> Any:
            return SimpleNamespace(press=lambda _key: asyncio.sleep(0))

    assert await client._apply_settings(Page(), kind="Video") == ({}, [])


# -- image to video ----------------------------------------------------------


def test_the_frame_and_ingredient_sources_are_different_features() -> None:
    # Flow offers two ways to attach an image under Video mode, and they do
    # different things: `Frames` animates a first/last frame - the actual
    # image-to-video - while `Ingredients` supplies reference images for style
    # and subject. Attaching to Ingredients and calling it image-to-video
    # animates nothing, which is what the wrapper used to do.
    from wrappers.flow.client import FRAME_SOURCE, INGREDIENT_SOURCE

    assert FRAME_SOURCE == "Frames"
    assert INGREDIENT_SOURCE == "Ingredients"


def test_uploading_goes_through_the_header_menu_not_the_composer() -> None:
    # The composer's own "Add ingredients" button disappears once Frames mode is
    # on, so the header's Add media menu is the only upload path that always
    # exists.
    from wrappers.flow.client import ADD_MEDIA_MENU

    assert ADD_MEDIA_MENU == 'button[aria-label="Add media menu"]'


@pytest.mark.asyncio
async def test_an_image_that_cannot_be_set_as_a_frame_is_said_out_loud(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A silently dropped first frame looks exactly like the model ignoring the
    # picture, which sends the reader hunting in entirely the wrong place.
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)
    notes: list[str] = []
    monkeypatch.setattr(
        "wrappers.flow.client.logger",
        SimpleNamespace(
            info=lambda m: None,
            warning=notes.append,
            debug=lambda m: None,
        ),
    )

    class Chip:
        async def count(self) -> int:
            return 0

        @property
        def first(self) -> Any:
            return self

    class Page:
        def locator(self, _selector: str) -> Any:
            return Chip()

    assert await client._set_first_frame(Page(), "source_x.jpeg") is False
    assert any("first frame" in note for note in notes)


# -- agent mode --------------------------------------------------------------


def test_agent_mode_is_off_by_default() -> None:
    # Flow's creation agent decides for itself what to build, demands an approval
    # click before spending credits, and its chat panel covers the composer's
    # settings panel - which took a whole account's settings out of service.
    from wrappers.flow.main import VideoRequest

    assert VideoRequest(prompt="x").mode == "direct"


@pytest.mark.asyncio
async def test_leaving_agent_mode_does_not_switch_it_back_on(tmp_path: Path) -> None:
    # This used to click whenever the chip existed, which *enabled* agent mode on
    # every project that already had it off. aria-pressed is what says which way
    # the chip is set.
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)
    clicks: list[int] = []

    class Chip:
        def __init__(self, pressed: str) -> None:
            self.pressed = pressed

        async def count(self) -> int:
            return 1

        async def get_attribute(self, _name: str) -> str:
            return self.pressed

        async def click(self) -> None:
            clicks.append(1)
            self.pressed = "false"

        @property
        def first(self) -> Any:
            return self

    class Absent:
        async def count(self) -> int:
            return 0

        @property
        def first(self) -> Any:
            return self

    class Page:
        def __init__(self, chip: Chip) -> None:
            self.chip = chip

        def locator(self, selector: str) -> Any:
            # The agent chat panel's close button; absent on these projects.
            return Absent() if "agent-panel" in selector else self.chip

    already_off = Chip("false")
    assert await client._leave_agent_mode(Page(already_off)) is True
    assert clicks == []

    switched_on = Chip("true")
    assert await client._leave_agent_mode(Page(switched_on)) is True
    assert clicks == [1]


# -- the composer's own options ----------------------------------------------


def test_setting_groups_are_classified_by_what_they_contain() -> None:
    # Not by position: Flow shows a different set of groups for Image than for
    # Video, and a service tier may offer fewer than another, so counting groups
    # would be a guess that breaks the first time a tier differs.
    from wrappers.flow.grid import GROUP_KINDS

    named = dict(GROUP_KINDS)
    assert "4s" in named["duration"] and "10s" in named["duration"]
    assert "720p" in named["resolution"]
    assert {"16:9", "9:16", "4:3", "3:4", "1:1"} <= named["aspect_ratio"]
    assert {"x1", "x4"} <= named["output_count"]
    assert {"Frames", "Ingredients"} <= named["source"]


@pytest.mark.asyncio
async def test_the_panel_is_read_as_options_and_current_value() -> None:
    from wrappers.flow import grid

    class Page:
        async def evaluate(self, _script: str) -> Any:
            return [
                [{"label": "Image", "checked": False, "enabled": True},
                 {"label": "Video", "checked": True, "enabled": True}],
                [{"label": "4s", "checked": False, "enabled": True},
                 {"label": "6s", "checked": False, "enabled": True},
                 {"label": "8s", "checked": True, "enabled": True}],
                [{"label": "x1", "checked": False, "enabled": True},
                 {"label": "x2", "checked": True, "enabled": True}],
            ]

    found = await grid.read_settings(Page())

    assert found["duration"] == {"options": ["4s", "6s", "8s"], "selected": "8s"}
    assert found["output_count"]["selected"] == "x2"
    assert found["kind"]["selected"] == "Video"


@pytest.mark.asyncio
async def test_an_unreadable_panel_is_empty_not_an_error() -> None:
    from core.nova_browser import Error as PWError

    from wrappers.flow import grid

    class Page:
        async def evaluate(self, _script: str) -> Any:
            raise PWError("no panel")

    assert await grid.read_settings(Page()) == {}


def test_images_accept_the_ratios_only_images_have() -> None:
    # Flow's Image mode offers 4:3, 1:1 and 3:4 as well; the wrapper used to
    # reject them because the field was written from the Video list.
    from wrappers.flow.main import ImageRequest, VideoRequest

    for ratio in ("16:9", "9:16", "4:3", "3:4", "1:1"):
        assert ImageRequest(prompt="x", aspect_ratio=ratio).aspect_ratio == ratio
        assert VideoRequest(prompt="x", aspect_ratio=ratio).aspect_ratio == ratio


def test_the_output_count_is_bounded_to_what_flow_offers() -> None:
    import pydantic

    from wrappers.flow.main import VideoRequest

    assert VideoRequest(prompt="x", output_count=4).output_count == 4
    with pytest.raises(pydantic.ValidationError):
        VideoRequest(prompt="x", output_count=5)


def test_the_options_route_reports_both_modes(tmp_path: Path) -> None:
    class WithOptions(FakeBrowser):
        async def list_options(self) -> dict[str, Any]:
            return {
                "video": {"duration": {"options": ["4s", "8s"], "selected": "8s"}},
                "image": {"aspect_ratio": {"options": ["1:1"], "selected": "1:1"}},
            }

    with build(tmp_path, WithOptions(id="one")) as client:
        body = client.get("/v1/options").json()

    assert body["account"] == "one"
    assert body["video"]["duration"]["options"] == ["4s", "8s"]
    assert body["image"]["aspect_ratio"]["selected"] == "1:1"


# -- the documented request payloads -----------------------------------------


def test_every_documented_example_is_a_request_the_api_accepts() -> None:
    # An example that does not validate is a lie in the docs, and it is the first
    # thing a caller copies.
    import pydantic

    from wrappers.flow.main import (
        IMAGE_EXAMPLES,
        VIDEO_EXAMPLES,
        ImageRequest,
        VideoRequest,
    )

    for model, examples in ((VideoRequest, VIDEO_EXAMPLES), (ImageRequest, IMAGE_EXAMPLES)):
        for name, example in examples.items():
            try:
                model(**example["value"])
            except pydantic.ValidationError as exc:
                pytest.fail(f"{model.__name__} example {name!r} is not valid: {exc}")


def test_every_example_explains_itself() -> None:
    # The description is the comment a caller reads next to the payload; a
    # variant without one is just another anonymous blob of JSON.
    from wrappers.flow.main import IMAGE_EXAMPLES, VIDEO_EXAMPLES

    for examples in (VIDEO_EXAMPLES, IMAGE_EXAMPLES):
        for name, example in examples.items():
            assert example.get("summary"), f"{name} has no summary"
            assert len(example.get("description", "")) > 40, f"{name} has no real description"


def test_the_settings_are_shown_in_the_examples_not_only_the_schema() -> None:
    # The whole point of this pass: the knobs exist, so the payloads have to show
    # them being used rather than leaving a caller to find them in the schema.
    from wrappers.flow.main import VIDEO_EXAMPLES

    shown = {key for example in VIDEO_EXAMPLES.values() for key in example["value"]}

    assert {"duration", "resolution", "aspect_ratio", "output_count"} <= shown


# -- returning somebody else's generation ------------------------------------


@pytest.mark.asyncio
async def test_the_baseline_waits_for_the_grid_to_finish_loading() -> None:
    # The bug this exists for: `_open_project` waits for the composer, not the
    # grid, and the grid loads lazily. A single instantaneous read came back
    # empty on a project that already held media, so every existing tile counted
    # as "new" and the first poll after submitting returned an *earlier*
    # generation as this request's result - a stale JPEG reported as completed.
    from wrappers.flow import grid

    readings = [
        [],  # the grid has not rendered yet
        [{"mediaId": "old-1", "kind": "image", "label": "a", "thumbnail": None}],
        [
            {"mediaId": "old-1", "kind": "image", "label": "a", "thumbnail": None},
            {"mediaId": "old-2", "kind": "video", "label": "b", "thumbnail": None},
        ],
        [
            {"mediaId": "old-1", "kind": "image", "label": "a", "thumbnail": None},
            {"mediaId": "old-2", "kind": "video", "label": "b", "thumbnail": None},
        ],
        [
            {"mediaId": "old-1", "kind": "image", "label": "a", "thumbnail": None},
            {"mediaId": "old-2", "kind": "video", "label": "b", "thumbnail": None},
        ],
    ]

    class Page:
        def __init__(self) -> None:
            self.reads = 0

        async def evaluate(self, _script: str) -> Any:
            entry = readings[min(self.reads, len(readings) - 1)]
            self.reads += 1
            return entry

    settled = await grid.settled_keys(Page(), timeout_ms=30_000, gap_seconds=0)

    # Both pre-existing tiles are in the baseline, so neither can be mistaken
    # for the result of the generation that is about to be submitted.
    assert settled == {"old-1", "old-2"}


@pytest.mark.asyncio
async def test_a_tile_is_only_a_result_once_flow_knows_what_it_is(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Flow shows a tile before it knows what it is. Accepting one of those
    # skipped the kind check entirely - `unknown != want` was excused - and then
    # downloaded the placeholder thumbnail as the finished result.
    from test_flow_wrapper import fake_account

    from wrappers.flow import client as client_module
    from wrappers.flow.client import FlowClient
    from wrappers.flow.grid import Tile

    client = FlowClient(account=fake_account(tmp_path / "p"), output_dir=tmp_path)
    # `client_module.asyncio` is the stdlib module, so patching its `sleep` is
    # process-wide - the replacement has to close over the real one or it calls
    # itself (AGENTS.md lesson 81, in miniature).
    real_sleep = asyncio.sleep
    monkeypatch.setattr(client, "_approve_if_asked", lambda _page: real_sleep(0))
    monkeypatch.setattr(client, "_agent_reply", lambda _page: real_sleep(0))
    monkeypatch.setattr(client_module.asyncio, "sleep", lambda _s: real_sleep(0))

    served = [
        Tile(key="k", kind="unknown", label=None, thumbnail=None),
        Tile(key="k", kind="unknown", label=None, thumbnail=None),
        Tile(key="k", kind="video", label="a clip", thumbnail=None),
        Tile(key="k", kind="video", label="a clip", thumbnail=None),
    ]

    async def newest_new_tile(_page: Any, _before: set[str]) -> Tile | None:
        return served.pop(0) if served else None

    monkeypatch.setattr(client_module.grid, "newest_new_tile", newest_new_tile)

    async def no_failures(_page: Any) -> list[str]:
        return []

    monkeypatch.setattr(client_module.grid, "failed_tiles", no_failures)

    found = await client._wait_for_new_tile(object(), set(), 60_000, want="video")

    # The placeholder was skipped; what came back is the settled video tile.
    assert found.kind == "video"
    assert found.label == "a clip"


def test_a_video_request_can_never_return_image_bytes() -> None:
    # The last line of defence, and the one that would have caught the live bug
    # whatever else went wrong: the saved bytes decide what was produced, not the
    # tile and not the prompt.
    from wrappers.flow.client import VIDEO_EXTENSIONS, _media_extension

    jpeg = b"\xff\xd8\xff" + b"\x00" * 32
    assert _media_extension(jpeg) == ".jpeg"
    assert _media_extension(jpeg) not in VIDEO_EXTENSIONS

    mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 32
    assert _media_extension(mp4) in VIDEO_EXTENSIONS


@pytest.mark.asyncio
async def test_the_wrong_tile_is_never_opened_instead_of_the_right_one() -> None:
    # This used to fall back to "the first tile in the grid", which would fetch
    # somebody else's clip and return it under this job's id.
    from wrappers.flow import grid

    class Locator:
        async def count(self) -> int:
            return 0

        @property
        def first(self) -> Any:
            return self

    class Page:
        def locator(self, _selector: str) -> Any:
            return Locator()

    tile = grid.Tile(key="https://x/asb/ABC", kind="video", label=None, thumbnail=None)

    with pytest.raises(LookupError):
        await grid.open_tile(Page(), tile)


@pytest.mark.asyncio
async def test_flows_rights_prompt_is_answered_so_the_page_is_usable_again(
    tmp_path: Path,
) -> None:
    # Flow shows a modal "Rights to use this image" dialog on every upload. It is
    # modal, so until it is answered its backdrop intercepts every click on the
    # page - which surfaced, confusingly, as "the settings trigger has moved" and
    # failed image-to-video outright.
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    client = FlowClient(account=fake_account(tmp_path / "p"), output_dir=tmp_path)
    clicked: list[str] = []

    class Agree:
        async def count(self) -> int:
            return 1

        async def is_visible(self) -> bool:
            return True

        async def click(self) -> None:
            clicked.append("I agree")

        @property
        def first(self) -> Any:
            return self

    class Page:
        def locator(self, _selector: str) -> Any:
            return Agree()

    assert await client._accept_upload_terms(Page()) is True
    assert clicked == ["I agree"]


@pytest.mark.asyncio
async def test_no_rights_prompt_is_not_a_failure(tmp_path: Path) -> None:
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    client = FlowClient(account=fake_account(tmp_path / "p"), output_dir=tmp_path)

    class Absent:
        async def count(self) -> int:
            return 0

        @property
        def first(self) -> Any:
            return self

    class Page:
        def locator(self, _selector: str) -> Any:
            return Absent()

    assert await client._accept_upload_terms(Page()) is False


def test_note_source_changed_clears_the_failure_and_the_cached_identity(tmp_path: Any) -> None:
    """The bug the operator hit: *Sign in* never went away after signing in.

    `AccountPool.note_source_changed` forwards to the client through
    `getattr(client, "note_source_changed", None)`. `FlowClient` is not a
    `ManagedBrowser` and had no such method, so nothing ever cleared
    `start_error` — and `state()` reports it as both `ready: false` and
    `detail`, which is what the dashboard's row reads. Permanently.

    The cached identity goes with it: `_identify` returns early when it already
    has an email and a project, and the profile may now hold a *different*
    Google account. One profile really did report two addresses, one per
    provider.
    """
    from dataclasses import replace as _replace

    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    account = _replace(
        fake_account(tmp_path / "profile"),
        email="old@example.com",
        extra={"project_url": "https://labs.google/fx/tools/flow/project/old"},
    )
    client = FlowClient(account=account, output_dir=tmp_path)
    client.start_error = "Account has no Flow project and one could not be created."

    assert client.state()["ready"] is False
    assert client.state()["detail"]

    client.note_source_changed()

    assert client.start_error is None
    assert client.account.email is None
    assert client.project_url is None
    assert client.account.project_url is None
    # `ready` now answers on the cookie jar alone, which is what a fresh
    # sign-in just wrote — no stale failure standing in front of it.
    assert client.state()["detail"] is None


def test_the_pool_reaches_flows_hook(tmp_path: Any) -> None:
    """And the pool actually finds it. The `getattr` lookup is the whole bug:
    a hook that exists but is not reached is the same as no hook."""
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)
    assert callable(getattr(client, "note_source_changed", None))


async def test_probe_classifies_what_it_finds_and_never_renews(tmp_path: Any) -> None:
    """The read Refresh should have been doing all along.

    `state()` says of itself "without starting anything", so it called fourteen
    accounts ready that could not open a project and called expired cookies
    ready too. This one actually tries.

    The renewal assertion is the important half: `renew()` rotates the Google
    session, and a slow page load becoming a renewal signed real accounts out
    in September. A status read must never be able to do that.
    """
    from test_flow_wrapper import fake_account

    from core.lease import ProfileBusyError
    from wrappers.flow.client import (
        BrowserUnavailableError,
        FlowClient,
        SessionExpiredError,
    )

    renewed: list[bool] = []

    def client_raising(exc: BaseException | None) -> Any:
        client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)

        async def start(*, wait: float | None = None, force: bool = False, renew: bool = True) -> None:
            # The probe must ask start() not to renew — the path that rotated
            # sessions went through start(), which this stub used to hide.
            assert renew is False
            if exc is not None:
                raise exc

        async def renew() -> bool:
            renewed.append(True)
            return True

        client.start = start  # type: ignore[method-assign]
        client.renew = renew  # type: ignore[method-assign]
        return client

    expired = SessionExpiredError("Flow served its marketing page instead of the project")
    assert (await client_raising(expired).probe())["verdict"] == "signed_out"

    no_project = BrowserUnavailableError(
        "Account 'x' has no Flow project and one could not be created. Open https://flow.google.com"
    )
    assert (await client_raising(no_project).probe())["verdict"] == "no_project"

    never_appeared = BrowserUnavailableError('The Flow prompt box ([contenteditable="true"]) never appeared.')
    assert (await client_raising(never_appeared).probe())["verdict"] == "page"

    # A held profile is a running render, not a fault: reported, never waited for.
    assert (await client_raising(ProfileBusyError("profile is in use")).probe())["verdict"] == "busy"

    # Anything else still answers rather than raising — a probe reports.
    assert (await client_raising(OSError("no display"))\
        .probe())["verdict"] == "error"

    ok = await client_raising(None).probe()
    assert ok["verdict"] == "ok"
    assert ok["detail"] is None

    # The whole point: not one of those paths rotated a Google session.
    assert renewed == []


async def test_a_start_for_a_status_read_reports_a_signed_out_session_instead_of_renewing(tmp_path: Any) -> None:
    """`_probe(renew=False)` — what `probe()` reaches through `start()` — opens
    the project once and lets the expiry stand; the renewal loop (which rotates
    the Google session and signs the user's own copy out) never runs."""
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient, SessionExpiredError

    client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)
    opened: list[bool] = []
    renewed: list[bool] = []

    class Page:
        async def close(self) -> None:
            return None

    async def new_page() -> Any:
        return Page()

    async def open_project(page: Any) -> None:
        opened.append(True)
        raise SessionExpiredError("Flow served its marketing page instead of the project")

    async def renew() -> bool:
        renewed.append(True)
        return True

    client._new_page = new_page  # type: ignore[method-assign]
    client._open_project = open_project  # type: ignore[method-assign]
    client.renew = renew  # type: ignore[method-assign]

    with pytest.raises(SessionExpiredError):
        await client._probe(renew=False)
    assert opened == [True]
    assert renewed == []

    # The request path still renews, as it always has.
    opened.clear()
    with pytest.raises(SessionExpiredError):
        await client._probe()
    assert len(opened) > 1 and renewed


async def test_probe_closes_the_browser_it_started_but_not_one_already_running(tmp_path: Any) -> None:
    """A status read must not exhaust the machine it is reporting on.

    Measured on nova: a pass over nineteen Flow accounts left nineteen browsers
    open, took the gateway container to 97% of its 4 GiB limit, and every
    ChatGPT probe after it died on "Page crashed" — thirteen accounts reported
    broken by the act of checking them.

    An account that was *already* running is left alone: closing it would end a
    warm browser a job is about to use.
    """
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient

    def client(*, running: bool) -> tuple[Any, list[str]]:
        events: list[str] = []
        one = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)

        async def start(*, wait: float | None = None, force: bool = False, renew: bool = True) -> None:
            events.append("started")

        async def close() -> None:
            events.append("closed")

        one.start = start  # type: ignore[method-assign]
        one.close = close  # type: ignore[method-assign]
        if running:
            one.context = object()  # a live context, as `start()` would leave
        return one, events

    cold, events = client(running=False)
    assert (await cold.probe())["verdict"] == "ok"
    assert events == ["started", "closed"]

    warm, events = client(running=True)
    assert (await warm.probe())["verdict"] == "ok"
    assert events == ["started"], "a browser that was already up must be left up"


@pytest.mark.asyncio
async def test_unusual_activity_is_tried_once_more_from_scratch_before_it_counts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Seen live (2026-10-02): Flow answered "unusual activity … not charged" and
    # the same account rendered by hand minutes later. One fresh attempt first;
    # only a second refusal reaches the pool, which benches the account.
    from test_flow_wrapper import fake_account

    from wrappers.flow.client import FlowClient, GenerationFailedError

    monkeypatch.setattr(asyncio, "sleep", lambda *_a, **_k: _noop())
    refusal = "Flow failed the generation: warning Failed We noticed some unusual activity."

    def client_with(outcomes: list[Any]) -> tuple[Any, list[int]]:
        client = FlowClient(account=fake_account(tmp_path / "profile"), output_dir=tmp_path)
        calls: list[int] = []

        async def compose(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
            calls.append(1)
            outcome = outcomes[len(calls) - 1]
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        client._compose = compose  # type: ignore[method-assign]
        return client, calls

    client, calls = client_with([GenerationFailedError(refusal), {"videos": ["clip"]}])
    assert await client._generate("p", None) == {"videos": ["clip"]}
    assert len(calls) == 2

    client, calls = client_with([GenerationFailedError(refusal), GenerationFailedError(refusal)])
    with pytest.raises(GenerationFailedError, match="unusual activity"):
        await client._generate("p", None)
    assert len(calls) == 2

    # Any other failure is reported at once: it is not a warning.
    client, calls = client_with([GenerationFailedError("Flow failed the generation: content policy")])
    with pytest.raises(GenerationFailedError, match="content policy"):
        await client._generate("p", None)
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_a_video_tiles_url_is_its_video_never_the_start_picture(monkeypatch: pytest.MonkeyPatch) -> None:
    # Captured live (2026-10-02): a clip made from a Start and an End picture
    # opens on the Start picture, so the first flow-content.google request was
    # `/image/…` — returned as "the video" — and the detail view it opened left
    # the grid unreadable for every later poll.
    from wrappers.flow import grid

    class Page:
        url = "https://flow.google.com/project/p"

        def __init__(self) -> None:
            self.listener: Any = None
            self.went_back = False

        def on(self, _event: str, listener: Any) -> None:
            self.listener = listener

        def remove_listener(self, _event: str, _listener: Any) -> None:
            self.listener = None

        async def go_back(self) -> None:
            self.went_back = True
            self.url = "https://flow.google.com/project/p"

    page = Page()

    async def open_tile(_page: Any, _tile: Any) -> None:
        page.url = "https://flow.google.com/project/p/edit/x"
        page.listener(SimpleNamespace(url="https://flow-content.google/image/start?Expires=1"))
        page.listener(SimpleNamespace(url="https://flow-content.google/video/clip?Expires=1"))

    monkeypatch.setattr(grid, "open_tile", open_tile)
    monkeypatch.setattr(asyncio, "sleep", lambda *_a, **_k: _noop())
    tile = grid.Tile(key="https://flow.google.com/asb/x", kind="video", label="Sun rises", thumbnail=None)
    assert await grid.media_url(page, tile, timeout_ms=1_000) == "https://flow-content.google/video/clip?Expires=1"
    assert page.went_back


async def test_a_browser_killed_mid_launch_is_tried_again_after_a_backoff(tmp_path: Any, monkeypatch: Any) -> None:
    """A failed start used to leave the account out until a sign-in or a restart.

    On nova (2026-10-03) the OOM killer took Firefoxes mid-launch, `state()`
    read the error as `ready: false`, `usable_ids` left the account out and
    the queue never picked it again: fourteen of nineteen accounts sat out for
    nine hours with their sessions fine.
    """
    from core.nova_browser import Error as PlaywrightError
    from test_flow_wrapper import fake_account

    from wrappers.flow import client as flow_client
    from wrappers.flow.client import BrowserUnavailableError, FlowClient

    client = FlowClient(account=fake_account(tmp_path / "p"), output_dir=tmp_path)
    monkeypatch.setattr(client, "session_available", lambda: True)

    async def killed(**_: Any) -> None:
        raise PlaywrightError("Page.wait_for_selector: Target page, context or browser has been closed")

    monkeypatch.setattr(client, "_load_session", killed)
    clock = {"now": 1_000.0}
    monkeypatch.setattr(flow_client.time, "monotonic", lambda: clock["now"])

    with pytest.raises(BrowserUnavailableError):
        await client.start()
    state = client.state()
    assert state["ready"] is False
    assert state["detail"].endswith("(retrying)")

    clock["now"] += flow_client.RETRY_FIRST
    assert client.state()["ready"] is True

    # A second failure backs off twice as long.
    with pytest.raises(BrowserUnavailableError):
        await client.start()
    clock["now"] += flow_client.RETRY_FIRST
    assert client.state()["ready"] is False
    clock["now"] += flow_client.RETRY_FIRST
    assert client.state()["ready"] is True


async def test_a_session_that_needs_a_person_is_not_retried(tmp_path: Any, monkeypatch: Any) -> None:
    from test_flow_wrapper import fake_account

    from wrappers.flow import client as flow_client
    from wrappers.flow.client import BrowserUnavailableError, FlowClient, NoSessionError, SessionExpiredError

    for error in (SessionExpiredError("signed out"), NoSessionError("no session")):
        client = FlowClient(account=fake_account(tmp_path / "p"), output_dir=tmp_path)
        monkeypatch.setattr(client, "session_available", lambda: True)

        async def fails(_error: Exception = error, **_: Any) -> None:
            raise _error

        monkeypatch.setattr(client, "_load_session", fails)
        with pytest.raises(BrowserUnavailableError):
            await client.start()
        monkeypatch.setattr(flow_client.time, "monotonic", lambda: 10**9)
        assert client.state()["ready"] is False
        assert not client.state()["detail"].endswith("(retrying)")
        monkeypatch.undo()
