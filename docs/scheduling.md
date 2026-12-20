# Scheduling

> **2026-10-31:** the scheduled-run limit (`scheduledRuns`) is gone — every
> scheduled run starts at once (operator: no constraints).

A workflow can run on a rule: every N minutes, daily, weekly, or once at a
specific moment. Schedules live in Postgres and are fired by the worker.

Add one from the clock button in the workflow editor's header, or:

```bash
POST /workflows/:id/schedules
  { "name": "Morning report", "kind": "DAILY", "hour": 9, "minute": 0,
    "timezone": "Asia/Kolkata" }
```

## Why a row and not a BullMQ repeatable

BullMQ has job schedulers, and they are good at cron. They lose here on this
repo's first rule — *the database is the source of truth; Redis is transport*
([ADR 0002](adr/0002-database-is-the-source-of-truth.md)):

1. **A schedule is durable configuration.** `docker compose down -v` destroys
   Redis, and every schedule would vanish with no error anywhere.
2. **You would need the rows anyway.** The UI shows next run, last run, paused
   state and a description — so a `WorkflowSchedule` table has to exist, and
   then it has to be reconciled against Redis on every create, update, delete
   and rename. Two sources of truth for one fact.
3. **One-time-at-a-datetime is not a repeatable.** That needs a delayed job — a
   third mechanism.

Every kind reduces to "compute the next instant", which is a pure function worth
unit-testing regardless. So: rows, and a poll.

## Where it runs

In the **worker**, inside the admission loop's existing leader election
(`apps/worker/src/schedule-dispatcher.ts`), every 20 ticks — ten seconds.

Not in the API. `@nestjs/schedule`'s `@Interval` fires in *every* replica with no
election. That is fine for the idempotent sweeps already using it, and it is
exactly the double-fire bug for starting a workflow run.

Not on every 500ms tick either: the finest granularity a schedule can express is
one minute, so checking more often is 120 wasted queries a minute inside the
leader lock, where redundant work is redundant for the whole lab.

## Firing exactly once

**Correctness does not depend on the leader lock.** A paused process can overrun
its lease. The claim is a compare-and-swap:

```ts
const claimed = await prisma.workflowSchedule.updateMany({
  where: { id, enabled: true, nextRunAt: observed },
  data:  { lastRunAt: now, nextRunAt: following },
});
if (claimed.count === 0) continue;   // someone else took it
```

Two dispatchers racing on one row both compute the same due time, and Postgres
lets exactly one `UPDATE` match. The lock only reduces contention.

Verified two ways: eight concurrent dispatchers against a real database produce
one run (`schedule-dispatcher.test.ts`), and two worker processes running side
by side fire a live schedule once.

## Timezones

`DAILY` and `WEEKLY` hold a **wall-clock** time in an IANA zone. 09:00 stays
09:00 across a daylight-saving change; the instant moves by an hour, which is
the point.

`INTERVAL` counts real elapsed time and is unaffected. "Every 24 hours" is not
"every day at the same time" — that distinction is deliberate, and `DAILY` is
the one that holds the clock.

Zones are validated with the **`Intl.DateTimeFormat` constructor**, never by
membership of `Intl.supportedValuesOf('timeZone')`. That list omits aliases: on
this build it contains `Asia/Calcutta` and not `Asia/Kolkata`, so validating by
membership would reject the spelling most people write. The picker offers the
enumerated list *plus* the common aliases; validation accepts every alias.

### The awkward days

- **A time that does not exist.** Clocks jump 02:00 → 03:00, so a 02:30 daily
  schedule has no 02:30 that day. It fires at 03:30 — the first real moment at
  or after the requested one, which beats not firing at all.
- **A time that happens twice.** Clocks go back and 01:30 occurs twice. It fires
  on the first, because the next occurrence is always computed strictly forward
  from the last one.

Both are asserted in `packages/shared/src/schedule.test.ts` against real ICU
data rather than described and hoped for.

## Downtime

If the lab is off when a schedule was due, the default is to **rejoin from now**.
An hourly schedule that missed a week would otherwise fire 168 times in a row on
restart, each one catching up on a moment nobody cares about any more.

`catchUp: true` fires the missed occurrence **once**, then resumes normally.

## A run started by a schedule

There is no schedule node — the run starts from the graph's roots, and what
fired it is recorded on the run itself (`WorkflowRun.trigger = SCHEDULE`, with
this payload on the run):

```jsonc
{
  "firedAt":      "2026-08-27T09:00:02.000Z",
  "scheduledFor": "2026-08-27T09:00:00.000Z",
  "scheduleId":   "cmt…",
  "scheduleName": "Morning report",
  "timezone":     "Asia/Kolkata"
}
```

`scheduledFor` is distinct from `firedAt` on purpose: a report that says "as of
09:00" needs the time it was *due*, not the moment the queue reached it.

The run is created exactly as `POST /workflows/:id/run` creates one — a schedule
is a different way of *starting* a run, never a different way of running one.

## Failure

If the workflow cannot be started — deleted, or never saved a version — the
schedule records `lastError`, **keeps its advanced `nextRunAt`**, and moves on.
A schedule that skips one occurrence and says why is far better than one that
retries a broken workflow every ten seconds forever. The error is shown on the
schedule in the editor.

## Testing a schedule

**Run now** starts the workflow immediately and deliberately does *not* move
`nextRunAt`. Testing a schedule must not quietly consume its next real firing.

## In the UI

A scheduled workflow shows a clock and its next run on the workflows list, so
the state is obvious without opening it. Inside the editor, the clock button
opens a panel with the rule in words, the next and last run, any error, and
buttons to pause, delete or run it now.

## The scheduled-run limit

At most **Settings → Generation → Scheduled runs at once** (20 by default)
scheduled runs are RUNNING at a time. A firing past it is still created on
time, as QUEUED, and starts when one finishes — priority first, then oldest.
Runs started by a person (the Run button, Nova, the API) are never held and
do not count. The Automation page shows *Scheduled runs: N / 20 going*, and
`GET /runs/stats` carries `SCHEDULED_RUNNING`, `SCHEDULED_WAITING` and
`SCHEDULED_LIMIT`.
