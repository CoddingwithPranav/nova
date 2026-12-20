"""Accounts signed in after start join their pool without a gateway restart.

What this replaces (nova, 2026-10-18): every new sign-in SIGINT-ed the whole
gateway — four restarts in a day — killing Flow's renders and every job queued
in memory.
"""

from pathlib import Path
from types import SimpleNamespace

from core.accounts import Account
from core.pool import AccountPool


def account(account_id: str) -> Account:
    return Account(id=account_id, label=account_id, cookie_file=Path(f"/x/{account_id}/cookies.sqlite"), profile_dir=Path(f"/r/{account_id}"))


def client(acc: Account | None) -> SimpleNamespace:
    return SimpleNamespace(id=acc.id if acc else "default", account=acc, state=dict, close=None)


def test_a_new_account_joins_live_and_runs_the_start_up_hooks() -> None:
    found = [account("p1")]
    pool = AccountPool(list(found), client_factory=client)
    pool.discover = lambda: list(found)
    wired: list[str] = []
    pool.on_add.append(lambda state: wired.append(state.id))

    found.append(account("p2"))
    assert pool.adopt_new() == ["p2"]
    assert "p2" in pool.states
    assert wired == ["p2"]
    # Nothing new: nothing added, nothing re-wired.
    assert pool.adopt_new() == []
    assert wired == ["p2"]


def test_a_pool_that_cannot_rediscover_asks_for_a_restart() -> None:
    pool = AccountPool([account("p1")], client_factory=client)
    assert pool.adopt_new() is None


def test_the_unattached_fallback_client_asks_for_a_restart() -> None:
    # A pool with no signed-in profile holds one unattached client; a first
    # real account must replace it, which only a rebuild does.
    pool = AccountPool.of([client(None)])
    pool.client_factory = client
    pool.discover = lambda: [account("p1")]
    assert pool.adopt_new() is None
