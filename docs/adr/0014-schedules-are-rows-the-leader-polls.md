# 14. Schedules are rows the leader polls, not BullMQ repeatables

Status: accepted

Follows from `0002-database-is-the-source-of-truth`.

## Context

Workflows needed to run on a schedule: intervals, daily, weekly, and one-time.
BullMQ — already a dependency, already holding the queues — has job schedulers
that do exactly this.

## Decision

A `WorkflowSchedule` row, and a dispatcher inside the worker's existing
leader-elected admission loop that polls for due schedules every ten seconds.

### Why not `upsertJobScheduler`

1. **A schedule is durable configuration, and Redis is transport.** This repo's
   own second rule. `docker compose down -v` destroys the Redis volume, and
   every schedule would vanish with no error anywhere — the worst kind of data
   loss, because nothing reports it.
2. **The rows would exist anyway.** The UI shows next run, last run, paused
   state and a description. That needs a table, and then the table has to be
   reconciled against Redis on every create, update, delete and rename. Two
   sources of truth for one fact is the drift ADR 0008 rejects in another guise.
3. **One-time-at-a-datetime is not a repeatable.** It needs a delayed job — a
   third mechanism for one feature.

### Why the worker, not the API

The only leader election in the system is already in the worker. The API has
none and may run more than one instance, so `@nestjs/schedule`'s `@Interval`
fires in every replica. That is harmless for the idempotent sweeps already using
it and is exactly the double-fire bug for starting a workflow run.

### Correctness does not rest on the lock

A paused process can overrun its lease, so the lock is not the guarantee. The
claim is a compare-and-swap:

```sql
UPDATE workflow_schedule SET next_run_at = $new, last_run_at = now()
WHERE id = $id AND next_run_at = $observed
```

Two dispatchers racing on one row both compute the same due time; Postgres lets
exactly one `UPDATE` match. The lock only reduces redundant work.

## Consequences

**Granularity is one minute, and the poll is every ten seconds.** A schedule can
fire up to ten seconds late. For a lab that is not a cost, and the alternative —
polling on the 500ms admission tick — is 120 wasted queries a minute inside the
leader lock to gain accuracy no schedule can express.

**The next-run calculation is a pure function** in `packages/shared`, so every
DST, weekday and half-hour-offset case is testable without a clock. That is what
makes it credible that 09:00 stays 09:00 across a daylight-saving change.

**A failed firing advances anyway** and records why. A schedule that skips one
occurrence and reports the reason is better than one that retries a broken
workflow every ten seconds forever.

**Missed windows do not replay by default.** An hourly schedule that was down
for a week would otherwise fire 168 times on restart. `catchUp` opts into firing
the missed occurrence once.
