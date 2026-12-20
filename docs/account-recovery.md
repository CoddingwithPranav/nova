# Automatic account checks

Every gateway account wears one light, on the phone's Accounts screen and
from the shared status the dashboard reads (`GET /gateway/account-status`):

| Light | Means | Who acts |
|---|---|---|
| **Green** | Works — ready, busy, or cooling down on its own | Nobody |
| **Yellow** | The lab is on it: re-checking a "would not load" or an unconfirmed sign-out, or waiting out a Flow bench | The lab |
| **Red** | Needs you: a re-check confirmed it signed out or without a Flow project, the re-checks ran out, or Auto is off | You |

Only red counts as "needs attention" (the Review chip, the Overview line).

## What the lab does by itself

The worker's scheduler leader runs `account-recovery.ts` every minute:

1. Reads each gateway's roster, Flow budget and the recorded checks — no browser.
2. Settles every account that works again (so its next problem starts a fresh count).
3. Puts a flagged Flow account in `waiting` until its bench lifts. **It is never
   probed**: work sent to a flagged account deepens the flag.
4. Picks the one due account tried longest ago and, only if
   `GET /admin/idle` says the gateway is free (nothing queued or rendering, no
   busy browser, no sign-in display, no probe, memory fine), re-checks it with
   the read-only probe Check now uses (`POST /admin/sessions/probe`).
5. Records the verdict as an `AccountCheck` and moves the `AccountRecovery` row:

| Verdict | Result |
|---|---|
| `ok`, `signed_in` | green, count reset |
| `signed_out`, `no_project` | red at once, one push to the phone |
| `page`, `error`, anything else | re-checked after 15, 60, 240 min; red after 3 |
| `busy`, `unverified`, a timed-out check, the gateway not answering | not counted; tried again in two minutes (`isInconclusiveCheck`) |

A check that learnt nothing is never a strike and never recorded as the
account's latest answer: a cold Flow browser outlasting the 75 s probe, and a
gateway restart's `ENOTFOUND gateway`, once put five working Flow accounts at
red while Flow rendered on all of them (2026-10-17).

A `running` row older than ten minutes was left by a restart and is picked up again.

## What decides a row (2026-10-18)

- **The newest evidence wins.** The gateway stamps every complaint it holds
  (`detail_at`, `core/stamped.py`); a passing check made after it outranks it
  however old the check. Before, only a check under 15 minutes old did, so a
  stale "UNAUTHENTICATED" flipped rows back to signed out a quarter-hour
  after every sign-in.
- **Work that succeeded is a passing check.** `ok_at` on the roster — a Flow
  render finished, Gemini's session came up — counts as one, so a working
  account stays green with no probe.
- **Google decides a Google login.** Every Google probe asks Google's
  `ListAccounts` first (`google_session.login_state`); a jar it lists as
  signed out is signed out, however complete. The live watch's "Working
  again." (the cached roster) never verifies a row, and never brings a
  signed-out Google row back.
- **A Google login is one thing.** Flow, Gemini and YouTube on one profile
  share a verdict (`shareGoogleLogin`): a passing check on any verifies the
  others, and a Gemini refusal while Flow works is *cooling* ("the gateway is
  refreshing Gemini's own token"), never *Sign in*. Only Flow's own signed-out
  verdict means the login is gone.
- **A browser that never started is "not checked"**, never "not ready".
- **A sign-in proves what was opened**: Finish records the provider signed in
  (the whole Google family for a Google one), not every provider in the jar
  (`signedInProviders`).
- **The nightly check walks Facebook and TikTok Ads too.** YouTube is proven
  by the Google family.

**Nothing here signs an account in.** A red account is signed in by a person —
Settings → Gateway, or the phone's Sign in / Recover.

## Switches

- **Per provider** (Flow, Gemini, ChatGPT): the `recovery` lab setting's `auto`
  map. Absent means on, validated one entry at a time. Qwen is not checked (one
  session, no per-account probe) — a signed-out Qwen is red at once.
- **Per account**: `AccountRecovery.auto` — `true`, `false`, or `null` to follow
  the provider. `PATCH /gateway/:cred/accounts/:id/recovery {provider, auto}`;
  the phone's ⋯ menu.
- `maxAttempts` (3) and `backoffMinutes` ([15, 60, 240]) live in the same setting.

## Live updates

Every change — a re-check, Check now, a sign-in's Finish, sign-out, unflag,
remove, a switch — emits `account.status` on the lab's event stream.
`keysToInvalidate` maps it to `gateway`, so the dashboard refreshes through
`/jobs/stream`; the phone's Accounts screen subscribes to the same stream while
it is open and the app is in front, and still polls every minute as a fallback.

The immediate "went bad while working" push now rings only for accounts no
automatic check will look at (`unwatched`); the rest wait for the re-check.

## Where the code is

- Rules (pure, tested): `packages/shared/src/account-recovery.ts`
- Status rows with the light: `packages/shared/src/gateway-accounts.ts`
- Worker loop: `apps/worker/src/account-recovery.ts`
- Idle check: `gateway/src/gateway/admin/routes.py` (`GET /admin/idle`)
- API: `apps/api/src/gateway/gateway.service.ts`
- Phone: `apps/mobile/src/app/accounts.tsx`, `src/hooks/api/accounts.ts`
