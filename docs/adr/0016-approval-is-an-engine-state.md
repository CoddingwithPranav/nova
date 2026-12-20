# 16. A human approval gate is an engine state, not a blocking tool

**Status:** Accepted · 2026-08-28

## Context

The content pipeline ends by publishing a video to the internet. Between "the
machine made a video" and "the world can see it" there has to be a person, and
that person may take hours — overnight, over a weekend.

Every other node in this repo runs, produces something, and finishes. ADR 0013
established that even a *trigger* is a tool rather than a node kind, and ADR 0008
that nodes are derived from tools and never registered. The obvious move is
therefore to make approval a tool as well: one that polls a table until somebody
decides.

## Decision

**The waiting lives in the workflow engine. The node stays a tool.**

`NodeRunStatus` gains `WAITING`. A tool declares `approval: true` on its
definition, and the orchestrator — seeing that on the manifest — writes an
`ApprovalRequest` row, marks the node `WAITING`, and **enqueues nothing**.

## Why not a tool that blocks

Because of what a running job holds:

- **A worker slot.** `WORKER_CONCURRENCY` defaults to 4. Two approvals waiting
  overnight is half the lab's capacity spent on two `await`s.
- **A resource reservation.** Admission (ADR 0006) claims CPU, memory and VRAM
  before a job runs and releases it after. A six-hour sleep holds that budget
  for six hours, and every job that needs it queues behind a node doing nothing.
- **Its own liveness.** A worker restart kills the job. The approval would have
  to be reconstructed from the row anyway — so the row is the real state, and
  the job was never more than an expensive way to watch it.

A waiting node holds none of these. The run's other branches keep going, the
scheduler keeps admitting work, and a restart changes nothing.

## Why the node is still a tool

Everything ADR 0008 and 0013 protect. A new node *kind* would need its own
palette entry, its own config panel, its own binding picker, its own validation
and its own rendering in the run view — five places that already work for every
tool, reimplemented for one node.

`approval.request` has an `inputSchema` like any tool, so its title, its
instructions, its timeout and the context shown to the reviewer are all
generated. Its `execute` still runs — **after** the decision, to shape the
node's output. It simply never runs before one.

## Resuming is not a special path

A decision writes the outcome into the node's `resolvedInput` and sets it back
to `PENDING`. The next ordinary advance sees a ready node, the orchestrator sees
a decision already present rather than a gate to park, and it creates a Job.

One execution path — the one every node uses (ADR 0005). There is no "resume"
code path that could disagree with the normal one.

## A rejection is a failed node

Not a new terminal status. The engine already knows how to stop a run and skip
what follows, and a second "stopped deliberately" state would need handling
everywhere the first one is handled — `foldRunStatus`, `skippedNodes`, the run
list, the canvas, the log filters.

`errorCode: 'REJECTED'` distinguishes it where the distinction matters, without
teaching the engine a new shape.

## Details that follow from the state, not from taste

- **A waiting node is skipped when the run is doomed.** `skippedNodes` treats
  `WAITING` like `PENDING`: an approval nobody will ever act on — because
  another branch already failed — must not park the run forever on a decision
  that can no longer matter.
- **The run stays `RUNNING`.** It genuinely has not finished. `waitingNodes` is
  what tells an operator the delay is on them, and it needs no new run status.
- **Approvals expire.** A scheduled workflow with a gate would otherwise
  accumulate one parked run per firing, none of which will ever end. The default
  outcome is *rejection*: this gate sits on the path to publishing, and "nobody
  looked at it" must never become "so we published it".
- **The decision is a compare-and-swap** on `decision = 'PENDING'`. Two
  reviewers pressing Approve at the same moment must not resume the same node
  twice — the same reasoning ADR 0014 applies to a schedule's `nextRunAt`.
- **The request is `upsert`ed on `nodeRunId`.** `planAdvance` is deliberately
  idempotent and may be replayed; two requests for one gate would ask the
  reviewer the same question twice.

## Consequences

- A schema change: the `WAITING` enum value and an `approval_request` table.
- Two API routes, and a review queue in the dashboard. Approvals are pull work —
  somebody sits down to clear them — so they get a page rather than a badge.
- `ApprovalsService.expire` runs on an interval in the API, beside the artifact
  reconciler and the tool health sweep, rather than in the worker. One
  implementation of resuming a run, not two.
- The engine now has a state that is neither running nor finished. Anything
  reasoning about node states must account for it; the type system enforces
  that, and it found both places in the dashboard that needed it.
