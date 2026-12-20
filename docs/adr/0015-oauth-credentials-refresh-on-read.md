# 15. OAuth credentials refresh on read

**Status:** Accepted · 2026-08-28

## Context

Every credential type that shipped before this was a bundle of static fields: a
Groq key, an SMTP password, a Serper API key. Paste it once, and it
works until someone rotates it.

YouTube is not like that, and neither are Instagram or TikTok. None of them
issues a long-lived API key at all. The only way in is an authorization-code
flow: a redirect to a consent screen, a one-time code, a refresh token, and an
access token that expires in about an hour.

An hour is the number that decides the design. The whole point of this platform
is workflows that run on a schedule, unattended. A credential that works when an
operator configures it and stops working before the first overnight run is not a
credential, and "log in again each morning" is not a lab.

## Decision

**A credential is renewed inside the vault, at the moment it is read.**

`CredentialVault.resolve` — the same call a tool already makes through
`ctx.credentials.get` — checks whether the type is `auth: 'oauth2'` and whether
its access token is within a two-minute skew of expiring. If so it exchanges the
refresh token, re-seals the row, and returns the fresh values.

Three consequences follow, and they are the reasons:

**Tools do not learn that OAuth exists.** A node asks for a credential and
receives one that works, exactly as it does for an API key. `youtube.publish`
contains no token handling, no expiry check and no retry-on-401, because there
is nothing for it to contain. Had the refresh lived in the node, every future
node reaching an OAuth provider would have needed its own copy of it, and the
fourth one would have got it subtly wrong.

**No schema migration.** `accessToken` and `refreshToken` are sealed fields like
any other; `expiresAt`, `scope` and `connectedAt` are non-secret metadata. The
envelope was built field-agnostic, and this is the payoff — the `Credential`
table is untouched.

**Existing types are untouched.** `auth` defaults to `'fields'`, so all six
credential types that predate this behave identically, and a vault built without
an HTTP client — the rotation script, the tests — still reads every credential.

## Concurrent refreshes are tolerated, not locked

Two workers resolving the same credential at once will both exchange, and both
will succeed: providers keep a refresh token valid across concurrent exchanges,
and the loser's write is overwritten by an equally valid token.

The alternative is a distributed lock on the hot path of every node run — real
machinery, a new failure mode, and a held lock whenever a worker dies mid-refresh
— to avoid one redundant HTTPS request. That is the wrong trade.

## `invalid_grant` is permanent

A revoked grant, an expired refresh token, or one rotated away all answer
`invalid_grant`. No retry fixes any of them; only a person pressing **Reconnect**
does. So it becomes a `ToolPermanentError` with that as its remediation, rather
than burning three attempts and three resource reservations to arrive at the
same message.

Everything else — a 429, a 5xx from the token endpoint — stays transient.

## Two things that look like details and are not

**`access_type=offline` and `prompt=consent`.** Without the first, Google issues
no refresh token and the credential dies in an hour. Without the second,
*reconnecting* returns an access token and no refresh token, so pressing the
button appears to repair a broken credential and does not — it fails again an
hour later. Both are on the credential type, and the connect flow refuses a
token response with no refresh token rather than storing one that is already
doomed.

**A managed field is not rendered.** `accessToken` and `refreshToken` are marked
`managed`, and the settings form draws no input for them. An empty text box
beside "Refresh token" invites someone to paste one in, and the next renewal
would silently overwrite it.

## Alternatives considered

**Paste a refresh token obtained out-of-band.** Considerably less work: no
callback route, no redirect URI, no state nonce. Rejected because obtaining one
means walking a person through the Google OAuth playground once per account, and
because the resulting credential is indistinguishable from a working one until
it is not.

**A separate `OAuthCredential` table.** Rejected for the reason ADR 0011 gives
for keeping the catalogue in code: it would be a second place a provider's
fields are described, and it would drift.

## Consequences

- The API grows two routes and a `state` nonce in Redis, redeemed with `GETDEL`
  so two callbacks racing cannot both succeed.
- The lab needs a redirect URI the operator's browser can reach. It is derived
  from `BETTER_AUTH_URL` and displayed in the settings dialog, because a value
  copied out of a doc page is wrong the first time someone changes a port.
- The vault now makes outbound requests, through the same guarded client
  everything else uses.
