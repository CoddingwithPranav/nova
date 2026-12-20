"""What signs a request: a stored account, or a token the caller brought.

The home lab keeps Antigravity accounts in its own vault and sends an access
token per call (`x-antigravity-access-token`, optionally with the packed refresh
token so the gateway can renew it itself). Swagger and standalone callers use a
stored account (`x-antigravity-account-id`, or the default). Both become one
`Credential` whose `key` names the per-account queue, cooldown and caches.
"""

import hashlib
from dataclasses import dataclass

from fastapi import Request

from .accounts import AccountStore
from .errors import NoCredentialError, NotFoundError

ACCOUNT_HEADER = "x-antigravity-account-id"
ACCESS_TOKEN_HEADER = "x-antigravity-access-token"
REFRESH_TOKEN_HEADER = "x-antigravity-refresh-token"
# An access token that arrives with no expiry is trusted for this long before
# the gateway insists on a refresh token or a fresh one.
ASSUMED_TOKEN_LIFETIME = 50 * 60


@dataclass(frozen=True)
class Credential:
    key: str
    # Set when the credential is a stored account; None for caller tokens.
    account_id: str | None
    access: str | None = None
    access_expires: float | None = None
    # Packed `refresh|projectId|managedProjectId`; None when the caller only
    # brought an access token.
    refresh: str | None = None

    @property
    def stored(self) -> bool:
        return self.account_id is not None


def token_key(token: str) -> str:
    return "tok_" + hashlib.sha256(token.encode()).hexdigest()[:16]


def credential_for(request: Request, accounts: AccountStore, *, now: float) -> Credential:
    access = (request.headers.get(ACCESS_TOKEN_HEADER) or "").strip()
    refresh = (request.headers.get(REFRESH_TOKEN_HEADER) or "").strip()
    if access or refresh:
        key = token_key(refresh.split("|", 1)[0] if refresh else access)
        return Credential(
            key=key,
            account_id=None,
            access=access or None,
            access_expires=(now + ASSUMED_TOKEN_LIFETIME) if access else None,
            refresh=refresh or None,
        )
    account_id = (request.headers.get(ACCOUNT_HEADER) or "").strip() or None
    try:
        account = accounts.get_selected(account_id)
    except NotFoundError as exc:
        if account_id:
            raise
        raise NoCredentialError(
            "No Antigravity account is connected. Sign in with POST /auth/login, or send "
            f"an access token in the {ACCESS_TOKEN_HEADER} header."
        ) from exc
    return Credential(key=account.id, account_id=account.id, refresh=account.packed_refresh())


__all__ = [
    "ACCESS_TOKEN_HEADER", "ACCOUNT_HEADER", "REFRESH_TOKEN_HEADER", "Credential",
    "credential_for", "token_key",
]
