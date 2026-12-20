"""`/admin/sessions/*`: the roster, the import, and the display sessions."""

from __future__ import annotations

import asyncio
import contextlib
import os
import re
import secrets
import shutil
import signal
import sqlite3
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, WebSocket
from pydantic import BaseModel, Field
from starlette.websockets import WebSocketDisconnect

from core.accounts import GOOGLE_DOMAINS, cookies_for
from core.bundle import (
    BundleError,
    detect_providers,
    install_bundle,
    installed_profiles,
)
from core.display import DisplayBusyError, DisplayError, DisplayManager
from core.firefox.profiles import logger
from core.google_session import login_state
from core.identity import (
    clear_identity_fields,
    forget_identity,
    google_accounts_from_cookies,
    read_identity,
    write_identity,
)
from core.idle import busy_browsers, memory_ratio, pressure_ratio, reap
from core.promote import promote_login

from ..openai.routes import authenticate
from .accounts import (
    GOOGLE_PROVIDERS,
    PROMOTE,
    PROVIDERS,
    clear_installed_cache,
    roster,
    source_root,
)
from .verify import VerifyPass, probe_gate, targets_of

router = APIRouter(prefix="/admin", tags=["admin"], dependencies=[Depends(authenticate)])
# The WebSocket has no `Request` for the shared dependency; it checks the key
# itself, then the session token.
ws_router = APIRouter(prefix="/admin")

# A profile directory name, and the only thing a route may turn into a path.
ACCOUNT_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,79}$")

IMPORT_MAX_BYTES = 64 * 1024 * 1024
# How long the gateway lets the import's answer leave before it exits so the
# container (restart: unless-stopped) brings it back with the new accounts.
RESTART_DELAY = 1.0


# ── helpers ──────────────────────────────────────────────────────────────────


async def _pools(request: Request) -> dict[str, Any]:
    """Each browser provider's pool, starting the wrapper (not its browsers)."""
    pools: dict[str, Any] = {}
    for slug in PROVIDERS:
        runtime = request.app.state.services.get(slug)
        if runtime is None:
            continue
        try:
            await runtime.start()
        except Exception as exc:  # noqa: BLE001 - a wrapper that will not start is reported, not fatal
            logger.warning(f"admin: {slug} wrapper did not start: {exc}")
            continue
        pool = getattr(runtime.app.state, "pool", None)
        if pool is not None:
            pools[slug] = pool
    return pools


# The one display manager, kept where a restart can ask whether a person is
# signing in right now (`_schedule_restart`).
_DISPLAY: DisplayManager | None = None


def _display(request: Request | WebSocket) -> DisplayManager:
    global _DISPLAY
    display = getattr(request.app.state, "display", None)
    if display is None:
        display = request.app.state.display = DisplayManager()
    _DISPLAY = display
    return display


def _signing_in() -> bool:
    """Whether a sign-in browser is open on the display."""
    current = _DISPLAY.current if _DISPLAY is not None else None
    return current is not None and not current.finished


# How long a graceful shutdown may take before the process leaves regardless.
# uvicorn's own grace is 30 s; past that nothing is being saved, only waited on.
EXIT_BACKSTOP_SECONDS = 60.0


def _exit_backstop() -> threading.Timer:
    """Leave the process however the shutdown is going.

    SIGINT stops uvicorn, and then the interpreter waits at exit for every
    worker thread it started — a probe or cookie read left in `to_thread` by a
    cancelled verify pass holds it there. On nova (2026-09-28) the gateway said
    "Finished server process" after a ChatGPT sign-in and then sat up, serving
    nothing, for 4½ minutes until the housekeeper's heal loop restarted it.
    """
    timer = threading.Timer(EXIT_BACKSTOP_SECONDS, os._exit, (0,))
    timer.daemon = True
    timer.start()
    return timer


# How long a restart that can wait (a deleted account) waits for renders to finish.
RESTART_IDLE_WAIT = 30 * 60.0
# How long no sign-in browser must have been open before a restart goes ahead.
# Signing a queue of accounts in (Next in Settings → Gateway) closes one
# browser and opens the next a few seconds later; a restart in that gap would
# cut the queue off, so it waits for the operator to be done (2026-10-18).
RESTART_QUIET = 45.0
# The longest a sign-in queue may hold a restart.
RESTART_SIGN_IN_WAIT = 2 * 3600.0


def _adopt_new_accounts(pools: dict[str, Any], slugs: list[str], account_id: str) -> bool:
    """Load `account_id` into each of these pools live. True when a restart is still needed.

    A new sign-in used to restart the gateway outright, without waiting for
    idle — four times in a day on nova, each killing Flow's renders and every
    job queued in memory (2026-10-18). `AccountPool.adopt_new` re-runs the
    pool's own discovery and adds what is new.
    """
    clear_installed_cache()
    restart = False
    for slug in slugs:
        pool = pools[slug]
        if account_id in pool.states:
            continue
        adopt = getattr(pool, "adopt_new", None)
        try:
            added = adopt() if adopt is not None else None
        except Exception as exc:  # noqa: BLE001 - fall back to the restart that always worked
            logger.warning(f"admin: could not add {account_id} to {slug} live: {exc}")
            added = None
        if added is None or account_id not in pool.states:
            restart = True
        else:
            logger.info(f"admin: {slug} took {', '.join(added)} without a restart")
    return restart


