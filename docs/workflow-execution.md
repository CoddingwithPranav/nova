# Workflow execution

A **definition** is what you designed. An **execution** is one run of it. Keeping
them separate is what makes a failure reproducible a week later.

## The four tables

```
Workflow            name, description, currentVersion
   └── WorkflowVersion   version, graph (immutable)
          └── WorkflowRun    status, trigger, priority, timings
                 └── NodeRun     per-node state, resolved input, output
                        └── Job     the actual execution
```

A run pins `workflowVersionId`. Editing the workflow afterwards appends a new
version and leaves the run's graph untouched — the run page always shows what
actually executed.

## Why NodeRun and Job are separate

They answer different questions.

- A **NodeRun** is the node's place in the DAG. It can be `PENDING` (not yet
  eligible) or `SKIPPED` (an upstream node failed) without any job ever existing.
- A **Job** is one execution attempt, with its own queue entry, resource lease,
  progress, artifacts and log trail.

A retry creates a second Job against the same NodeRun. Collapsing them would
mean either losing the PENDING/SKIPPED states or overloading the Job row with
graph semantics it has no business knowing.

That a node's execution *is* an ordinary Job is the load-bearing decision — see
[ADR 0005](adr/0005-a-node-run-is-a-job.md). It is why workflow nodes inherit
resource admission, cancellation, progress streaming, artifacts and history
without any of it being reimplemented.

## Node states

| State | Meaning |
|---|---|
| `PENDING` | Not yet eligible — a predecessor has not completed. |
| `QUEUED` | Job created, waiting for admission. |
| `RESERVED` | Resources claimed, waiting for a worker. |
| `RUNNING` | Executing. |
| `COMPLETED` | Succeeded; its output is available to downstream bindings. |
| `FAILED` | The tool failed, or its input could not be resolved. |
| `CANCELLED` | Stopped by an operator. |
| `SKIPPED` | The run had already failed, so this will never run. |

Run states are the smaller set: `QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`,
`CANCELLED`.

## Starting a run

```
POST /workflows/:id/run
  { "trigger": "MANUAL", "priority": 5, "onlyNodeId": "b" }   // all optional
  -> 202 { "runId": "…", "status": "QUEUED" }
```

The request returns as soon as the rows exist. Nothing executes inline, however
long the workflow takes — the browser can be closed and the run continues.

Before the run is created the graph is validated again, so a workflow that was
saved while a tool was healthy and is now disabled fails at submit with a clear
message rather than halfway through.

`onlyNodeId` runs that node and its ancestors, via `subgraphFor`.

## Advancing

Each advance:

1. takes the per-run lock (a duplicate message is re-queued with a 250 ms delay);
2. loads the run, its graph, and its node states;
3. calls `planAdvance`;
4. marks skipped nodes;
5. for each node to start: resolves its input, upserts the NodeRun to `QUEUED`,
   and creates a Job carrying `nodeRunId`;
6. folds and persists the run's status.

The worker enqueues another advance whenever a node job reaches a terminal
state, in a `finally` — so a crash between the job finishing and the advance
being queued is recovered on the next worker start rather than hanging the run.

## Reproducibility

Each NodeRun stores its **resolved input** — after literals and bindings were
applied. Together with the pinned graph version and the tool version in the log
trail, that is enough to reconstruct exactly what ran:

```
GET /runs/:id
{
  "workflowVersion": 3,
  "nodeRuns": [
    { "nodeId": "t", "toolId": "time.current", "status": "COMPLETED",
      "input":  { "timezone": "Asia/Kolkata", "instant": "2026-08-26T04:30:00Z" },
      "output": { "localTime": "2026-08-26T10:00:00", "utcOffset": "+05:30", … },
      "durationMs": 51 }
  ]
}
```

## Retries

A node's job retries under the tool's own `retry` policy, exactly as a bare job
does — through admission again, never via BullMQ `attempts`. A
`ToolTransientError` carrying `retryAfterMs` (a `Retry-After` the upstream
sent) makes the worker wait the longer of that and the tool's backoff, with
jitter. When the attempts run out the NodeRun is FAILED with the last error,
its `errorCode` and the tool's `remediation`.

**A failure skips only what depended on it**
([ADR 0022](adr/0022-a-failed-node-does-not-cancel-its-siblings.md)). The
failed node's descendants — transitively, and any node fed by both a failed
branch and a live one — are SKIPPED with "An earlier node failed, so this node
was not run". Every other branch keeps running, including an approval on it,
and the run folds to FAILED only once nothing is left running. So a lofi run
whose clip failed still has its two-minute track stored.

**Retry from where it stopped.** `POST /runs/:id/retry-failed` on a FAILED or
CANCELLED run puts the failed and cancelled nodes, and the SKIPPED nodes
downstream of them, back to PENDING; every COMPLETED node keeps its output; the
run is RUNNING again and advances as it would have the first time. The node's
Job is reused — re-queued with the freshly resolved input and a fresh retry
budget, its events kept — so its history reads as one story. A SKIPPED node
that was merely the branch not taken ("Not on the branch that was taken") is
left alone. Only a settled run may be retried: a node still moving may hold a
queue entry and a lease. The run page shows it as **Retry N failed nodes**.

## Cancellation

`POST /runs/:id/cancel`:

- queued node jobs are removed from the queue and marked `CANCELLED`;
- running ones get the cancel flag, which the worker surfaces as
  `ctx.signal` — the tool stops cooperatively;
- **resource leases are released on every path**, including for jobs no worker
  will ever pick up;
- remaining `PENDING` nodes become `CANCELLED` so the run settles rather than
  sitting open.

A tool that ignores `ctx.signal` keeps running until its timeout. That is the one
case where cancellation is not immediate, and it is why honouring the signal is
part of the contract.

## Recovery

On worker start, `recoverOrphanedJobs`:

- fails jobs whose **resource lease has expired** — a live worker heartbeats its
  lease every 30 s, so an expired lease means nobody is behind the job;
- releases those leases in both Redis and Postgres;
- settles runs whose nodes are all terminal but which are still marked
  `RUNNING` — the worker died between the last node finishing and the advance
  that would have closed the run.

Failing *only* expired-lease jobs is what makes running more than one worker
safe. The previous behaviour — failing every `RUNNING` row on any start — would
have had a second worker killing the first one's live jobs.

## Clearing run history

The Runs page deletes as well as lists, with the same two acts as Jobs — a
selection delete and a filter purge.

```
POST /runs/bulk-delete     { ids: [...] }
POST /runs/purge/preview   { workflowId?, status?, olderThanDays? }
POST /runs/purge           same filter → { deleted, hasMore }
```

Deleting a run deletes **the jobs its nodes produced**, and the order matters.
`WorkflowRun` cascades to `NodeRun` and `ApprovalRequest`, but the foreign key
to a job lives on `Job.nodeRunId` with `onDelete: SetNull` — so the jobs would
survive with a null node run, as history nothing can attribute to anything.
They are found and removed *before* the run goes, because once the run is gone
there is nothing left to find them by. Their artifacts are detached rather than
deleted, exactly as a direct job delete does ([artifacts.md](artifacts.md)).

A run that is not terminal is refused, for the reason a live job is: its node
runs may hold queue entries and resource leases. The workflows themselves are
never touched — that is `POST /workflows/bulk-delete`, a different act.
