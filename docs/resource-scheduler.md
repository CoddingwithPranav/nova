# The resource scheduler

The scheduler answers one question: **may this job start right now?**

It is the only path from `QUEUED` into the execution queue. Nothing reaches
BullMQ until its resources are reserved, so a job sitting in the queue is a job
the machine can actually run.

`packages/scheduler` (pure logic + the ledger) and
`apps/worker/src/scheduler-loop.ts` (the loop).

## The budget is declared, not observed

Capacity comes from environment variables, not from reading the GPU:

```bash
RESOURCE_VRAM_MB=16000     # what the lab may spend
RESOURCE_MEMORY_MB=48000
RESOURCE_CPU_CORES=16
RESOURCE_GPU_SLOTS=1       # concurrent GPU jobs, independent of VRAM
```

`pnpm tools:init` detects and writes these; anything already set is left alone.
Absent values fall back to detection, so a fresh checkout schedules sensibly.

Admitting on a *live* reading races with itself: a model that has been told to
load but has not allocated yet still reads as free VRAM, so two jobs check, both
see room, both start, both fail. Reserving against a fixed ceiling cannot do
that. See [ADR 0006](adr/0006-budget-ledger-over-live-gpu-readings.md).

Detection applies headroom — 90 % of VRAM, 80 % of RAM — because the OS, the
database and the display server also need memory, and a lab that swaps is slower
than a lab that queues.

`GPU_SLOTS` defaults to 1 even when the VRAM arithmetic would allow two jobs:
two models sharing a card usually thrash. Raise it deliberately.

## Reservation is one atomic script

`ResourceLedger.reserve()` runs a single Redis Lua script that, without
interleaving:

