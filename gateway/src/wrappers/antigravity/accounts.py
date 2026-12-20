"""Stored Google accounts: one JSON file, 0600, in the wrapper's data dir.

Same schema as the TypeScript server (`antigravity-accounts.json`, version 4)
so an existing store carries over. The public id is a hash of email+addedAt -
stable across token rotation, and never the token itself.
"""

import asyncio
import hashlib
import json
import os
import time
import uuid
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .errors import AccountUnavailableError, NotFoundError
from .oauth import Exchange, parse_refresh

FILE_NAME = "antigravity-accounts.json"


@dataclass
class Account:
    refresh_token: str
    added_at: float
    last_used: float
    enabled: bool = True
    email: str | None = None
    label: str | None = None
    project_id: str | None = None
    managed_project_id: str | None = None
    verification_required: bool = False
    verification_url: str | None = None
    account_ineligible: bool = False
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def id(self) -> str:
        return account_id(self.email, self.added_at)

    def packed_refresh(self) -> str:
        from .oauth import RefreshParts, format_refresh

        return format_refresh(
            RefreshParts(self.refresh_token, self.project_id, self.managed_project_id)
        )

    def to_storage(self) -> dict[str, Any]:
        body = {
            "refreshToken": self.refresh_token,
            "addedAt": int(self.added_at * 1000),
            "lastUsed": int(self.last_used * 1000),
            "enabled": self.enabled,
            **self.extra,
        }
        if self.email:
            body["email"] = self.email
        if self.label:
            body["label"] = self.label
        if self.project_id:
            body["projectId"] = self.project_id
        if self.managed_project_id:
            body["managedProjectId"] = self.managed_project_id
        if self.verification_required:
            body["verificationRequired"] = True
        if self.verification_url:
            body["verificationUrl"] = self.verification_url
        if self.account_ineligible:
            body["accountIneligible"] = True
        return body

    @classmethod
    def from_storage(cls, raw: dict[str, Any]) -> "Account":
        known = {
            "refreshToken", "addedAt", "lastUsed", "enabled", "email", "label", "projectId",
            "managedProjectId", "verificationRequired", "verificationUrl", "accountIneligible",
        }
        return cls(
            refresh_token=raw["refreshToken"],
            added_at=raw.get("addedAt", 0) / 1000,
            last_used=raw.get("lastUsed", 0) / 1000,
            enabled=raw.get("enabled", True),
            email=raw.get("email"),
            label=raw.get("label"),
            project_id=raw.get("projectId"),
            managed_project_id=raw.get("managedProjectId"),
            verification_required=bool(raw.get("verificationRequired")),
            verification_url=raw.get("verificationUrl"),
            account_ineligible=bool(raw.get("accountIneligible")),
            extra={key: value for key, value in raw.items() if key not in known},
        )

    def public(self, *, is_default: bool) -> dict[str, Any]:
        return {
            "id": self.id,
            "email": self.email,
            "label": self.label,
            "enabled": self.enabled,
            "is_default": is_default,
            "added_at": self.added_at,
            "last_used": self.last_used,
            "project_id": self.project_id,
            "managed_project_id": self.managed_project_id,
            "verification_required": self.verification_required,
            "verification_url": self.verification_url,
            "account_ineligible": self.account_ineligible,
        }


def account_id(email: str | None, added_at: float) -> str:
    seed = f"{(email or '').lower()}:{int(added_at * 1000)}"
    return hashlib.sha256(seed.encode()).hexdigest()[:16]