def _schedule_restart(*, wait_for_idle: bool = False) -> None:
    """Exit so the supervisor restarts the gateway with the new account list.

    `wait_for_idle` first waits — up to `RESTART_IDLE_WAIT` — until no browser
    is rendering: deleting an account on nova (2026-09-28) restarted the
    gateway under a Flow render, whose job then 404'd. A new sign-in joins its
    pools live (`_adopt_new_accounts`) and restarts only when a pool cannot
    take it that way — and then waits for idle too.
    """

    clear_installed_cache()

    async def later() -> None:
        await asyncio.sleep(RESTART_DELAY)
        if wait_for_idle:
            deadline = time.monotonic() + RESTART_IDLE_WAIT
            while busy_browsers() and time.monotonic() < deadline:
                await asyncio.sleep(15.0)
        # Never in the middle of somebody signing accounts in, one after another.
        deadline = time.monotonic() + RESTART_SIGN_IN_WAIT
        quiet_since = None if _signing_in() else time.monotonic()
        while time.monotonic() < deadline:
            if _signing_in():
                quiet_since = None
            elif quiet_since is None:
                quiet_since = time.monotonic()
            elif time.monotonic() - quiet_since >= RESTART_QUIET:
                break
            await asyncio.sleep(min(5.0, RESTART_QUIET))
        logger.warning("admin: new accounts imported; exiting so the supervisor restarts the gateway")
        _exit_backstop()
        os.kill(os.getpid(), signal.SIGINT)

    asyncio.create_task(later(), name="admin-restart")


# ── the roster ───────────────────────────────────────────────────────────────


@router.get("/sessions/accounts")
async def accounts(request: Request) -> dict[str, Any]:
    """Every provider's accounts, whether each is signed in, and what is imported
    but not yet loaded. Starts no browser."""
    body = await roster(await _pools(request))
    display = _display(request)
    body["session"] = display.current.describe() if display.current and not display.current.finished else None
    return body


# ── import ───────────────────────────────────────────────────────────────────


@router.post("/sessions/import")
async def import_sessions(
    request: Request,
    replace_all: bool = Query(default=False),
) -> dict[str, Any]:
    """Merge a session bundle (the request body, `application/gzip`) into the
    imported-profile root. A profile the pools do not know yet needs the gateway
    to restart, which this schedules; a re-import of a known one is picked up
    live."""
    root = source_root()
    if root is None:
        raise HTTPException(503, "FIREFOX_PROFILE_ROOTS is not set; the gateway has nowhere to keep imported sessions.")
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > IMPORT_MAX_BYTES:
            raise HTTPException(413, f"The bundle is larger than {IMPORT_MAX_BYTES // (1024 * 1024)} MB.")
    if not body:
        raise HTTPException(400, "Send the bundle as the request body.")
    pools = await _pools(request)
    with tempfile.TemporaryDirectory(prefix="session-upload-") as scratch:
        archive = Path(scratch) / "bundle.tar.gz"
        archive.write_bytes(bytes(body))
        try:
            installed = await asyncio.to_thread(install_bundle, archive, root, replace_all=replace_all)
        except BundleError as exc:
            raise HTTPException(422, str(exc)) from exc
    # Two laptops signed into one Gmail import as two profiles, and nothing
    # on the page would say they are the same person's account. Name the
    # other one, so nobody signs the same address in twice.
    addresses: dict[str, list[str]] = {}
    for account_id in (installed_profiles(root) or {}):
        who = read_identity(root / account_id)
        email = who.get("googleEmail") or who.get("chatgptEmail")
        if email:
            addresses.setdefault(str(email), []).append(account_id)
    restart = False
    for profile in installed:
        for slug in profile.providers:
            pool = pools.get(slug)
            if pool is not None and profile.id in pool.states:
                pool.note_source_changed(profile.id)
            elif pool is None or _adopt_new_accounts({slug: pool}, [slug], profile.id):
                restart = True
    if restart:
        _schedule_restart(wait_for_idle=True)
    return {
        "profiles": [
            {
                **profile.as_dict(),
                "same_account_as": sorted(
                    other for other in addresses.get(profile.email or "", ()) if other != profile.id
                ),
            }
            for profile in installed
        ],
        "restart_required": restart,
    }


# ── display sessions ─────────────────────────────────────────────────────────


class OpenSession(BaseModel):
    provider: Literal["flow", "gemini", "youtube", "chatgpt", "qwen", "facebook", "tiktok-ads"]
    account: str = Field(min_length=1, max_length=80, pattern=r"^[a-z0-9][a-z0-9-]*$")
    target: Literal["source", "runtime"] = "source"
    create: bool = Field(
        default=False,
        description=(
            "True to sign a brand-new profile in; false to open one that exists. "
            "They were the same request, so a typo, a down wrapper or an id whose "
            "directory lives elsewhere silently made an empty profile instead of erroring."
        ),
    )


def _profile_for(pools: dict[str, Any], body: OpenSession) -> tuple[Path, Any | None]:
    """Where the browser opens, and the pool state it belongs to (if any)."""
    pool = pools.get(body.provider)
    state = pool.states.get(body.account) if pool is not None else None
    if body.target == "runtime":
        if state is None:
            raise HTTPException(404, f"{body.provider} has no account {body.account!r} loaded.")
        runtime = getattr(state.client, "profile_dir", None)
        if runtime is None:
            raise HTTPException(409, f"{PROVIDERS[body.provider]['label']} runs no browser of its own; sign in to the source profile instead.")
        return Path(runtime), state
    account = getattr(state.client, "account", None) if state is not None else None
    if account is not None:
        return Path(account.cookie_file).parent, state
    root = source_root()
    if root is None:
        raise HTTPException(503, "FIREFOX_PROFILE_ROOTS is not set; there is no profile root to sign into.")
    # A profile that is imported but not loaded yet, or a brand-new one the
    # operator is about to create by signing in. Which of those it is has to
    # be said outright: `display.open` will `mkdir` whatever it is handed, so
    # without this a mistyped id, a wrapper that failed to start, or an id
    # whose real directory lives under another root quietly became a new empty
    # profile — and then restarted the gateway for it.
    candidate = root / body.account
    if body.create and candidate.exists():
        raise HTTPException(409, f"A profile named {body.account!r} already exists; sign into it instead.")
    if not body.create and not candidate.exists():
        raise HTTPException(
            404,
            f"No profile {body.account!r} to sign into. If its wrapper is down, start it first; "
            "to make a new account, use Add account.",
        )
    return candidate, state


