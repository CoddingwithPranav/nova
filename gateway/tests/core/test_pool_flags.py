"""A flagged account: benched for a day, remembered across a restart, cleared by an operator."""

import time
from pathlib import Path
from typing import Any

import pytest

from core.pool import AccountPool, NoAccountAvailableError

FLOW_FLAG = "Flow failed the generation: warning Failed We noticed some unusual activity. Please visit the Help Center for more information. You have not been charged for this generation."


class FakeClient:
    def __init__(self, name: str) -> None:
        self.id = name
        self.account = None

    def state(self) -> dict[str, Any]:
        return {"account": self.id, "ready": True, "detail": None}

    async def close(self) -> None:
        return None


def pool_of(*names: str, flag_file: Path | None = None) -> AccountPool:
    return AccountPool.of([FakeClient(name) for name in names], pacing=(0, 0), flag_seconds=86_400, flag_file=flag_file)


def test_unusual_activity_flags_the_account_for_a_day_and_says_so() -> None:
    pool = pool_of("a", "b")
    pool.note_failure("a", RuntimeError(FLOW_FLAG))

    state = pool.states["a"]
    assert state.flagged and state.cooling
    assert 86_000 < state.flagged_until - time.time() <= 86_400
    assert "unusual activity" in (state.flag_reason or "")
    assert "flagged for" in pool.explain()


def test_out_of_credits_is_a_rejection_not_a_flag() -> None:
    pool = pool_of("a")
    pool.note_failure("a", RuntimeError("Flow account a is out of credits (18 left, 20 needed for a video)"))

    assert pool.states["a"].cooling
    assert not pool.states["a"].flagged


def test_an_uncleared_cloudflare_challenge_benches_the_profile() -> None:
    pool = pool_of("a")
    pool.note_failure("a", RuntimeError("Cloudflare is challenging this browser profile and it did not clear in 20s."))

    assert pool.states["a"].cooling
    assert not pool.states["a"].flagged


@pytest.mark.asyncio
async def test_a_flagged_account_is_skipped_and_refused_even_when_named() -> None:
    pool = pool_of("a", "b")
    pool.note_failure("a", RuntimeError(FLOW_FLAG))

    assert [(await pool.acquire()).id for _ in range(3)] == ["b", "b", "b"]
    with pytest.raises(NoAccountAvailableError, match="flagged"):
        await pool.acquire("a")


def test_a_flag_survives_a_restart(tmp_path: Path) -> None:
    file = tmp_path / "flags.json"
    pool_of("a", "b", flag_file=file).note_failure("a", RuntimeError(FLOW_FLAG))

    restarted = pool_of("a", "b", flag_file=file)

    assert restarted.states["a"].flagged
    assert not restarted.states["b"].flagged


def test_an_expired_flag_is_not_brought_back(tmp_path: Path) -> None:
    file = tmp_path / "flags.json"
    file.write_text('{"a": {"until": 1, "reason": "old"}}')

    assert not pool_of("a", flag_file=file).states["a"].flagged


def test_an_operator_can_clear_a_flag_and_it_stays_cleared(tmp_path: Path) -> None:
    file = tmp_path / "flags.json"
    pool = pool_of("a", flag_file=file)
    pool.note_failure("a", RuntimeError(FLOW_FLAG))

    assert pool.unflag("a") is True
    assert not pool.states["a"].cooling
    assert pool.unflag("a") is False
    assert not pool_of("a", flag_file=file).states["a"].flagged
