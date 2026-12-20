"""One view of every provider's accounts, however each wrapper stores them."""

from __future__ import annotations

import asyncio
import json
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from gemini_webapi import logger

from core.accounts import learn_identity
from core.bundle import installed_profiles
from core.firefox.profiles import imported_profile_roots
from core.identity import read_identity
from core.stamped import seen_at

# Providers with a browser session to manage, and where a person signs in.
PROVIDERS: dict[str, dict[str, Any]] = {
    "flow": {"label": "Flow", "url": "https://flow.google.com/", "runtime": True},
    "gemini": {"label": "Gemini", "url": "https://gemini.google.com/app", "runtime": False},
    "chatgpt": {"label": "ChatGPT", "url": "https://chatgpt.com/", "runtime": True},
    "qwen": {"label": "Qwen", "url": "https://chat.qwen.ai/", "runtime": True},
    "youtube": {"label": "YouTube Studio", "url": "https://studio.youtube.com/", "runtime": True},
    # Facebook is signed in inside a profile a Google account already lives
    # in - Sign in opens that existing profile, never a new one.
    "facebook": {"label": "Facebook", "url": "https://business.facebook.com/latest/home", "runtime": True},
    # The inspiration/templates tab, not the sign-in page - this is also the
    # operator's "Browse TikTok Inspiration" entry point (the plan's
    # operator-driven capture flow), not only a place to fix a challenge.
    "tiktok-ads": {
        "label": "TikTok Ads Creative Studio",
        "url": "https://ads.tiktok.com/creative/creativestudio/inspiration?tab=templates",
        "runtime": True,
    },
}
# The Google providers share a login: one source profile serves all three.
GOOGLE_PROVIDERS = ("flow", "gemini", "youtube")

# What a sign-in made *inside a runtime profile* carries back to the source
# profile when the session ends (`core.promote`): the provider's cookie
# domains, and the cookies that prove the login happened. Qwen is absent on
# purpose - its login is a localStorage token, not a cookie - so a Qwen
# sign-in goes through the source profile.
PROMOTE: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "chatgpt": (("chatgpt.com",), ("__Secure-next-auth.session-token.0", "__Secure-next-auth.session-token")),
    "flow": (("google.com", "labs.google"), ("SAPISID", "__Secure-1PSID")),
    "youtube": (("google.com", "youtube.com"), ("SAPISID", "__Secure-1PSID")),
    "facebook": (("facebook.com",), ("c_user", "xs")),
    "tiktok-ads": (("tiktok.com",), ("sessionid_ads", "sid_guard_ads", "sid_tt_ads")),
}


def source_root() -> Path | None:
    roots = imported_profile_roots()
    return roots[0] if roots else None