def _runtime_only(pools: dict[str, Any], provider: str | None, account_id: str) -> Any | None:
    """The pool state of an account that has no imported profile, only the
    provider's own browser profile - Qwen's single `default` session. None for
    every account an import or a source sign-in made."""
    for slug, pool in pools.items():
        if provider is not None and slug != provider:
            continue
        state = pool.states.get(account_id)
        if state is None:
            continue
        if getattr(state.client, "account", None) is None and getattr(state.client, "profile_dir", None) is not None:
            return state
    return None


def _own_profile_only(pools: dict[str, Any], body: OpenSession) -> OpenSession:
    """*Sign in* on an account that lives only in its provider's own profile
    opens that profile. There is no source profile to open: Qwen's `default`
    answered "No profile 'default' to sign into" and could never be signed in
    from the lab at all (nova, 2026-09-29)."""
    if body.target == "source" and not body.create and _runtime_only(pools, body.provider, body.account) is not None:
        return body.model_copy(update={"target": "runtime"})
    return body


@router.post("/sessions", status_code=201)
async def open_session(request: Request, body: OpenSession) -> dict[str, Any]:
    """Open a Firefox on the display for this account. `source` shows the
    profile the wrappers read cookies from (a sign-in fixes Gemini and Flow
    live); `runtime` shows the provider's own browser profile, where a
    Cloudflare or "unusual activity" challenge has to be cleared."""
    pools = await _pools(request)
    body = _own_profile_only(pools, body)
    profile_dir, state = _profile_for(pools, body)
    display = _display(request)
    pool = pools.get(body.provider)

    if body.target == "runtime" and pool is not None:
        try:
            await pool.suspend(body.account)
        except KeyError:
            raise HTTPException(404, f"No account {body.account!r}.") from None

    async def on_close() -> None:
        if body.target == "runtime":
            # A login made in this browser goes to the source jar *before* the
            # account resumes: the next launch re-injects the source cookies,
            # and would otherwise put the stale ones back over the fresh login.
            account = getattr(state.client, "account", None) if state is not None else None
            rule = PROMOTE.get(body.provider)
            if account is not None and rule is not None:
                domains, login_cookies = rule
                try:
                    promoted = await asyncio.to_thread(
                        promote_login,
                        profile_dir / "cookies.sqlite",
                        Path(account.cookie_file),
                        domains=domains,
                        login_cookies=login_cookies,
                    )
                    if promoted and body.provider in GOOGLE_PROVIDERS:
                        # `resume` below tells this provider's own pool; the
                        # sibling reading the same Google jar is told here.
                        for slug in GOOGLE_PROVIDERS:
                            if slug != body.provider and slug in pools:
                                pools[slug].note_source_changed(body.account)
                except Exception as exc:  # noqa: BLE001 - the session is over either way
                    logger.warning(f"admin: could not promote the {body.provider} login of {body.account}: {exc}")
            if pool is not None:
                pool.resume(body.account)
            return
        # A source sign-in serves every provider reading that profile.
        for other in pools.values():
            for other_state in other.states.values():
                account = getattr(other_state.client, "account", None)
                if account is not None and Path(account.cookie_file).parent == profile_dir:
                    other.note_source_changed(other_state.id)

    # The address is read from the cache beside the profile's cookies, which
    # the roster fills: an account object in a pool carries none until the
    # gateway restarts, and a sign-in must not wait on a lookup.
    account_email = getattr(getattr(state.client, "account", None), "email", None) if state else None
    if account_email is None:
        who = read_identity(profile_dir)
        account_email = who.get("googleEmail") if body.provider in GOOGLE_PROVIDERS else who.get("chatgptEmail")
        account_email = account_email or who.get("googleEmail") or who.get("chatgptEmail")
    try:
        session = await display.open(
            provider=body.provider,
            account=body.account,
            email=account_email,
            target=body.target,
            profile_dir=profile_dir,
            url=PROVIDERS[body.provider]["url"],
            on_close=on_close,
        )
    except DisplayBusyError as exc:
        if body.target == "runtime" and pool is not None:
            pool.resume(body.account)
        raise HTTPException(409, str(exc)) from exc
    except DisplayError as exc:
        if body.target == "runtime" and pool is not None:
            pool.resume(body.account)
        raise HTTPException(503, str(exc)) from exc
    return {**session.describe(), "token": session.token, "vnc_path": f"/admin/sessions/{session.id}/vnc"}


class RenameAccount(BaseModel):
    label: str = Field(max_length=60, description="What to call this account. Empty restores the detected address.")


@router.patch("/sessions/accounts/{account_id}")
async def rename_account(account_id: str, body: RenameAccount) -> dict[str, Any]:
    """Name an account.

    The id is the profile *directory* (ADR 0033) and can never change —
    renaming it would break every pool state and the import's
    `same_account_as` — so this is a display name beside it. It is written
    where the detected address is, so both travel with the profile.
    """
    root = source_root()
    if root is None:
        raise HTTPException(503, "FIREFOX_PROFILE_ROOTS is not set; there is no profile to name.")
    profile_dir = root / account_id
    if not profile_dir.exists():
        raise HTTPException(404, f"No profile {account_id!r}.")
    label = body.label.strip()
    if label:
        write_identity(profile_dir, label=label)
    else:
        clear_identity_fields(profile_dir, "label")
    return {"id": account_id, "label": label or None}


@router.post("/sessions/accounts/{account_id}/unflag")
async def unflag_account(request: Request, account_id: str) -> dict[str, Any]:
    """Put an account a provider flagged back in rotation, before its bench ends.

    The operator's call — after signing it in again, or seeing it work by hand.
    Answers which providers had it flagged; none is not an error.
    """
    cleared = [slug for slug, pool in (await _pools(request)).items() if hasattr(pool, "unflag") and pool.unflag(account_id)]
    return {"account": account_id, "cleared": cleared}


