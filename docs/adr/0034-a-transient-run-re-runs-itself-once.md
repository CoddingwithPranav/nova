# 34. A run whose every failure was transient re-runs itself, once

Status: accepted
Date: 2026-09-19

## Context

Fourteen days of nova's history, read before writing any of this: 54 failed
jobs — 46 permanent on attempt 1, 8 transient after 2–3 attempts — and six
failed *runs*. The first failing node of each:

- a **deleted gateway credential** still pinned in the graph (twice),
- **"no AI gateway available"** on a health node — the same cause,
- a **Flow render past its 25-minute deadline**, still rendering,
- a **524 from the tunnel** on `idea.generate`,
- an **approval timeout**.

Only the last is a person's decision. The 524 is the case this ADR is about:
correctly classified transient, correctly retried inside its attempts, and
then out of them — while the fault it was waiting out cleared minutes later.
The run sat FAILED until somebody opened the dashboard hours afterwards and
pressed *Retry failed nodes*, which worked first time. The lab had everything
it needed to do that itself.

## Decision

When a run settles as FAILED and **every** failed node's `errorCode` is one
that means the work was never shown to be wrong — `TRANSIENT`,
`UPSTREAM_DOWN`, `SIGNED_OUT`, `RATE_LIMITED`, or `TIMEOUT` on a tool that
declares a repeat safe — the orchestrator stamps `WorkflowRun.autoRetryAt`
two minutes out, and the worker leader's sweep re-runs the failed nodes
through the API's own `retryFailed`.

Three things keep it from becoming a loop:

- **Once per run.** `WorkflowRun.autoRetriedAt` is written in the same
  claiming write that decides to schedule, and is never cleared — its own
  column rather than a corner of `triggerPayload`, which is the trigger's
  data and is replayed. `autoRetryAt` cannot be the stamp: claiming it is
  what sets it back to null. A run that fails again stays failed.
- **Narrow codes.** A content refusal past its rewrites, a bad input, an
  expired approval and a missing credential all fail again identically, so
  none of them qualifies. A media `TIMEOUT` may have spent the quota, so it
  qualifies only where the tool is idempotent.
- **The row, not a timer.** The wait lives on the run and the sweep runs
  under the leader lock, so a worker restart — very often the fault being
  waited out — neither loses the re-run nor doubles it.

It reuses `POST /runs/:id/retry-failed` (`@Internal()`), which is the
operator's own button: ADR 0022's reset has one implementation.

## Consequences

- A run lost to a tunnel hiccup, a gateway restart or a rate limit finishes
  on its own, about two minutes later, keeping every completed node's output.
- A run that is genuinely broken behaves exactly as before, and costs one
  extra attempt of nothing, because it never qualifies.
- The Discord line ("re-running the failed nodes of run X") is how an
  operator learns it happened; the run's own history shows the second pass.
- What this does not do: re-run a *cancelled* run, re-run twice, or change
  any tool's attempt budget. The budgets are deliberate and unchanged.

## Amended 2026-10-03: every ten minutes, up to six times

Once was not enough. An Antigravity account cooling down failed the love story
film's script, the single re-run met the same cooldown two minutes later, and
the run sat FAILED for good, for a fault that cleared on its own a few minutes
after. The operator's call: a transient failure should keep being retried, not
left.

So a run now re-runs itself **every ten minutes** (`AUTO_RETRY_DELAY_MS`),
while every failure is still transient, **up to six times**
(`AUTO_RETRY_LIMIT`). That covers an hour of a cooldown, an outage or a
restart. `WorkflowRun.autoRetries` counts the re-runs. It is incremented in the
same conditional update that claims one and is never reset, so the bound holds
across worker restarts and a broken workflow still cannot loop. A refusal, a
bad input, a missing credential and an expired approval still never qualify.
