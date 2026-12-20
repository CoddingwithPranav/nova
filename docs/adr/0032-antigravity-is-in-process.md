# ADR 0032 — Antigravity is in-process, and an account is a pooled credential

**Status:** accepted · 2026-09-18

## Context

The lab acquired a standalone app — the *Upfront Antigravity Server* — that
put an OpenAI-compatible face on Google Antigravity: Gemini 3 and Claude
through Google's private Cloud Code Assist transport, reached with a personal
Google account's OAuth token. It had browser sign-in for several accounts,
per-account quota and cooldown, persistent streaming conversations, guarded
image upload, a human-paste pause for function calls, and a Remotion scene
studio. About 3,650 lines, in Fastify and React, with its own JSON file
stores at `0600`.

The question was where it goes. The lab already has a rule about provider
gateways: **the api-wrapper gateway is a separate server and stays one.**
Flow, Gemini-web, Qwen and ChatGPT have no API; reaching them means driving a
signed-in browser, and a browser session is a thing that cannot be moved. The
lab's side is `ctx.http` and nothing else.

Antigravity is not that. It is plain HTTPS against three fixed Google hosts,
authenticated with a refresh token. There is no session to host and no
Playwright to run — which means there is nothing for a second server to own.

## Decision

**Antigravity comes in-process.** `packages/antigravity` is the transport,
`apps/api/src/antigravity` is the workspace and the `/v1` surface, and
`tools/antigravity` is the node. The rule about the api-wrapper gateway is
unchanged; this is the case it does not cover, and the reason is the
browser-session seam, not a preference.

**An account is a credential row, and a pooled one.** The server hashed
`email:addedAt` for an id because its only handle on an account was a
position in a JSON array. Here the credential row *is* the account: its
refresh token sealed with AES-256-GCM like every other secret, its id the same
value the scheduler assigns and a conversation pins, and `poolSlots: 1`
rationing node work against it (ADR 0018). Mutable state — cooldown,
verification, the project Google resolved — lives in `metadata`, in the clear,
because none of it is secret and an operator needs to see why an account is
being skipped.

**Three of the server's subsystems were deleted, not ported.** Its video job
manager is what a Job already is. Its media store and 112-line SSRF guard are
`POST /artifacts/upload` and `@homelab/http-client`, which already check
literal IPs at the URL level — the hole a connect-time-only guard leaves. Its
generated bearer key is the lab's `ApiKey` table behind the same `AuthGuard`.

**The credential type is `auth: 'external'`**, a third mode beside `fields`
and `oauth2`. Antigravity's OAuth client id and secret are compiled into
`auth-core`, its redirect is fixed at `http://localhost:51121/oauth-callback`,
and one consent can add several accounts. Every one of those breaks an
assumption `oauthSpecSchema` makes, so the Integrations card links to the
Antigravity page instead of offering a Connect button that would fail.

**The chat turn is the one execution that is not a Job.** A Job returns a
result; a person watching a chat needs the tokens as they arrive. So the turn
streams from the API process, and `AntigravityGateway` keeps its own
per-account queue — the scheduler's ledger rations *node* work and knows
nothing about a browser tab. Two tabs on one Google account is exactly what
Google treats as an unofficial client misbehaving.

## The one exception to `ctx.http`

`fetchWithAgyCliTransport` builds its own request: a specific header order, a
response-header timeout separate from a body idle timeout, a
content-length-bounded stream. Rebuilding that on the guarded client would
mean reimplementing the part most likely to be why it works. What makes the
exception safe is that the destinations are compile-time constants in
`auth-core` — there is no caller-supplied URL for an SSRF guard to have an
opinion about — and no tool can reach the class except through a node whose
inputs are a prompt and a model. It is documented in `docs/http-safety.md`
as the single exception it is.

## Consequences

- A second Google account is a second credential row and a second worker.
  Nothing else changes.
- The lab never moves a request between accounts. A quota, verification,
  eligibility or policy failure on the chosen account is reported, not
  retried elsewhere — the server's own maintenance notes were explicit, and
  they were right.
- A 403 from Google is entitlement, not expiry. Reconnecting changes nothing;
  the probe says so and names the fix (another account).
- A conversation outlives its account: `credentialId` is not a cascading
  relation, so removing a credential leaves the transcript readable and
  unable to generate.
- A parked `antigravity`-pool job is released by its own watcher, whose probe
  is a quota read rather than a health route — the gateway watcher's shape,
  with nothing in common but the shape.
