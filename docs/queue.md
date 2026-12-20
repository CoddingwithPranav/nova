# The queue

BullMQ over Redis, wired in `packages/queue`.

**The database is the source of truth; BullMQ is transport.** Completed entries
are evicted on a timer, so job history, artifacts and the audit trail must never
live in Redis alone. See [ADR 0002](adr/0002-database-is-the-source-of-truth.md).

## Two queues

| Queue | Carries | Why separate |
|---|---|---|
| `homelab-jobs` | `{ jobId, toolId }` | tool work — can take hours |
| `homelab-workflow` | `{ workflowRunId }` | orchestration — takes milliseconds |

An advance must not wait behind an hour of video generation. Separating them
means a saturated GPU queue can never stall the bookkeeping that decides what
runs next.

Both payloads are deliberately minimal. Everything else is read from the
database when the message is picked up, which is what lets a message be
duplicated harmlessly.

## Nothing is enqueued until it is admitted

`POST /jobs` writes the row and returns. The resource scheduler enqueues it,
after reserving. Consequences worth knowing:

- `WORKER_CONCURRENCY` is a **ceiling**, not the gate. Real parallelism is
  governed by the resource budget. It is 8: most jobs wait on a remote
  service, and at 2 one film's hours-long render held a slot while every other
  job queued behind it (2026-10-03).
- A job admitted with **no resources** has no lease, so while it waits for a
  slot the orphan sweep asks the queue first: an entry still `waiting`,
  `prioritized` or `delayed` is in line, not orphaned.
- A job in `waiting` has already been admitted and is only waiting for a free
  worker slot.
- BullMQ `attempts` is set to **1** for tool jobs. Retries are the scheduler's
  business — a BullMQ retry would re-run the job without a reservation. A
  retryable failure sets the row back to `QUEUED` with a future `scheduledFor`.

Workflow advances use BullMQ retries normally (5 attempts, 500 ms exponential),
because an advance is cheap and idempotent.

## Eviction

```ts
removeOnComplete: { age: 3600,  count: 500 }
removeOnFail:     { age: 86400, count: 500 }
```

The queue stays small; durable history is in Postgres.

## Cancellation

Cooperative, through a Redis flag:

```
homelab:cancel:<jobId>     set by the API, polled by the worker every second
```

The worker turns the flag into `ctx.signal`, which is also what fires on
timeout — so a tool only has to handle one thing. A queued job that no worker
will ever pick up is cancelled directly by the API, which also releases its
reservation.

## Stalled and orphaned work

Two mechanisms, for two different failures.

**BullMQ stalled-job detection** handles a worker that stops renewing its lock;
the entry returns to the queue.

**Lease-based recovery**, on worker start and every 30 s thereafter, handles the
durable side. A job is orphaned when its `ResourceLease` has expired — a live
worker heartbeats every 30 s, so an expired lease means nobody is behind it. Its
lease is released in Redis and Postgres, and the job goes **back to `QUEUED`**.

**An orphan is retried, not failed.** Losing a worker is the textbook transient
failure: the work itself was never shown to be wrong. Failing it outright meant
a deploy, a crash or a `tsx watch` reload permanently discarded whatever was in
flight — and for a Kaggle node that is up to ninety minutes of GPU quota
against a weekly allowance. It goes back to `QUEUED` rather than straight onto
the queue, so the retry is admitted through the scheduler like any other job
and cannot jump ahead of work that has been waiting.

The tool's own attempt budget still applies. A job that repeatedly kills its
worker is a job that kills workers, and retrying it forever would take the lab
down with it — so once the budget is spent it fails with `TRANSIENT` and the
reason.

Checking the lease rather than the status is what makes multiple workers safe.
Failing every `RUNNING` row on any worker start would have a second worker
killing the first one's live jobs.

Runs whose nodes are all terminal but which are still marked `RUNNING` — the
worker died between the last node finishing and the advance — are settled in the
same pass.

## Inspecting it

```bash
curl -H "Authorization: Bearer $HOMELAB_API_KEY" localhost:3001/system/resources | jq .queue
# { "waiting": 0, "active": 1, "delayed": 0, "failed": 0, "completed": 16 }
```

The System page shows this next to the resource budget, which is usually the
pair you want: `waiting` high with `active` at zero and blocked jobs listed means
the scheduler is holding back, not that the worker is stuck.

Redis directly:

```bash
redis-cli -p 6380 keys 'bull:homelab-jobs:*' | head
redis-cli -p 6380 hgetall homelab:resources:leases
```

## Multiple workers

Supported. The admission loop takes a Redis leader lock so only one process
admits; the others run tool work and orchestration. Set `WORKER_CONCURRENCY` per
process; the resource budget is shared and enforced by the ledger.