def describe_state(state: Any, *, email: str | None = None) -> dict[str, Any]:
    """One pool entry, without starting anything. `email` is an address just
    learned from the profile's cookies, which the account itself does not
    carry until the gateway is next restarted."""
    client = state.client
    try:
        health = client.state()
    except Exception as exc:  # noqa: BLE001 - one broken client must not hide the roster
        health = {"detail": str(exc)}
    account = getattr(client, "account", None)
    source = Path(account.cookie_file).parent if account is not None else None
    runtime = getattr(client, "profile_dir", None)
    # The operator's own name for this account, written after a sign-in. The
    # id is the profile *directory* (ADR 0033) and can never change — renaming
    # it would break every pool state and the import's `same_account_as` — so
    # a display name is the only thing that can be edited.
    identity = read_identity(source) if source is not None else {}
    named = identity.get("label")
    try:
        # Every account the profile holds, read by the exporter on the
        # operator's machine: names, addresses, pictures, channels, Pages.
        held = json.loads(identity["accounts"]) if identity.get("accounts") else None
    except (TypeError, ValueError):
        held = None
    google = (held or {}).get("google") or []
    first_google = google[0] if google and isinstance(google[0], dict) else {}
    return {
        "id": state.id,
        "email": health.get("email") or getattr(account, "email", None) or email or first_google.get("email"),
        # The operator's own name, else the Gmail signed in to the profile,
        # else whatever the wrapper calls it - never a bare directory slug
        # when an address is known.
        "label": named
        or first_google.get("email")
        or health.get("email")
        or getattr(account, "email", None)
        or health.get("label")
        or getattr(account, "label", state.id),
        # The Google account's own photo, read by the exporter on the desktop.
        "photo": first_google.get("photo"),
        "accounts": held,
        "ready": bool(health.get("ready")) and not state.cooling and not state.suspended,
        "started": bool(health.get("started")),
        "signed_out": bool(state.signed_out or health.get("signed_out")),
        "cooling": bool(state.cooling),
        "suspended": bool(state.suspended),
        "detail": state.last_error or health.get("detail"),
        # When that detail was set, so a passing check made after it outranks
        # it (`core/stamped.py`). None for a detail with no recorded time.
        "detail_at": seen_at(state) if state.last_error else seen_at(state.client, getattr(state.client, "session", None)),
        # What actually *trying* this account last found, and when. Distinct
        # from everything above, which is computed without doing any work: a
        # cached read calls an expired session ready and puts the expiry in
        # `detail`, so only a recorded verdict can tell "checked and working"
        # from "never tried".
        "verdict": getattr(state, "verdict", None),
        "verdict_at": getattr(state, "verdict_at", 0.0) or None,
        # When real work last succeeded on it — the lab counts it as a passing check.
        "ok_at": max(
            getattr(state, "ok_at", 0.0) or 0.0,
            getattr(getattr(client, "session", None), "ok_at", 0.0) or 0.0,
        )
        or None,
        # What this account cannot make, kept until it makes one: the lab marks
        # the account with it so a person can fix it later (not 18+ verified,
        # not eligible). Each entry: kind, since (ISO-8601, UTC), detail.
        "missing": [
            {
                "kind": kind,
                "since": datetime.fromtimestamp(entry.get("since") or 0, UTC).isoformat(),
                "detail": entry.get("detail"),
            }
            for kind, entry in sorted((getattr(state, "missing", None) or {}).items())
        ],
        "source_dir": str(source) if source else None,
        "runtime_dir": str(runtime) if runtime else None,
    }


# Which identity each provider's accounts are named by.
IDENTITY_OF = {"flow": "google", "gemini": "google", "youtube": "google", "chatgpt": "chatgpt", "qwen": None, "facebook": None}


async def learn_emails(pools: dict[str, Any]) -> dict[str, dict[str, str]]:
    """The email of every account that has none yet, by provider and account.

    One HTTP call per profile, cached in the profile's own `identity.json`,
    and never repeated within six hours for a lookup that failed. The answer
    is *returned*, never written back onto the client: an account is a frozen
    dataclass the client may expose as a read-only property (Gemini's is
    `session.account`), and assigning to it raised on every roster read. The
    cache on disk is what makes the next call cheap.
    """
    learned: dict[str, dict[str, str]] = {}
    gate = asyncio.Semaphore(LEARN_CONCURRENCY)

    async def one(slug: str, provider: str, state: Any, account: Any) -> None:
        async with gate:
            try:
                found = await asyncio.to_thread(learn_identity, account, provider=provider)
            except Exception as exc:  # noqa: BLE001 - a roster must not fail over a name
                logger.warning(f"Could not read {slug}/{state.id}'s address: {exc}")
                return
        if found.email:
            learned.setdefault(slug, {})[state.id] = found.email

    work = []
    for slug, pool in pools.items():
        provider = IDENTITY_OF.get(slug)
        if not provider:
            continue
        for state in pool.states.values():
            account = getattr(state.client, "account", None)
            if account is None or account.email or state.id in _learned.get(slug, {}):
                continue
            work.append(one(slug, provider, state, account))
    await asyncio.gather(*work)
    return learned