1. reads every lease in the hash;
2. deletes expired ones (so a dead worker's claim never blocks a live one);
3. returns the existing lease if this job already holds one — a repeated
   admission cannot double-charge the budget;
4. sums what is in use and compares against the capacity passed in;
5. writes the new lease, or reports which dimension is short.

Check-then-write as two commands is exactly the race in §13 of the brief. Redis
runs a script to completion, so the compare and the write cannot be separated.

The test that proves it, in `packages/scheduler/src/ledger.test.ts`:

> 20 concurrent 8 GB requests against a 16 GB budget → **exactly 2 succeed**,
> and the ledger reports 16 000 MB reserved.

Leases carry a TTL (2 minutes). A running job heartbeats every 30 s, so a
healthy job never expires while a killed worker's VRAM is reclaimed within one
TTL rather than never.

**The Redis ledger is the live lease; the `ResourceLease` row is a mirror.**
The heartbeat renews both, and the recovery sweep judges liveness by the
ledger. Judging by the row alone declared every job that outlived one TTL
orphaned — `kaggle.video`, whose timeout is 90 minutes, was failed with "the
worker running this job stopped without finishing it" two minutes in while it
was still rendering. The tool went on running against a reservation the
scheduler had already given away, holding a `WORKER_CONCURRENCY` slot for the
rest of its timeout, which is why everything admitted behind it sat in
`RESERVED` and never started. A running job whose lease has been reclaimed now
aborts rather than becoming that zombie.

## Worker pools: when the limit is not this machine

Some tools are bounded by something remote — a Kaggle account whose notebook
session a generation occupies for its whole duration. That cannot be expressed
as CPU or VRAM, and without a cap the scheduler would admit every queued Kaggle
job at once because the local budget stays untouched.

A tool declares `resources: { pool: 'kaggle' }`. The pool's **members are
credentials**: those of that type with `poolSlots > 0`. So two Kaggle accounts
are two workers, and adding one is a row in Settings rather than a code change.

```
job 1 → account A → running
job 2 → account B → running
job 3 →           → "all 2 kaggle workers are busy"
```

**The account is chosen inside the Lua script**, in the same atomic step as the
resource arithmetic and the lease write. Choosing and then writing as two
commands is the identical race the ledger exists to prevent: two admissions
would each read "account A is idle" and hand it the same stable notebook slug,
where the second push overwrites the first.

`planAdmission` counts pool slots too, before the resource arithmetic, so a
blocked job names the pool rather than reporting a VRAM shortfall for a job
that claims no VRAM. A pool with no configured members says so — "add a
credential in Settings" is actionable in a way "wait" is not.

Membership is read fresh every round rather than cached: an account added,
disabled or deleted while the lab runs has to take effect on the next tick.
See [ADR 0018](adr/0018-a-credential-pool-is-a-scheduler-dimension.md).

### Lanes: one credential, several capacities

An AI gateway credential fronts five providers that do not share anything —
a Flow render and a Gemini track run side by side, two Flow renders never do
— so one slot count would have to be the smallest of them. A tool names a
**lane**:

```
resources: { pool: 'api-wrapper', lane: 'flow' }
```

and the scheduler counts `api-wrapper:flow` as its own pool. The credential
carries a slot count per lane (`poolLanes`, e.g. `{ gemini: 6, flow: 3,
chatgpt: 3, qwen: 1, health: 4 }`); a lane the row does
not name uses the type's declared default, and `poolSlots: 0` closes every
lane. The ledger counts leases per **(pool key, credential)**, so a Flow lease
on a credential leaves its Gemini slots free. A tool whose lane depends on its
input — the image node's `provider` dropdown — sets `laneFor(input)`, called
with the job's validated input on every round.

```
clip   → api-wrapper:flow   → running
thumb  → api-wrapper:flow   → "the api-wrapper/flow worker is busy"
track  → api-wrapper:gemini → running   (same credential, its own lane)
```

The credential's **Test** reads the gateway's account roster and suggests
slots from it — Gemini two per usable account, ChatGPT one, Flow one per usable account, 0 for a
signed-out provider — and never writes them: a lane the operator closed must
survive a Test. See [ADR 0021](adr/0021-a-pool-has-lanes.md).

## Admission policy

`planAdmission(capacity, reserved, candidates)` — pure and synchronous, so the
worked examples below are unit tests rather than integration tests.

Candidates are sorted by **effective priority**, oldest first within a priority.

### Priority and aging

Priority is 1 (highest) to 10 (lowest), default 5. Effective priority improves
by one step for every 10 minutes waited, floored at 1:

```
effective = max(1, priority - floor(waitingMs / 10min))
```

A LOW (10) job therefore overtakes a stream of NORMAL (5) work within about an
hour — slow enough that priorities still mean something, fast enough that
nothing waits forever.

### Head-of-line protection

When a candidate cannot fit, its shortfall is **held back** from everything
behind it. Without that, a steady trickle of small jobs would consume each
release and a 12 GB job would never accumulate enough headroom.

Only the *first* blocked job earns a hold. Holding for every blocked job would
idle the machine behind a queue it can never clear. Smaller jobs still overtake
when they fit in what remains *after* the reservation:

```
16 GB free · big job wants 12 GB · small job wants 2 GB   →  both admitted
 4 GB free · big job wants 12 GB · small job wants 3 GB   →  neither
```

### Impossible requests fail rather than queue

A job asking for more than the entire budget can never start. It is failed
outright with a clear message, because a job that will never run is
indistinguishable from a scheduler bug. It also does not hold capacity back from
the rest of the queue.

## The worked example from the brief

16 GB VRAM. Jobs arrive: A (12 GB), B (8 GB), C (6 GB).

```
A → RUNNING     reserves 12 GB
B → QUEUED      "waiting for 8,000 MB VRAM (4,000 MB free)"
C → QUEUED      "waiting for 6,000 MB VRAM (0 MB free)"    ← 4 GB held for B
```

After A completes and releases:

```
B → RUNNING     reserves 8 GB
C → RUNNING     6 GB still fits — the scheduler maximises safe utilisation
                rather than enforcing one job at a time
```

Reproduced live during development with a tool temporarily declaring 12 GB:

```
kiailr QUEUED    waiting for 12,000 MB VRAM (0 MB free)
4sj1oo QUEUED    waiting for 12,000 MB VRAM (4,000 MB free)
y5d6zz RUNNING
```

## The loop

`apps/worker/src/scheduler-loop.ts`, every 500 ms, under a Redis leader lock
(3 s TTL) so several workers admit once between them:

1. read `QUEUED` jobs whose `scheduledFor` has passed, ordered by priority then age;
2. build candidates from each tool's manifest resources;
3. read the ledger's current total;
4. `planAdmission`;
5. for each admitted job: `ledger.reserve()` — **the ledger, not the plan, is
   what decides** — then set `RESERVED`, write the `ResourceLease` row, and
   enqueue;
6. for each blocked job: record `blockedReason`, but only when it changed.

If enqueueing fails after a successful reserve, the lease is released
immediately — a reservation must never outlive the job it was for.

The plan can go stale between step 4 and step 5. That is fine: the reserve
fails, the job stays `QUEUED`, and the next tick tries again.

## Seeing it

```bash
curl -H "Authorization: Bearer $HOMELAB_API_KEY" localhost:3001/system/resources
```

```json
{
  "capacity":  { "vramMb": 5529, "cpuCores": 16, "gpuSlots": 1, "source": "configured" },
  "reserved":  { "vramMb": 12000, "gpuSlots": 1 },
  "available": { "vramMb": 0 },
  "leases":    [{ "jobId": "…", "toolId": "sdxl", "vramMb": 12000, "expiresAt": "…" }],
  "blocked":   [{ "jobId": "…", "reason": "waiting for 8,000 MB VRAM (0 MB free)", "waitingMs": 42000 }],
  "observed":  { "vramUsedMb": 11800, "vramTotalMb": 6144 }
}
```

The System page renders this. `blocked` is the answer to "why is my job not
running", in words.

## Gotcha: both processes must agree

The API and the worker each call `loadCapacity()` independently. They agree
because both read the workspace `.env`. If you set `RESOURCE_VRAM_MB` for only
one of them, the System page will disagree with what the scheduler is actually
doing.

## Tests

```bash
pnpm --filter @homelab/scheduler test     # 30 tests
```

Covers the §16 example, parallel admission, priority ordering, aging,
head-of-line protection, impossible requests, GPU slot limits, lease expiry,
heartbeats, idempotent re-reservation, the 20-way race, and the pool: two
accounts serving two jobs at once, a third queued, and a 20-way stampede
against two accounts granting exactly two — on two *distinct* accounts. The ledger tests
need Redis and skip cleanly when it is not up.