- `google_search` and custom function tools are mutually exclusive upstream.
  The lab refuses the mix with `invalid_tool_combination` rather than running
  without one and reporting success.
- This is an unofficial client for a private API. Google may change it, block
  it, or restrict the account, and the lab says so on the credential type.


## Amendment, 2026-09-19 — a cooling account leaves the pool

The rule above stands: a request is never moved between accounts mid-flight,
and a 403, a verification demand or a timeout is still reported rather than
retried elsewhere. The reasoning is unchanged — entitlement is not expiry, and
a timeout may have spent the generation.

**And a 429 is about the model, before it is about the account.** Nova, on
2026-09-20: `gemini-flash` — what every text node in the lab defaults to —
answered `429 Resource exhausted` on every request for nine hours, while the
*same account* answered `claude-sonnet-4-6` instantly and the quota endpoint
reported all four buckets 100% remaining. So `askAntigravity` walks a short
ladder of models on a rate limit before it blames the account
(`MODEL_FALLBACKS`). That is not the account walk this ADR forbids: nothing is
submitted on a 429, the request never moves to another Google account, and the
ladder ends on the account it started on.

The same nine hours turned up its neighbour: the transport's `requestTimeoutMs`
is an *idle* budget between frames, and its sixty-second default is a
chat-sized number. A model asked for a whole episode thinks for longer than
that before its first token, so the idea node walked off the exhausted model
and died on the timeout instead — reported permanent, because a timeout may
have spent the generation. `ASK_IDLE_TIMEOUT_MS` gives the ask path four
minutes, inside `idea.generate`'s own six.

A **429 is none of those things**. Google says how long to wait and nothing was
submitted, so there is no cost to the work and no ambiguity about what
happened. Yet the lab treated it like any other failure on the assigned
account: the retry was admitted onto the *same* account, which was still
counting down, and burned its way through the attempt budget. A single lab
account and three niches queued a minute apart was enough to lose a day's
research — all three jobs failed, every attempt on the same cooldown.

So the cooldown now reaches admission:

- **A node's 429 is written to the account's row.** It could not be before: a
  tool's credential access is read-only, so the worker's account store is a
  single-row no-op and only the API process could record a cooldown. The
  processor does it now, from the `Retry-After` the transport already parsed —
  and **only for a pool whose credential is one upstream account**
  (`ACCOUNT_POOLS`). The AI gateway's single credential fronts every provider
  account behind it and walks between them itself, so benching that row
  because one Flow account was rate-limited would stop Gemini, Qwen and
  ChatGPT work that was perfectly fine. Honouring a cooldown, by contrast, is
  general: a row that carries one is skipped whoever wrote it.
- **An account the provider will not serve leaves the pool.** Admission reads
  the same three flags `isUsable` does — `enabled`, `accountIneligible`,
  `verificationRequired` — because handing work to an account that refuses it
  is worse than the rate limit the extra accounts were added to relieve: two
  accounts signed in but not entitled to Antigravity 403'd every job they were
  given. The quota probe that discovers a 403 now writes `accountIneligible`
  to the row, and `upsert` clears it on a fresh consent, which is the one
  thing that can change Google's answer.
- **An account just benched goes to the back of the queue.** Members are
  handed out oldest-first so a single-job lab stays on one account and keeps
  its session warm — but an account whose quota is spent is given a fresh
  60-second cooldown on *every* request, and oldest-first put it back at the
  front the moment each one lapsed. Nova span that way for nine hours on one
  exhausted account while two healthy ones sat idle, every attempt failing
  two seconds after admission. An account benched within the last half hour
  now sorts behind every account that was not; a pool with no recent
  cooldowns is ordered exactly as before.
- **A cooling account is not a pool member.** `poolMembersFrom` drops it for
  as long as it is counting down — the same thing `poolSlots: 0` says by hand,
  decided by the provider rather than the operator. The retry is therefore
  admitted onto a *different* account, which is the switch; nothing moved an
  in-flight request.
- **With every account cooling the job parks** rather than failing, its
  attempt given back, and `antigravity-watcher.ts` releases it the moment one
  answers a quota read. `RATE_LIMITED` is not an outage code in general — a
  gateway node's rate limit still retries as before — it parks only when the
  worker can see that the pool has nowhere to put the work.

The operator-facing half: **Add account** on the Antigravity page and in its
Accounts dialog, opening the connect flow that previously only appeared when
no account existed at all. A connected account is a pooled credential and
already gets a slot, so it serves every node from the moment it is added; the
Accounts dialog now says so when one does not.