# How many address lookups run at once. Each is one HTTP call per profile.
LEARN_CONCURRENCY = 6
# What the last background lookup learned, and the lookup in flight. The
# roster never waits for a lookup: 47 profiles one after another took 42 s,
# and the API's own timeout gave the Gateway page "did not answer" while
# the gateway was healthy. An address arrives on a later read instead.
_learned: dict[str, dict[str, str]] = {}
_learning: asyncio.Task[None] | None = None


def learn_emails_soon(pools: dict[str, Any]) -> dict[str, dict[str, str]]:
    """The addresses learned so far, starting a background lookup if none runs."""
    global _learning
    if _learning is None or _learning.done():
        async def run() -> None:
            try:
                found = await learn_emails(pools)
            except Exception as exc:  # noqa: BLE001 - a background read must not crash the loop
                logger.warning(f"Address lookup failed: {exc}")
                return
            for slug, emails in found.items():
                _learned.setdefault(slug, {}).update(emails)

        _learning = asyncio.create_task(run())
    return _learned


# How long a read of the imported profiles is reused. The roster is polled —
# the dashboard, the phone, the worker's live watch — and each read copied
# every profile's cookie jar on the event loop, which on a swapping box held
# `/health` past its timeout and had the housekeeper restart the gateway.
INSTALLED_TTL = 15.0
_installed_cache: tuple[float, str, dict[str, Any], dict[str, dict[str, Any]]] | None = None


def clear_installed_cache() -> None:
    """An import, a sign-in or a delete changed the profiles: read them afresh."""
    global _installed_cache
    _installed_cache = None


async def _installed(root: Path | None) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """The imported profiles and who each is, off the event loop and briefly cached."""
    global _installed_cache
    if root is None:
        return {}, {}
    now = time.monotonic()
    if _installed_cache is not None and _installed_cache[1] == str(root) and now - _installed_cache[0] < INSTALLED_TTL:
        return _installed_cache[2], _installed_cache[3]

    def read() -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
        installed = installed_profiles(root)
        return installed, {account_id: read_identity(root / account_id) for account_id in installed}

    installed, identities = await asyncio.to_thread(read)
    _installed_cache = (now, str(root), installed, identities)
    return installed, identities


def is_placeholder(entry: dict[str, Any]) -> bool:
    """The client a pool falls back to when no profile was discovered: no
    source profile, never ready, never made anything. It is not an account —
    listing it put a "default" that needs you under every provider of a
    gateway with nothing signed in. A desktop's legacy Firefox fallback that
    works is ready, and still listed."""
    return entry["source_dir"] is None and not entry["ready"] and not entry["ok_at"]


async def roster(pools: dict[str, Any]) -> dict[str, Any]:
    """Every provider's accounts as its pool sees them, plus what is imported
    but not yet in any pool (a restart away)."""
    emails = learn_emails_soon(pools)
    providers: dict[str, Any] = {}
    known: dict[str, set[str]] = {}
    for slug, spec in PROVIDERS.items():
        pool = pools.get(slug)
        found = emails.get(slug, {})
        accounts = (
            [
                entry
                for entry in (describe_state(state, email=found.get(state.id)) for state in pool.states.values())
                if not is_placeholder(entry)
            ]
            if pool is not None
            else []
        )
        known[slug] = {entry["id"] for entry in accounts}
        providers[slug] = {
            "label": spec["label"],
            "loaded": pool is not None,
            "runtime": spec["runtime"],
            "accounts": accounts,
        }
    root = source_root()
    imported = []
    pending = False
    installed, identities = await _installed(root)
    for account_id, served in installed.items():
        missing = [slug for slug in served if account_id not in known.get(slug, set())]
        pending = pending or bool(missing)
        who = identities.get(account_id, {})
        imported.append({
            "id": account_id,
            "providers": list(served),
            "pending": missing,
            "email": who.get("googleEmail") or who.get("chatgptEmail"),
            "label": who.get("label"),
        })
    return {
        "providers": providers,
        "imported": imported,
        "source_root": str(root) if root else None,
        "restart_required": pending,
    }