@router.post("/sessions/accounts/{account_id}/capable")
async def clear_missing(request: Request, account_id: str, provider: str, kind: str) -> dict[str, Any]:
    """Forget that an account cannot make `kind` — the operator fixed it.

    A missing tool clears itself when the account next makes one, but an
    account marked so is tried last, so after a person verifies it 18+ it may
    wait a long time to prove it. Answers whether anything was cleared.
    """
    pool = (await _pools(request)).get(provider)
    state = getattr(pool, "states", {}).get(account_id) if pool is not None else None
    if state is None:
        raise HTTPException(status_code=404, detail=f"No {provider} account {account_id!r}.")
    had = kind in state.missing
    pool.mark_capable(account_id, kind)
    # The note that put it last in the walk goes with it.
    if had and state.last_error and f"{kind} generation tool" in state.last_error:
        state.last_error = None
    return {"account": account_id, "provider": provider, "kind": kind, "cleared": had}


@router.delete("/sessions/accounts/{account_id}")
async def forget_account(request: Request, account_id: str) -> dict[str, Any]:
    """Delete an imported profile: its cookies, its identity, the directory.

    Irreversible, and the bytes are the point — a profile is a live Google
    session, so leaving an unwanted one on disk leaves an account signed in on
    this server. The lab asks for confirmation before calling this.

    Three things it refuses. A profile a display session is using, because the
    browser holding it would be deleting the ground under itself. A profile
    outside the import root, so a traversal or an absolute id cannot reach
    anything else on the filesystem. And an id that is not a directory there.

    The pools keep their loaded copy until the gateway restarts — an account is
    discovered at pool build (ADR 0033) — so the restart is scheduled, exactly
    as adding one does.
    """
    pools = await _pools(request)
    root = source_root()
    if (root is None or not (root / account_id).is_dir()) and ACCOUNT_ID.fullmatch(account_id):
        state = _runtime_only(pools, None, account_id)
        if state is not None:
            return await _reset_runtime_session(request, account_id, state)
    if root is None:
        raise HTTPException(503, "FIREFOX_PROFILE_ROOTS is not set; there is no profile to delete.")
    # Two checks, because this one deletes bytes. The pattern is the same one
    # `OpenSession` uses and rules out a separator, a dot segment and an
    # absolute path; resolve-and-compare is what actually holds, since a symlink
    # *inside* the root would otherwise lead anywhere.
    if not ACCOUNT_ID.fullmatch(account_id):
        raise HTTPException(404, f"No profile {account_id!r}.")
    profile_dir = (root / account_id).resolve()
    if profile_dir.parent != root.resolve() or not profile_dir.is_dir():
        raise HTTPException(404, f"No profile {account_id!r}.")
    live = _display(request).current
    if live is not None and not live.finished and Path(live.profile_dir).resolve() == profile_dir:
        raise HTTPException(
            409,
            f"A browser is open on {account_id!r}. Finish that session first, then delete it.",
        )
    await asyncio.to_thread(shutil.rmtree, profile_dir)
    clear_installed_cache()
    logger.warning(f"admin: deleted the imported profile {account_id} ({profile_dir})")
    pool_map = pools
    # Loaded somewhere means a pool still holds a client on a directory that is
    # now gone; it must not be leased again.
    loaded = any(account_id in pool.states for pool in pool_map.values())
    if loaded:
        _schedule_restart(wait_for_idle=True)
    return {"id": account_id, "deleted": True, "restart_required": loaded}


# The cookie domains a provider's login lives on, for *Sign out*. Flow and
# Gemini are one Google login, so signing out of either signs out both.
SIGN_OUT_DOMAINS: dict[str, tuple[str, ...]] = {
    "chatgpt": ("chatgpt.com", "openai.com"),
    "flow": ("google.com", "labs.google"),
    "gemini": ("google.com", "labs.google"),
    "youtube": ("google.com", "youtube.com", "labs.google"),
    "facebook": ("facebook.com",),
}
IDENTITY_OF = {"chatgpt": "chatgpt", "flow": "google", "gemini": "google", "youtube": "google"}


class SignOut(BaseModel):
    provider: Literal["flow", "gemini", "youtube", "chatgpt", "qwen", "facebook"]


def _delete_cookies(cookie_file: Path, domains: tuple[str, ...]) -> int:
    """Delete every cookie on these domains (and their subdomains) from a Firefox jar."""
    if not cookie_file.is_file():
        return 0
    clauses = " OR ".join("host = ? OR host = ? OR host LIKE ?" for _ in domains)
    params: list[str] = []
    for domain in domains:
        params += [domain, f".{domain}", f"%.{domain}"]
    with contextlib.closing(sqlite3.connect(cookie_file, timeout=10)) as db:
        removed = db.execute(f"DELETE FROM moz_cookies WHERE {clauses}", params).rowcount
        db.commit()
    return removed


