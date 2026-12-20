import asyncio
import time
from types import SimpleNamespace

from gateway.admin import accounts


def _pools(n):
    states = {
        f"a{i}": SimpleNamespace(id=f"a{i}", client=SimpleNamespace(account=SimpleNamespace(email=None)))
        for i in range(n)
    }
    return {"flow": SimpleNamespace(states=states)}


def test_learn_emails_runs_lookups_concurrently(monkeypatch):
    def slow(account, provider):
        time.sleep(0.1)
        return SimpleNamespace(email="x@example.com")

    monkeypatch.setattr(accounts, "learn_identity", slow)
    started = time.monotonic()
    found = asyncio.run(accounts.learn_emails(_pools(12)))
    assert len(found["flow"]) == 12
    # Twelve 0.1 s lookups six at a time: about 0.2 s, never 1.2 s.
    assert time.monotonic() - started < 0.8


def test_learn_emails_soon_never_waits(monkeypatch):
    def slow(account, provider):
        time.sleep(0.3)
        return SimpleNamespace(email="y@example.com")

    monkeypatch.setattr(accounts, "learn_identity", slow)
    monkeypatch.setattr(accounts, "_learned", {})
    monkeypatch.setattr(accounts, "_learning", None)

    async def scenario():
        started = time.monotonic()
        first = accounts.learn_emails_soon(_pools(2))
        assert time.monotonic() - started < 0.05
        assert first == {}
        await accounts._learning
        return accounts.learn_emails_soon(_pools(2))

    later = asyncio.run(scenario())
    assert later["flow"]["a0"] == "y@example.com"
