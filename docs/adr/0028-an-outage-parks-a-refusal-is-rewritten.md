# 28. An outage parks a job; a content refusal is rewritten, not retried elsewhere

Status: accepted

## Context

Two failures ended runs that did not need to end.

**The gateway going away.** A connection refused, the Cloudflare tunnel
answering `530`/`502` for a sleeping desktop, a provider's browser restarting:
each was a transient failure against the node's own retry budget, three
attempts at 30 s and 60 s. Any outage longer than two minutes — a gateway
redeploy, the machine asleep — failed every node in flight. A tunnel `502` on
a media route was worse: with no gateway `code` it read as "the provider
answered unexpectedly, quota may be spent", and failed permanently on the
first try.

**A content refusal.** Flow refused a Sabzi Squad scene on three accounts in
a row: *"I can't generate the video you requested right now due to interests
of third-party content providers. Please edit your prompt and try again."* A
failed Flow job was treated as the account's fault, so the node walked the
roster (`avoidAccounts`) and asked the same question three times. The filter
reads the prompt and the source frame, never the account.

Nobody was told about either.

## Decision

**A failure carries a code.** `ToolPermanentError` / `ToolTransientError`
take an optional `code` (`FailureCode` in `tool-sdk`), stored as
`Job.errorCode` instead of the generic `PERMANENT` / `TRANSIENT`:
`CONTENT_REFUSED`, `UPSTREAM_DOWN`, `SIGNED_OUT`, `RATE_LIMITED`. The gateway's
error table (`apiwrapper-providers/src/errors.ts`) assigns them; a tunnel error
page is recognised as `UPSTREAM_DOWN`, never as the provider's answer.

**An outage parks the job.** In the worker's retry decision, a job whose code
is `UPSTREAM_DOWN` or `SIGNED_OUT` goes back to `QUEUED` *without spending an
attempt*: `attempts` is given back, `Job.outageSince` records when the wait
began, and `scheduledFor` backs off 1 → 2 → 5 → 15 minutes. A parked job holds
no lease and no worker slot. Its checkpoint is untouched, so a Flow render it
had already submitted is still resumed (ADR 0023), not paid for twice. Past
six hours (`UPSTREAM_OUTAGE_MAX_MS`) it fails normally.

**The gateway watcher releases it.** A leader-loop sub-task
(`apps/worker/src/gateway-watcher.ts`) runs once a minute and does nothing
unless a job is parked. Then it reads each relevant gateway's `/health` and
pulls every job it can now serve to `scheduledFor = now`. A job waiting on a
signed-out provider stays parked until that provider reports ready. Admission
takes the job from there, through the normal budget.

**A refusal is rewritten.** The job poll throws `CONTENT_REFUSED` without
walking the roster. The video nodes (`tools/apiwrapper/src/refusal.ts`) then
ask Gemini, through the same gateway, to rewrite the prompt without anything
that reads as somebody else's property: a named style, a brand, a real person,
a film line or a song lyric. The rewrite is saved to the checkpoint's
node-owned key (`nodeState`, carried through every submission write), and the
node fails transiently so the next attempt submits it.
- At most two rewrites, each told what was refused before it. Then the node
  fails for good and forgets the rewrites, so a later *Retry failed nodes*
  starts a fresh cycle.
- The output's `sentPrompt` records what was actually submitted.
- A refusal is never charged.

**The operator is told.** `apps/worker/src/failure-notifier.ts` posts to Discord
over REST, deduplicated with Redis `SET NX` so several workers send one copy:
- a refusal that survived its rewrites;
- one "gateway unreachable" per outage and one "back" when the watcher releases
  work;
- a signed-out or rate-limited provider, at most hourly.

Each kind is a toggle in **Settings → Publishing → Alerts** (the
`notifications` lab setting). With no credential chosen, alerts use the lab's
only Discord credential.

## Consequences

- A run survives a gateway restart, a tunnel reconnect and an afternoon with
  the desktop asleep. It resumes within a minute of the gateway answering.
- An outage past six hours still fails, so a run is never open forever; the
  alert says to press *Retry failed nodes* once the gateway is back.
- Only "nothing was submitted" shapes park. A media `timeout` or coded
  `upstream_error` stays permanent, because the generation may have been
  spent (§A7).
- An SSRF-guard refusal of the gateway's address is now permanent rather than
  transient. It is configuration (`HTTP_ALLOWED_HOSTS`), and waiting six hours
  would not change it.