@router.post("/sessions/accounts/{account_id}/sign-out")
async def sign_out(request: Request, account_id: str, body: SignOut) -> dict[str, Any]:
    """Sign one account out of one provider, keeping the profile for the rest.

    *Remove* deletes the whole profile - every provider in it. This takes only
    the provider's login: its cookies from the source jar, and the provider's
    own browser copy for this account. Each pool holding the account is
    suspended *first*, so a background session refresh cannot write the
    cookies straight back, and the gateway restarts once nothing is rendering,
    which is when discovery drops the account from that provider.

    Flow and Gemini share one Google login: signing out of either signs out
    both (`signed_out` names them). Qwen's one session is its own profile, so
    it is reset, as *Remove* does for it.
    """
    pools = await _pools(request)
    if not ACCOUNT_ID.fullmatch(account_id):
        raise HTTPException(404, f"No account {account_id!r}.")
    if body.provider == "qwen" or _runtime_only(pools, body.provider, account_id) is not None:
        state = _runtime_only(pools, body.provider, account_id)
        if state is None:
            raise HTTPException(404, f"Qwen has no account {account_id!r}.")
        reset = await _reset_runtime_session(request, account_id, state)
        return {"id": account_id, "signed_out": [body.provider], "cookies_removed": 0, "restart_required": reset["restart_required"]}

    root = source_root()
    profile_dir = (root / account_id).resolve() if root is not None else None
    if profile_dir is None or profile_dir.parent != root.resolve() or not profile_dir.is_dir():
        raise HTTPException(404, f"No profile {account_id!r}.")
    live = _display(request).current
    if live is not None and not live.finished and live.account == account_id:
        raise HTTPException(409, f"A browser is open on {account_id!r}. Finish that session first, then sign out.")

    affected = list(GOOGLE_PROVIDERS) if body.provider in GOOGLE_PROVIDERS else [body.provider]
    runtimes: list[Path] = []
    for slug in affected:
        pool = pools.get(slug)
        if pool is None or account_id not in pool.states:
            continue
        client = await pool.suspend(account_id)
        runtime = getattr(client, "profile_dir", None)
        if runtime is not None:
            runtimes.append(Path(runtime).resolve())

    removed = await asyncio.to_thread(_delete_cookies, profile_dir / "cookies.sqlite", SIGN_OUT_DOMAINS[body.provider])
    for runtime in runtimes:
        # Only a provider's own profile for this one account, never a root.
        if runtime.is_dir() and len(runtime.parts) >= 4 and runtime.name == account_id:
            await asyncio.to_thread(shutil.rmtree, runtime, True)
    if IDENTITY_OF.get(body.provider):
        forget_identity(profile_dir, provider=IDENTITY_OF[body.provider])
    clear_installed_cache()
    logger.warning(f"admin: signed {account_id} out of {', '.join(affected)} ({removed} cookie(s) removed)")
    _schedule_restart(wait_for_idle=True)
    return {"id": account_id, "signed_out": affected, "cookies_removed": removed, "restart_required": True}


async def _reset_runtime_session(request: Request, account_id: str, state: Any) -> dict[str, Any]:
    """*Remove* on an account that is only its provider's own profile.

    The wrapper always has that one account, so it cannot be deleted - what
    removing it can mean is signing it out: the profile's contents go, and
    after the restart the row is back signed out, ready for a fresh sign-in.
    Refused while a browser is open on it, like a delete.
    """
    profile_dir = Path(state.client.profile_dir).resolve()
    live = _display(request).current
    if live is not None and not live.finished and Path(live.profile_dir).resolve() == profile_dir:
        raise HTTPException(409, f"A browser is open on {account_id!r}. Finish that session first, then remove it.")
    # Only ever a profile directory under the gateway's data, never a root.
    if len(profile_dir.parts) < 3 or not profile_dir.is_dir():
        raise HTTPException(404, f"No profile {account_id!r}.")
    with contextlib.suppress(Exception):
        await state.client.close()

    def wipe() -> None:
        for child in profile_dir.iterdir():
            if child.is_dir() and not child.is_symlink():
                shutil.rmtree(child)
            else:
                child.unlink()

    await asyncio.to_thread(wipe)
    logger.warning(f"admin: signed out {account_id} by clearing its own profile ({profile_dir})")
    _schedule_restart(wait_for_idle=True)
    return {"id": account_id, "deleted": True, "signed_out": True, "restart_required": True}


class OpenOAuthSession(BaseModel):
    """A browser opened to complete an OAuth consent, not to sign a provider in."""

    url: str = Field(min_length=1, max_length=4000, description="The consent page to open.")
    account: str | None = Field(
        default=None,
        max_length=80,
        pattern=r"^[a-z0-9][a-z0-9-]*$",
        description="The source profile to open it in. Empty opens a fresh, empty one.",
    )
    label: str = Field(default="oauth", max_length=40, description="What to call this session in the UI.")


@router.post("/sessions/oauth", status_code=201)
async def open_oauth_session(request: Request, body: OpenOAuthSession) -> dict[str, Any]:
    """Open a consent page in this container's own Firefox and catch the redirect.

    Google's Antigravity client fixes its redirect at
    `http://localhost:51121/oauth-callback`, so on a deployed lab the redirect
    can be caught on no machine but this one. The browser is the **stock**
    Firefox a `source` target uses, which is the other half of the point:
    Google answers Playwright's build with "this browser or app may not be
    secure" every time, and goes straight through on the ESR beside it.

    Picking an `account` whose profile is already signed in to Google makes
    consent one click — the session is one Google already trusts. This route
    never exchanges the code: it hands the raw URL back for whoever started
    the login (`captured_callback` on the session).
    """
    display = _display(request)
    root = source_root()
    if root is None:
        raise HTTPException(503, "FIREFOX_PROFILE_ROOTS is not set; there is no profile to open.")
    account = body.account or "oauth-signin"
    profile_dir = root / account
    if body.account is not None and not profile_dir.exists():
        raise HTTPException(404, f"No profile {body.account!r} to sign in with.")
    who = read_identity(profile_dir) if profile_dir.exists() else {}
    try:
        session = await display.open(
            provider="oauth",
            account=account,
            email=who.get("googleEmail"),
            target="source",
            profile_dir=profile_dir,
            url=body.url,
            capture_oauth=True,
        )
    except DisplayBusyError as exc:
        raise HTTPException(409, str(exc)) from exc
    except DisplayError as exc:
        raise HTTPException(503, str(exc)) from exc
    return {**session.describe(), "token": session.token, "vnc_path": f"/admin/sessions/{session.id}/vnc"}


