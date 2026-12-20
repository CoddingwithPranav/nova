# 25. OAuth token styles: refresh, Instagram, Facebook

Status: accepted

## Context

The OAuth flow was written for Google: a refresh token is required at connect,
renewal is `grant_type=refresh_token`, and the client id is `client_id`. None of
Instagram, Facebook or TikTok fits all three.

- **Instagram** (Instagram Login) issues no refresh token. The code buys a
  one-hour token; a separate `GET /access_token?grant_type=ig_exchange_token`
  turns it into a 60-day one, which renews by presenting *itself* to
  `refresh_access_token` — and only while still valid.
- **Facebook** issues a short user token, exchanged with `fb_exchange_token`
  for a 60-day one. What publishes is a **Page token**, read from
  `/me/accounts` with the long-lived user token, and such a Page token does
  not expire. There is nothing to refresh.
- **TikTok** is standard refresh, but calls the client id `client_key` and
  joins scopes with commas.

## Decision

`OAuthSpec` gains `tokenStyle: 'refresh' | 'instagram' | 'facebook'`,
`clientIdParam`, `scopeSeparator`, `longLivedUrl`, `refreshUrl` and
`refreshSkewMs`. `exchangeCode` and `refreshTokens` switch on the style and
stay I/O-free behind `TokenHttp`. The vault skips renewal for `facebook` and
renews an `instagram` token a week early, because a lapsed one cannot be
renewed at all. `OAuthService.complete` requires a refresh token only for the
`refresh` style.

At connect the account's **identity** is read — channel, handle, avatar, Pages
— and stored in the credential's metadata (never in its secrets, except the
Page tokens, which are sealed). The node's account picker shows it, the
Performance page labels posts with it, and a personal Instagram account or a
Facebook login with no Pages is refused with the fix while the operator is
still looking.

"Connect another account" copies the app id and secret server-side into a new
credential and starts its consent; the credential is named after whoever
signs in.

## Consequences

- `google-youtube` asks `prompt=consent select_account`, Instagram
  `force_reauth`, TikTok `disable_auto_auth` — otherwise the provider silently
  reuses the browser's session and a second account cannot be connected.
- The worker's vault now has an HTTP client. Without one no token ever renewed
  in the worker, and any publish an hour after connecting was a 401.
