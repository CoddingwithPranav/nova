"""Which Google (or ChatGPT) account a profile is signed in as, without a browser.

An account's id is its Firefox profile directory's name - stable, but it says
nothing to a person. Flow used to learn the email off the page after a browser
start, and nobody else ever did. Two cheap HTTP calls answer it from the
profile's cookies alone:

- `accounts.google.com/ListAccounts` - the endpoint Chrome uses to list the
  signed-in Google accounts; one 244-byte POST with the profile's google.com
  cookies. Verified against a real profile on 2026-09-19.
- `chatgpt.com/api/auth/session` - the NextAuth session, whose `user.email` is
  the ChatGPT account.

The answer is written beside the profile as `identity.json`, so it is read
once per profile, not once per boot. The exporter on a desktop makes the same
Google call and ships the result in the bundle manifest, so an imported
account has its email before any browser has run for it.
"""

from __future__ import annotations

import json
import re
import time
from pathlib import Path
from typing import Sequence

import httpx
from gemini_webapi import logger

IDENTITY_NAME = "identity.json"
LIST_ACCOUNTS_URL = "https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard"
CHATGPT_SESSION_URL = "https://chatgpt.com/api/auth/session"
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:153.0) Gecko/20100101 Firefox/153.0"
EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
TIMEOUT = 10.0
# A profile whose lookup failed is asked again after this, not on every boot.
RETRY_AFTER_SECONDS = 6 * 60 * 60


def read_identity(profile_dir: Path) -> dict[str, str]:
    try:
        data = json.loads((profile_dir / IDENTITY_NAME).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def write_identity(profile_dir: Path, **fields: str | None) -> None:
    """Merge the given fields into `identity.json`; None values are left alone."""
    current = read_identity(profile_dir)
    current.update({key: value for key, value in fields.items() if value is not None})
    current["checkedAt"] = str(int(time.time()))
    target = profile_dir / IDENTITY_NAME
    tmp = target.with_suffix(".tmp")
    try:
        profile_dir.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(current), encoding="utf-8")
        tmp.replace(target)
    except OSError as exc:
        logger.debug(f"Could not write {target}: {exc}")


def _jar(cookies: Sequence[dict[str, str | bool]]) -> str:
    return "; ".join(f"{cookie['name']}={cookie['value']}" for cookie in cookies)


def google_accounts_from_cookies(
    cookies: Sequence[dict[str, str | bool]], *, timeout: float = TIMEOUT
) -> list[str]:
    """**Every** Google address signed into this jar, in Google's own order.

    `ListAccounts` lists them all, and a Firefox profile can hold several at
    once — Google's multi-login. That is the state behind "I signed one
    account in and it changed the others": the jar really does serve whichever
    Google treats as default, and every wrapper reading `SAPISID` from it
    follows. Taking `found[0]` and calling it *the* account hid exactly that.
    """
    if not cookies:
        return []
    try:
        response = httpx.post(
            LIST_ACCOUNTS_URL,
            headers={"Cookie": _jar(cookies), "User-Agent": USER_AGENT},
            content=b"",
            timeout=timeout,
        )
    except httpx.HTTPError as exc:
        logger.debug(f"ListAccounts did not answer: {exc}")
        return []
    if response.status_code != 200:
        return []
    seen: list[str] = []
    for email in EMAIL.findall(response.text):
        if email not in seen:
            seen.append(email)
    return seen


def google_email_from_cookies(cookies: Sequence[dict[str, str | bool]], *, timeout: float = TIMEOUT) -> str | None:
    """The first Google address in the jar — the one Google serves by default."""
    found = google_accounts_from_cookies(cookies, timeout=timeout)
    return found[0] if found else None


def chatgpt_email_from_cookies(cookies: Sequence[dict[str, str | bool]], *, timeout: float = TIMEOUT) -> str | None:
    """The ChatGPT account's address, from the NextAuth session cookies."""
    if not cookies:
        return None
    try:
        response = httpx.get(
            CHATGPT_SESSION_URL,
            headers={"Cookie": _jar(cookies), "User-Agent": USER_AGENT, "Accept": "application/json"},
            timeout=timeout,
        )
        body = response.json() if response.status_code == 200 else {}
    except (httpx.HTTPError, ValueError) as exc:
        logger.debug(f"ChatGPT session did not answer: {exc}")
        return None
    user = body.get("user") if isinstance(body, dict) else None
    email = user.get("email") if isinstance(user, dict) else None
    return email if isinstance(email, str) and EMAIL.fullmatch(email) else None


def clear_identity_fields(profile_dir: Path, *keys: str) -> None:
    """Remove fields from `identity.json`.

    `write_identity` merges and skips `None`, so it has no way to say "drop
    this" — which is why a cached address could never be invalidated and a
    label could never be cleared.
    """
    current = read_identity(profile_dir)
    for key in keys:
        current.pop(key, None)
    target = profile_dir / IDENTITY_NAME
    tmp = target.with_suffix(".tmp")
    try:
        profile_dir.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(current), encoding="utf-8")
        tmp.replace(target)
    except OSError as exc:
        logger.debug(f"Could not clear {target}: {exc}")


def forget_identity(profile_dir: Path, *, provider: str = "google") -> None:
    """Drop the cached address so the next read asks Google again.

    A profile that has just been signed into may hold a different account than
    the one it advertised, and `resolve_email` returns a cached address for
    ever. Nothing called this before, which is why a row could say
    `account-a` over a jar that had become `account-b`.
    """
    clear_identity_fields(profile_dir, f"{provider}Email", f"{provider}CheckedAt")


def resolve_email(
    profile_dir: Path,
    *,
    provider: str,
    cookies: Sequence[dict[str, str | bool]],
    lookup=None,
) -> str | None:
    """The cached email for this profile, or one lookup that is then cached.

    `provider` is `google` or `chatgpt`; each is cached under its own key,
    since one Firefox profile can hold both logins.
    """
    key = f"{provider}Email"
    cached = read_identity(profile_dir)
    if cached.get(key):
        return str(cached[key])
    checked = cached.get(f"{provider}CheckedAt")
    if checked and time.time() - float(checked) < RETRY_AFTER_SECONDS:
        return None
    fetch = lookup or (google_email_from_cookies if provider == "google" else chatgpt_email_from_cookies)
    email = fetch(cookies)
    write_identity(profile_dir, **{key: email, f"{provider}CheckedAt": str(int(time.time()))})
    return email