@router.get("/sessions/current")
async def current_session(request: Request) -> dict[str, Any]:
    display = _display(request)
    session = display.current
    if session is None or session.finished:
        return {"session": None}
    return {"session": {**session.describe(), "token": session.token, "vnc_path": f"/admin/sessions/{session.id}/vnc"}}


@router.post("/sessions/{session_id}/extend")
async def extend_session(request: Request, session_id: str) -> dict[str, Any]:
    try:
        return _display(request).extend(session_id).describe()
    except KeyError:
        raise HTTPException(404, "No such session.") from None


def _google_accounts_of(profile_dir: Path) -> list[str]:
    """Every Google address the profile's jar holds, asked fresh.

    More than one is the state behind "signing one account in changed the
    others": Firefox keeps one cookie jar per profile, Google's multi-login
    puts several accounts in it, and every wrapper reading `SAPISID` follows
    whichever Google calls default.
    """
    forget_identity(profile_dir, provider="google")
    try:
        cookies = cookies_for(profile_dir / "cookies.sqlite", GOOGLE_DOMAINS)
    except Exception as exc:  # noqa: BLE001 - a jar that cannot be read is not a failed sign-in
        logger.debug(f"admin: could not read {profile_dir}'s cookies: {exc}")
        return []
    found = google_accounts_from_cookies(cookies)
    if found:
        write_identity(profile_dir, googleEmail=found[0], googleCheckedAt=str(int(time.time())))
    return found


class ProbeRequest(BaseModel):
    provider: str
    account: str


@router.post("/sessions/probe")
async def probe_account(request: Request, body: ProbeRequest) -> dict[str, Any]:
    """Try one account, the way the verification pass does — read-only.

    For the lab's nightly check, which walks the accounts one at a time with a
    few minutes between them rather than all at once (docs/flow-accounts.md).
    It never renews a session: a signed-out account is reported, not rotated.
    """
    pools = await _pools(request)
    pool = pools.get(body.provider)
    if pool is None:
        raise HTTPException(status_code=404, detail=f"No {body.provider} wrapper is running")
    state = pool.states.get(body.account)
    if state is None:
        raise HTTPException(status_code=404, detail=f"No {body.provider} account {body.account}")
    account = getattr(state.client, "account", None)
    source = Path(account.cookie_file).parent if account is not None else None
    return await check_account(body.provider, body.account, state, source)


# The longest a probe may take before it is answered for. The API gives up at
# 100 s; a ChatGPT probe on nova (2026-09-28) never answered at all, so the
# phone's Check now was a 502 three minutes after a sign-in that had worked.
PROBE_SECONDS = 75.0
# Providers whose probe opens a browser, and whose login is also readable
# straight off the source jar (`detect_providers`).
JAR_PROVIDERS = ("chatgpt", "qwen", "facebook")
# Providers on one Google login, which Google itself is asked about first
# (`google_session.login_state`): a jar keeps every cookie of a login Google
# has ended, so cookie presence cannot answer for them (nova, 2026-10-18).
GOOGLE_LOGIN_PROVIDERS = ("flow", "gemini", "youtube")
# How long a second check waits for the first before it answers `busy`.
PROBE_WAIT_SECONDS = 20.0


async def check_account(provider: str, account_id: str, state: Any, source: Path | None) -> dict[str, Any]:
    """One account, answered within `PROBE_SECONDS` whatever the browser does.

    ChatGPT and Qwen are read off the source jar first: no login there is a
    signed-out account, said in milliseconds with no browser. With a login,
    the page is opened as the verification pass would; if that does not finish
    in time the answer is `signed_in` — the session is there, the page was not
    seen — never a hang. Flow and Gemini keep their real probe, bounded the
    same way.
    """
    row: dict[str, Any] = {"provider": provider, "account": account_id}
    google: str | None = None
    if provider in GOOGLE_LOGIN_PROVIDERS and source is not None:
        google = await login_state(source / "cookies.sqlite")
        if google == "signed_out":
            state.verdict, state.verdict_at, state.signed_out = "signed_out", time.time(), True
            return {**row, "verdict": "signed_out", "detail": "Google lists this profile's account as signed out — sign in to Google again."}
        if google == "signed_in" and provider == "youtube":
            # Studio opens with the same login; Google vouching for it is the check.
            state.verdict, state.verdict_at, state.signed_out = "signed_in", time.time(), False
            return {**row, "verdict": "signed_in", "detail": "Google lists this profile's account as signed in."}
    if provider in JAR_PROVIDERS and source is not None:
        served = await asyncio.to_thread(detect_providers, source)
        if provider not in served:
            state.verdict, state.verdict_at, state.signed_out = "signed_out", time.time(), True
            return {**row, "verdict": "signed_out", "detail": f"No {PROVIDERS[provider]['label']} login in this profile — sign in again."}
    # One browser probe at a time across the gateway. Each cold probe starts a
    # Firefox; Check now pressed on several accounts — from the dashboard, the
    # phone and the nightly pass at once — stacked them in a 4 GiB container.
    try:
        await asyncio.wait_for(probe_gate().acquire(), PROBE_WAIT_SECONDS)
    except TimeoutError:
        return {**row, "verdict": "busy", "detail": "Another account is being checked — try again in a minute."}
    try:
        if not await _room_for_a_browser():
            return {**row, "verdict": "busy", "detail": "The gateway is short of memory — try again when a render has finished."}
        return await _bounded_probe(provider, account_id, state, source, row, google=google)
    finally:
        probe_gate().release()


async def _room_for_a_browser() -> bool:
    """Whether a probe may start a browser: under pressure, close idle ones first."""
    ratio = await asyncio.to_thread(memory_ratio)
    limit = pressure_ratio()
    if ratio is None or limit <= 0 or ratio < limit:
        return True
    await reap(ratio=ratio)
    after = await asyncio.to_thread(memory_ratio)
    return after is None or after < limit


