# 6. Admit against a declared budget, not a live GPU reading

Status: accepted

## Context

The scheduler must decide whether a job can start. The intuitive approach is to
read actual free VRAM from `nvidia-smi` and compare it against what the job
needs.

That approach has two failures, and the second is fatal.

**It races.** Two workers read 16 GB free at the same instant, both decide their
12 GB job fits, both start, both fail on allocation.

**The reading lags reality even without concurrency.** A process that has been
told to load a model but has not allocated yet still shows as using nothing. So
even a serialised check-then-start can admit a second job into memory the first
one is about to claim.

Adding a settling delay makes it slower without making it correct.

## Decision

Capacity is a **declared budget** — `RESOURCE_VRAM_MB`, `RESOURCE_MEMORY_MB`,
`RESOURCE_CPU_CORES`, `RESOURCE_GPU_SLOTS` — and jobs reserve against it.

Reservation is a single Redis Lua script that reads the lease hash, sweeps
expired entries, sums what is in use, compares against capacity, and writes the
new lease. Redis runs a script to completion, so the compare and the write cannot
be separated.

Live readings are kept, and shown on the System page next to the budget. They are
never used to admit.

`pnpm tools:init` seeds the budget by detection, applying headroom (90 % VRAM,
80 % RAM) because the OS and the database need memory too.

## Consequences

Admission is race-free by construction. The test that proves it: 20 concurrent
8 GB requests against a 16 GB budget, exactly 2 succeed.

Leases carry a TTL and a running job heartbeats every 30 s, so a killed worker's
VRAM is reclaimed within one TTL rather than never — which is what recovery keys
off to decide a job is orphaned.

The budget is only as good as each tool's declaration. A tool that under-declares
will be scheduled alongside another and both will fail on allocation. The System
page showing reserved against observed side by side is the mitigation: a
persistent gap is the signal that a number is wrong.

The scheduler does not see GPU memory consumed by processes outside the lab. A
live-headroom veto — refusing admission when observed free memory is below the
request — is the natural follow-up, deliberately not built now because it adds a
second failure mode to reason about.

Both the API and the worker call `loadCapacity()` independently and agree because
both read the workspace `.env`. Setting the variables for only one of them makes
the System page disagree with what the scheduler is doing.
