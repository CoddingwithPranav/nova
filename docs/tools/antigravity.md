# Antigravity

Three nodes on a signed-in Google Antigravity account, and the workspace they
share. The transport is `packages/antigravity`, in this process — the one
provider that needs no separate server (ADR 0032).

> An unofficial client for a private Google API. Google may change it, block
> it, or restrict the account. Every account you connect is your own.

## The credential

**Google Antigravity** (`antigravity`), one row per account. It is `auth:
'external'`: the Integrations card links to the Antigravity page, where
**Connect Google** runs the consent. Every field is written by that flow —
the refresh token sealed, the email and the projects Google resolved in the
clear.

Two switches, and they are not the same:

- `enabled` in the row's metadata is *structural* — off, and nothing uses the
  account.
- `poolSlots` is *operational* — zero keeps it out of node scheduling while
  the chat page can still ask it a question. Leave it at 1 otherwise: two
  generations at once on one Google account is the thing this rations.

**Test** reads the account's quota. It is the only check that means anything:
*OAuth success is not model access.* An account can refresh a token and
resolve a project and still be refused at generation. A 403 is entitlement
(use another account); a 401 is a lapsed session (reconnect).

### Connecting on a deployed lab

Google's OAuth client fixes the redirect at `http://localhost:51121/oauth-callback`,
which only a browser on the API's machine can reach. Locally
(`ANTIGRAVITY_LOCAL_CALLBACK=true`) the API listens there and the page polls.
On nova the page shows the authorization URL and takes the redirected URL
back by hand — the address bar will show `localhost:51121/…` and the page
itself will not load; that is expected. Both routes end at the same server
method, matched by `state`.

## `antigravity.chat`

| Input | |
|---|---|
| `prompt` | The task, or any upstream output — an object is rendered as text |
| `system` | A real system instruction, not prepended |
| `model` | From the client library's registry. Empty means the account default |
| `reasoningEffort` | `low` / `medium` / `high` — Fast, Balanced, Deep. Only on a model that advertises it; the transport refuses one it does not, rather than running at another |
| `webSearch` | Google's own grounding. Cannot be combined with tools |
| `images` | Pictures under 8 MB each, sent inline |
| `credentialId` | The account, or any pooled one when empty |

Output: `text`, `model` (what actually answered), `accountId`, `thoughts`
(the reasoning, when the effort asked for it), `finishReason`.

`resources: { pool: 'antigravity' }`, no lane — a Gemini turn and a Claude
turn on one account share the session. `idempotent: false`: a second attempt
is a second question asked of a personal quota.

## `antigravity.quota`

A pre-flight gate. Reads the account's quota, reports the tightest bucket,
and fails the run when `minimumRemaining` is set and not met. Takes **no
pool slot**, so it runs when every account is busy — it is what says whether
waiting is worth it.

## `video.scene`

The Antigravity studio's scene render, as an ordinary Job. Up to eight
title/body scenes, each with an accent colour and a duration; three frames
(`1280x720`, `720x1280`, `1080x1080`); sixty seconds total. `fps` is not an
input — it is fixed at 30. Renders through Remotion from one trusted
composition in `tools/scene-video/remotion/`; the schema strips anything it
was not asked for, so no caller can hand Remotion a component name or code.

Uses the lab's own Chromium (`BROWSER_EXECUTABLE_PATH`). Left to itself,
Remotion downloads a Chrome Headless Shell on first render; the executable
is passed explicitly so a missing one is a clear failure.

## Failure classification

| From Google | Verdict |
|---|---|
| 429 with `Retry-After` | Transient, `RATE_LIMITED`, waits the header's time. The cooldown is written to the row, so the API and the worker agree |
| 401 on refresh | Transient, `SIGNED_OUT` — parked until the account answers, alerted |
| 403 on quota | Permanent: the account is not entitled. Reconnecting will not help |
| Timeout | **Permanent.** The generation may have been spent; a retry that finds out spends another |
| Every endpoint unreachable | Transient, `UPSTREAM_DOWN` — nothing was submitted |
| `SAFETY` / `RECITATION` / `PROHIBITED_CONTENT` | Permanent, `CONTENT_REFUSED`. The prompt's fault, on every account |

The lab **never walks to another account** on any of these — a request in
flight stays where it is. A 429 is the one failure whose *next attempt* moves:
the account is benched on its row for as long as Google asked, admission stops
offering it, and the retry is assigned another account. With every account
cooling the job parks until one recovers instead of spending its attempts
(ADR 0032, amended). Add another account from the Antigravity page — it joins
the pool immediately.

## The workspace

**Antigravity** in the nav. Conversations are Postgres rows
(`antigravity_conversation`, `antigravity_message`); each is pinned to an
account and a model once its first message is sent, and outlives the account
if that is removed. Turns stream from the API — the one execution in the lab
that is not a Job, because a person watching needs the tokens as they arrive.

- The gauge shows readiness and the tightest quota bucket per account, and
  recommends an account only for a *new* chat.
- The wrench holds OpenAI-style function declarations, in this browser. If
  the model calls one the chat pauses and you paste the result. Nothing
  executes it.
- The film opens the scene studio, which submits `video.scene`.
- The key shows the base URL and account ids for the `/v1` surface. Keys come
  from Settings → API keys.

## `/v1` — the OpenAI-compatible surface

`GET /v1/models`, `POST /v1/chat/completions` (JSON or `stream: true`),
`GET /v1/quota`, `GET /v1/accounts`. Any OpenAI SDK can point at it with a
lab API key as the bearer; in production the base URL is
`https://<host>/api/v1`. `x-antigravity-account-id` picks an account and is
echoed back. `reasoning_effort` and `web_search` are accepted;
`web_search` with `tools` is refused as `invalid_tool_combination`.

## Environment

```
ANTIGRAVITY_LOCAL_CALLBACK=true   # open the 127.0.0.1:51121 listener (false on a deployed lab)
ANTIGRAVITY_CALLBACK_PORT=51121   # fixed by Google's OAuth client; do not change
ANTIGRAVITY_WATCH_ENABLED=true    # release jobs parked on an outage once an account answers
```
