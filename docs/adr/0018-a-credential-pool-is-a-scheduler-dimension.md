# 18. A worker pool is a scheduler dimension, not a second queue

Status: accepted

## Context

The three Kaggle nodes each declared `resources: { concurrency: 1 }`. That cap
is keyed on the **tool id**, which made it the wrong shape for what it was
guarding.

The real constraint is the *account*: a generation occupies that account's
notebook session for its entire duration, and — because there is no working
`kernels/delete` over REST, so the lab pushes versions of one stable slug per
kind — two concurrent runs on the same account would push over each other. The
cap was load-bearing.

But keyed on the tool, a second Kaggle account bought nothing. The lab still
ran one generation at a time, because `kaggle.video` was already "in progress".
And `concurrency: 1` on three separate tools meant one image, one video and one
speech job could all run at once *on the same account* — the case it was
supposed to prevent.

## Decision

A tool may declare `resources: { pool: 'kaggle' }`. A pool is a **named set of
remote workers**, and its members are data rather than code: the credentials of
that type with `poolSlots > 0`.

```
ToolResources.pool  ──▶  a credential type
Credential.poolSlots ─▶  how many jobs that account takes at once
```

So adding a worker is adding a credential in Settings. Nothing in the tool, the
scheduler or the registry learns about it.

### The assignment is made inside the Lua script

`ResourceLedger.reserve()` picks the free credential **in the same atomic
script** that does the resource arithmetic and writes the lease.

Choosing an account and then writing the lease as two commands is the identical
race the ledger exists to prevent: two admissions would each read "account A is
idle" and both hand it the same notebook slug. The test that proves it is the
same shape as the VRAM one — twenty concurrent reservations against two
accounts grant exactly two, on two distinct accounts.

`planAdmission` also counts pool slots, before the resource arithmetic, so a
blocked job says *"all 2 kaggle workers are busy"* rather than reporting a VRAM
shortfall for a job that claims no VRAM at all.

### The tool receives its assignment, and can still override it

`credentialId` on the Kaggle nodes became **optional**. Empty means "whichever
account is free", and the worker passes the lease's choice as
`ctx.assignedCredentialId`. Set, it pins the node to that account — which is
what you want when one of them holds a dataset or a Kaggle Secret the other
does not.

Nothing picks an account on its own. An unassigned pooled job means none was
free, which admission should have prevented, and running against an arbitrary
one would be exactly the double-push the pool exists to stop.

## Consequences

Two configured accounts run two generations at once; a third job queues and
starts the moment either finishes. Verified against the running lab: with one
account the second job is `QUEUED — the kaggle worker is busy`, and restoring
the second account admitted it on the next tick.

`poolSlots: 0` takes an account out of rotation without deleting it, which is
what you want while one is rate limited. It reads as `offline` on the System
page rather than as broken.

**A worker is never a row.** Status, health and utilisation are derived — from
the ledger's live leases and the credential's own last connection test — so
there is no second copy of the truth to go stale when a worker dies without
saying so. That is also why a failed *job* never marks a worker `error`: a
notebook that raised is the notebook's fault, and taking a working account out
of service over it would be worse than the failure.

The cost: a pool's capacity is a database read on every admission round rather
than a cached roster. That is deliberate — a credential added, disabled or
deleted in Settings has to take effect on the next tick, and a cached roster
would keep handing out an account that no longer exists.
