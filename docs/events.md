# Events

Every meaningful lifecycle transition is published to one Redis channel by
whichever process caused it. The API bridges that channel to SSE, and every
connected dashboard subscribes to the same stream.

`packages/shared/src/events.ts` · `apps/api/src/events/events.service.ts`

## The vocabulary

```ts
{ type: 'job.progress',   jobId, progress, message? }
{ type: 'job.status',     jobId, toolId, status, error?, workflowRunId?, nodeId? }
{ type: 'workflow.run',   workflowRunId, workflowId, status, error? }
{ type: 'workflow.node',  workflowRunId, nodeId, toolId, status, jobId?, error? }
{ type: 'resource.changed', action: 'reserved' | 'released', jobId, vramMb, memoryMb, cpuCores }
{ type: 'tool.health',    toolId, status, message? }
```

A Zod discriminated union, so a malformed message is discarded with a warning
rather than reaching a subscriber.

## Producers

| Event | Published by |
|---|---|
| `job.progress` | the tool worker, from `ctx.reportProgress` |
| `job.status` | the **API on create** (`QUEUED`), the scheduler (`RESERVED`), and the tool worker (everything else) |
| `workflow.run` | the API on start, the orchestrator on settle, the API on cancel |
| `workflow.node` | the orchestrator and the tool worker |
| `resource.changed` | the scheduler on reserve, the worker on release |
| `tool.health` | the API's health interval, **only when the status changed** |

## Transport

```
worker / API  ──PUBLISH──▶  homelab:job-events  ──▶  EventsService  ──SSE──▶  dashboard
```

Publishing through Redis rather than pushing onto a local subject means a second
API instance's clients see the event too.

**The `QUEUED` frame is the API's, and it matters.** `POST /jobs` used to
publish nothing, so a submitted job produced no event at all until the
scheduler admitted it — and the Jobs page, which reconciles from this stream,
looked frozen for however long admission took. The row is written before the
event; the event is a notification about a fact, never the fact.

**Failures are swallowed on purpose.** An event is a notification, not a record;
the database already holds the truth. A Redis hiccup must never fail a job that
actually succeeded.

## Consuming from the dashboard

`apps/dashboard/src/lib/use-live.ts` opens exactly two EventSource connections
for the whole app — one for machine metrics, one for events — shared through
`LiveProvider`. Mounting the streams per component would open a connection per
panel.

Progress is reconciled straight into the TanStack Query cache, so a progress bar
advancing costs one SSE frame rather than a round trip. Other transitions
invalidate the relevant keys, coalesced over 250 ms to avoid a burst.

## Consuming from anything else

```bash
curl -N -H "Authorization: Bearer $HOMELAB_API_KEY" localhost:3001/jobs/stream
```

```
data: {"type":"job.status","jobId":"cmt9…","toolId":"weather.current","status":"RUNNING"}
data: {"type":"job.progress","jobId":"cmt9…","progress":55,"message":"Reading conditions"}
data: {"type":"workflow.node","workflowRunId":"cmt9…","nodeId":"w","status":"COMPLETED"}
```

Or subscribe to Redis directly, which is what a notifier or a future orchestrator
would do:

```bash
redis-cli -p 6380 subscribe homelab:job-events
```

## Adding an event type

1. Add the schema to the union in `packages/shared/src/events.ts`.
2. Publish it — `publish()` in the worker, `events.emit()` in the API.
3. Handle it in `useJobStream`'s refresh switch if the dashboard should react.

Existing subscribers ignore unknown members of the union, so step 3 is optional
and no consumer breaks.

## What this is not

Not an event store. Nothing replays these; there is no ordering guarantee and no
delivery guarantee. A client that reconnects catches up by refetching, which is
why every transition also invalidates a query key. If you need durable events —
for a notifier that must not miss a completion — write them to a table and treat
the pub/sub message as a hint to read it.