async def _bounded_probe(
    provider: str, account_id: str, state: Any, source: Path | None, row: dict[str, Any], *, google: str | None = None
) -> dict[str, Any]:
    try:
        async with asyncio.timeout(PROBE_SECONDS):
            return await VerifyPass([])._probe(provider, account_id, state)
    except TimeoutError:
        if google == "signed_in":
            # A cold browser outlasted the probe, but Google vouches for the
            # login: not a strike (five Flow accounts went red on three such
            # timeouts, 2026-10-17).
            state.verdict, state.verdict_at, state.signed_out = "signed_in", time.time(), False
            return {
                **row,
                "verdict": "signed_in",
                "detail": f"Google lists the account as signed in; the page check did not finish in {PROBE_SECONDS:.0f} s.",
            }
        if provider in JAR_PROVIDERS and source is not None:
            state.verdict, state.verdict_at, state.signed_out = "signed_in", time.time(), False
            return {
                **row,
                "verdict": "signed_in",
                "detail": f"Signed in (the session is saved); the page check did not finish in {PROBE_SECONDS:.0f} s.",
            }
        return {**row, "verdict": "error", "detail": f"The check did not finish in {PROBE_SECONDS:.0f} s."}


# The verification pass in flight, if any. One at a time, and in memory: it is
# a status read, and a gateway restart is itself the answer changing.
_verify: VerifyPass | None = None


# ── idle (docs/account-recovery.md) ─────────────────────────────────────────


@router.get("/idle")
async def idle(request: Request) -> dict[str, Any]:
    """Whether the gateway may spend a browser on maintenance right now.

    Starts nothing. Idle means no Flow video queued or rendering, no browser
    serving a request, no person's display session open, no probe running, and
    memory under the pressure line. The lab's automatic re-checks run only
    then, so they never compete with a render for the 4 GiB container.
    """
    reasons: list[str] = []
    flow: dict[str, Any] = {"queued": 0, "rendering": []}
    runtime = request.app.state.services.get("flow")
    jobs = getattr(getattr(getattr(runtime, "app", None), "state", None), "video_jobs", None)
    if jobs is not None:
        summary = jobs.summary()
        flow = {"queued": summary["queued"], "rendering": summary["rendering"]}
        if summary["queued"]:
            reasons.append(f"{summary['queued']} Flow video(s) queued")
        if summary["rendering"]:
            reasons.append(f"{len(summary['rendering'])} Flow video(s) rendering")
    busy = busy_browsers()
    if busy:
        reasons.append(f"browser busy: {', '.join(busy)}")
    display = _display(request)
    display_open = bool(display.current and not display.current.finished)
    if display_open:
        reasons.append("a sign-in display is open")
    probe_free = not probe_gate().locked()
    if not probe_free:
        reasons.append("an account check is running")
    ratio = await asyncio.to_thread(memory_ratio)
    limit = pressure_ratio()
    if ratio is not None and limit > 0 and ratio >= limit:
        reasons.append(f"memory at {ratio:.0%}")
    return {
        "idle": not reasons,
        "reasons": reasons,
        "flow": flow,
        "busy_browsers": busy,
        "display_open": display_open,
        "probe_free": probe_free,
        "memory_ratio": ratio,
    }


@router.post("/sessions/verify", status_code=202)
async def start_verify(request: Request) -> dict[str, Any]:
    """Actually try every account, and report as each one answers.

    The roster is a cached read — every client's `state()` is documented
    "without doing any work" — so it called nineteen Gemini accounts ready while
    fifteen carried "cookies have expired", and called fourteen Flow accounts
    signed-out when they were missing a project. This is the read that costs a
    page load and can therefore be believed.

    Minutes, not seconds, so it answers `202` with an id to poll: a response
    idle for 100 s behind Cloudflare is a 524. A pass already running is
    returned as it is rather than started twice — two probes on one profile is
    a browser lock, not two answers.
    """
    global _verify
    if _verify is not None and _verify.finished_at is None:
        return _verify.describe()
    pool_map = await _pools(request)
    _verify = VerifyPass(targets_of(pool_map))
    _verify.start()
    logger.info(f"admin: verifying {_verify.total} account(s) as pass {_verify.id}")
    return _verify.describe()


@router.get("/sessions/verify/{pass_id}")
async def read_verify(pass_id: str) -> dict[str, Any]:
    """How far the pass has got, and what it found."""
    if _verify is None or (pass_id != _verify.id and pass_id != "current"):
        raise HTTPException(404, f"No verification pass {pass_id!r}. Start one with POST /admin/sessions/verify.")
    return _verify.describe()


@router.delete("/sessions/verify/{pass_id}")
async def stop_verify(pass_id: str) -> dict[str, Any]:
    """Stop a pass part-way. What it already found stays on the accounts."""
    if _verify is None or (pass_id != _verify.id and pass_id != "current"):
        raise HTTPException(404, f"No verification pass {pass_id!r}.")
    _verify.cancel()
    return _verify.describe()


# How long `finish` waits for a signed-in profile's state to become true.
# Gemini's `note_source_changed` schedules its re-read as a task rather than
# awaiting it, so without this the dashboard's refetch races that task and the
# row it draws is the state of the session that was just replaced.
SETTLE_SECONDS = 12.0


async def _settle_source(pools: dict[str, Any], profile_dir: Path) -> None:
    """Wait, briefly, for the accounts on `profile_dir` to re-read their session.

    Only the providers that can do it without a browser — Gemini is plain HTTP
    on the cookie jar, so this is a second or two. Flow, ChatGPT and Qwen are
    corrected by their synchronous `note_source_changed` hooks and need no wait;
    launching a browser per account here would make Finish take minutes.

    Bounded and never fatal: a profile that cannot be read is a real answer for
    the roster to report, not a reason to fail closing a browser.
    """
    waits = []
    for slug in GOOGLE_PROVIDERS:
        pool = pools.get(slug)
        if pool is None:
            continue
        for state in pool.states.values():
            account = getattr(state.client, "account", None)
            if account is None or Path(account.cookie_file).parent != profile_dir:
                continue
            settle = getattr(state.client, "settle", None)
            if settle is not None:
                waits.append(settle())
    if not waits:
        return
    try:
        async with asyncio.timeout(SETTLE_SECONDS):
            await asyncio.gather(*waits, return_exceptions=True)
    except TimeoutError:
        logger.info(f"admin: {profile_dir.name} did not settle within {SETTLE_SECONDS:.0f}s; the roster will catch up")


