# 2. The database is the source of truth; BullMQ is transport

Status: accepted

## Context

BullMQ already stores job payloads, state, progress, and results in Redis. It
is tempting to treat the queue as the record and skip a `job` table.

## Decision

Every job is a Postgres row written before it is enqueued. The queue carries
only `{ jobId, toolId }`. The worker updates the row; BullMQ progress events
exist to drive the live stream, not to store state.

## Consequences

BullMQ evicts completed and failed entries on a timer (`removeOnComplete`,
`removeOnFail`) — deliberately, to keep Redis small. Job history, artifacts,
and the audit trail outlive that eviction.

Redis can be flushed without losing history, and job data survives a restart
with no persistence configuration.

The cost is a write to two systems on submit, and the two can disagree in a
narrow window. That is handled explicitly: if enqueueing fails, the row is
marked FAILED with the reason rather than left QUEUED forever, and orphaned
RUNNING rows are failed on worker startup.

**When judging what happened to a job, read the database, not Redis.**