class AccountStore:
    def __init__(self, data_dir: Path, *, now: Callable[[], float] = time.time) -> None:
        self.path = data_dir / FILE_NAME
        self._now = now
        self._lock = asyncio.Lock()
        self._accounts: list[Account] = []
        self._active_index = 0
        self._loaded = False

    # -- persistence ---------------------------------------------------------------

    def _load(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        if not self.path.exists():
            return
        raw = json.loads(self.path.read_text() or "{}")
        self._accounts = [Account.from_storage(item) for item in raw.get("accounts", [])]
        self._active_index = int(raw.get("activeIndex", 0) or 0)

    def _write(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.path.parent, 0o700)
        except OSError:
            pass
        body = {
            "version": 4,
            "accounts": [account.to_storage() for account in self._accounts],
            "activeIndex": min(self._active_index, max(0, len(self._accounts) - 1)),
        }
        temporary = self.path.with_name(f"{self.path.name}.{uuid.uuid4().hex}.tmp")
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(json.dumps(body, indent=2) + "\n")
        os.replace(temporary, self.path)
        os.chmod(self.path, 0o600)

    # -- reads -----------------------------------------------------------------------

    def list(self) -> list[dict[str, Any]]:
        self._load()
        return [
            account.public(is_default=index == self._active_index)
            for index, account in enumerate(self._accounts)
        ]

    def _find(self, account_id_: str) -> tuple[int, Account]:
        self._load()
        for index, account in enumerate(self._accounts):
            if account.id == account_id_:
                return index, account
        raise NotFoundError(f"Unknown account {account_id_!r}")

    def get(self, account_id_: str) -> Account:
        return self._find(account_id_)[1]

    def get_selected(self, account_id_: str | None = None) -> Account:
        """The account a request should use: the named one, else the default.

        Raises `NotFoundError` when there is none at all - the caller turns
        that into a 401 `signed_out`, since nothing can sign the request.
        """
        self._load()
        if account_id_:
            account = self.get(account_id_)
        else:
            if not self._accounts:
                raise NotFoundError("No Antigravity account is connected")
            index = min(self._active_index, len(self._accounts) - 1)
            account = self._accounts[index]
        if not account.enabled:
            raise AccountUnavailableError(f"Account {account.id} is disabled")
        if account.account_ineligible:
            raise AccountUnavailableError(f"Account {account.id} is not eligible for Antigravity")
        if account.verification_required:
            raise AccountUnavailableError(
                f"Account {account.id} needs verification"
                + (f": {account.verification_url}" if account.verification_url else "")
            )
        return account

    def has_accounts(self) -> bool:
        self._load()
        return bool(self._accounts)

    # -- writes -----------------------------------------------------------------------

    async def add_exchange(self, exchange: Exchange) -> str:
        async with self._lock:
            self._load()
            parts = parse_refresh(exchange.refresh)
            now = self._now()
            email = (exchange.email or "").lower() or None
            existing = next(
                (
                    account for account in self._accounts
                    if (email and (account.email or "").lower() == email)
                    or account.refresh_token == parts.refresh_token
                ),
                None,
            )
            if existing is not None:
                existing.refresh_token = parts.refresh_token
                existing.email = exchange.email or existing.email
                existing.label = exchange.label or existing.label
                existing.project_id = parts.project_id or existing.project_id
                existing.managed_project_id = parts.managed_project_id or existing.managed_project_id
                existing.last_used = now
                existing.enabled = True
                existing.verification_required = False
                existing.account_ineligible = False
                account = existing
            else:
                account = Account(
                    refresh_token=parts.refresh_token,
                    added_at=now,
                    last_used=now,
                    email=exchange.email,
                    label=exchange.label,
                    project_id=parts.project_id,
                    managed_project_id=parts.managed_project_id,
                )
                self._accounts.append(account)
                if len(self._accounts) == 1:
                    self._active_index = 0
            self._write()
            return account.id

    async def update(
        self, account_id_: str, *, enabled: bool | None = None, is_default: bool | None = None
    ) -> dict[str, Any]:
        async with self._lock:
            index, account = self._find(account_id_)
            if enabled is not None:
                account.enabled = enabled
            if is_default:
                self._active_index = index
            self._write()
            return account.public(is_default=index == self._active_index)

    async def update_credentials(
        self,
        account_id_: str,
        *,
        refresh_token: str | None = None,
        project_id: str | None = None,
        managed_project_id: str | None = None,
    ) -> None:
        async with self._lock:
            _, account = self._find(account_id_)
            changed = False
            if refresh_token and refresh_token != account.refresh_token:
                account.refresh_token = refresh_token
                changed = True
            if project_id and project_id != account.project_id:
                account.project_id = project_id
                changed = True
            if managed_project_id and managed_project_id != account.managed_project_id:
                account.managed_project_id = managed_project_id
                changed = True
            account.last_used = self._now()
            if changed:
                self._write()

    async def remove(self, account_id_: str) -> None:
        async with self._lock:
            index, _ = self._find(account_id_)
            del self._accounts[index]
            if self._active_index >= len(self._accounts):
                self._active_index = max(0, len(self._accounts) - 1)
            elif index < self._active_index:
                self._active_index -= 1
            self._write()


__all__ = ["Account", "AccountStore", "account_id", "asdict"]