@router.post("/sessions/{session_id}/finish")
async def finish_session(request: Request, session_id: str) -> dict[str, Any]:
    """Close the browser and report what the profile now holds."""
    display = _display(request)
    try:
        session = await display.finish(session_id)
    except KeyError:
        # The id does not match what is open. There is only ever one display,
        # so the operator's intent is unambiguous: close what is actually
        # there. Reporting success while a browser kept running is what made
        # "Finish does not close it" true - and then every later open a 409,
        # with the right id already discarded by the page.
        live = display.current
        if live is not None and not live.finished:
            logger.info(f"admin: finish asked for {session_id}, closing the session that is open ({live.id})")
            session = await display._close(live)
        else:
            # Already finished - by a second press, the reaper, or the browser
            # being closed by hand. The operator wanted it gone and it is gone;
            # that is a 200, not an error to read.
            return {"id": session_id, "finished": True, "signed_in": None, "providers": [], "restart_required": False}
    verdict: dict[str, Any] = {**session.describe(), "finished": True}
    if session.provider == "oauth":
        # Nothing was signed into a provider here; the consent is the result,
        # and the caller has already read it off `captured_callback`.
        verdict["signed_in"] = None
        verdict["providers"] = []
        verdict["restart_required"] = False
    elif session.target == "source":
        served = await asyncio.to_thread(detect_providers, session.profile_dir)
        # Who is *actually* in the jar now. The cached address is written at
        # import and never re-read, so a profile that changed hands went on
        # advertising the old one — that is the "I signed in and it changed
        # the others" report, seen from the label's side.
        verdict["google_accounts"] = await asyncio.to_thread(_google_accounts_of, session.profile_dir)
        wanted = GOOGLE_PROVIDERS if session.provider in GOOGLE_PROVIDERS else (session.provider,)
        verdict["signed_in"] = any(slug in served for slug in wanted)
        if session.provider in GOOGLE_PROVIDERS:
            # Google's own answer, not the jar's: a signed-out profile keeps
            # every cookie, so "Saved" was said of logins Google had ended
            # (nova, 2026-10-18). None — Google could not be asked — keeps
            # the jar's word.
            google = await login_state(session.profile_dir / "cookies.sqlite")
            if google is not None:
                verdict["signed_in"] = google == "signed_in"
                if google == "signed_out":
                    served = tuple(slug for slug in served if slug not in GOOGLE_PROVIDERS)
        verdict["providers"] = list(served)
        pools = await _pools(request)
        # `display.finish` above has already run `on_close`, which told every
        # pool the source changed. Gemini's telling is asynchronous, so wait
        # for it here: the dashboard refetches the roster the moment this
        # answers, and a row that still says "signed out" after a successful
        # sign-in is the whole complaint.
        clear_installed_cache()
        await _settle_source(pools, session.profile_dir)
        # A profile signed into for the first time is an account no pool has
        # loaded. It joins its pools live; only a pool that cannot take it
        # that way restarts the gateway — and then only once nothing renders.
        verdict["restart_required"] = _adopt_new_accounts(
            pools, [slug for slug in served if slug in pools], session.account
        )
        if verdict["restart_required"]:
            _schedule_restart(wait_for_idle=True)
    else:
        verdict["signed_in"] = None
        verdict["restart_required"] = False
    return verdict


# ── the VNC bridge ───────────────────────────────────────────────────────────


def _ws_key_ok(websocket: WebSocket) -> bool:
    expected = websocket.app.state.gateway_settings.wrapper_api_key
    if not expected:
        return True
    offered = websocket.headers.get("x-api-key") or websocket.query_params.get("api_key")
    authorization = websocket.headers.get("authorization", "")
    if authorization.lower().startswith("bearer "):
        offered = authorization[7:].strip()
    return bool(offered) and secrets.compare_digest(offered, expected)


@ws_router.websocket("/sessions/{session_id}/vnc")
async def vnc(websocket: WebSocket, session_id: str, token: str = Query(...)) -> None:
    """Pipe the noVNC client straight to the display's VNC socket. Binary
    frames both ways; the API key and the session token together open it."""
    display = _display(websocket)
    try:
        if not _ws_key_ok(websocket):
            raise PermissionError(session_id)
        session = display.get(session_id, token=token)
    except (KeyError, PermissionError):
        await websocket.close(code=4403)
        return
    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", display.vnc_port)
    except OSError:
        await websocket.close(code=4503)
        return
    await websocket.accept(subprotocol="binary" if "binary" in websocket.headers.get("sec-websocket-protocol", "") else None)
    session.viewers += 1

    async def to_vnc() -> None:
        try:
            while True:
                data = await websocket.receive_bytes()
                writer.write(data)
                await writer.drain()
        except (WebSocketDisconnect, RuntimeError):
            pass

    async def to_browser() -> None:
        try:
            while True:
                data = await reader.read(65536)
                if not data:
                    break
                await websocket.send_bytes(data)
        except (WebSocketDisconnect, RuntimeError):
            pass

    tasks = [asyncio.create_task(to_vnc()), asyncio.create_task(to_browser())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        writer.close()
        session.viewers = max(0, session.viewers - 1)
        try:
            await websocket.close()
        except (RuntimeError, WebSocketDisconnect):
            # The browser already went away (1006); nothing to close.
            pass
