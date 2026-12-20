# 22. A failed node does not cancel its siblings, and a failed run can be retried from where it stopped

Status: accepted

## Context

`skippedNodes` used to mark **every** PENDING node SKIPPED the moment any node
failed, and `planAdvance` started nothing further. The reasoning was that a
failed run's other branches "would produce output nobody can trust to be
complete". That is true of the *run*, and the run still ends FAILED — but it
threw away work that was perfectly good on its own.

The content templates made the cost concrete. A lofi run is a two-minute
Gemini track and a Flow clip generating side by side; when the clip failed —
a Flow challenge, an Omni model producing a still — the track was skipped
half-way, and the only way forward was a new run that generated the track
again and spent the quota again. There was no "retry the failed part": the
closest things were `onlyNodeId`, which re-runs the node *and every ancestor*
as a new run, and `POST /jobs/:id/retry`, which creates a bare job detached
from the run.

## Decision

**A failure skips only its descendants.** `skippedNodes` marks SKIPPED the
PENDING and WAITING nodes reachable from a FAILED or CANCELLED node, to a fixed
point, and nothing else. A node fed by both a failed branch and a live one is
a descendant and is skipped — half its inputs will never exist. Independent
branches keep running, including an approval on one of them. The run folds to
FAILED only once nothing is left running, with the first failed node's error.

**`POST /runs/:id/retry-failed`** puts the failed and cancelled nodes, and
every SKIPPED node downstream of them, back to PENDING; every COMPLETED node
keeps its output; the run goes back to RUNNING and the orchestrator advances
it as it would have the first time. The node's Job is reused — back to QUEUED
with the freshly resolved input and a fresh retry budget, its events kept — so
the node's history is one story rather than two. The NodeRun's own `attempts`
keeps the whole count.

Only a settled run may be retried: a node still moving may hold a BullMQ entry
and a lease, and resetting under it would double-run.

The engine's `retryableNodes` is the pure half; the API's `retryFailed` is the
transaction. A SKIPPED node that is merely the branch a decision did not take
is left alone; one that is both downstream of a failure and behind an untaken
branch is reset and re-skipped by the next advance if its routes are still
dead, which is the safe direction to be wrong in.

## Consequences

- The run page shows "Retry N failed nodes" on a FAILED or CANCELLED run, and
  the two skip reasons read differently: "An earlier node failed, so this node
  was not run" is collateral and retryable; "Not on the branch that was taken"
  is a decision.
- The gateway's `apiwrapper.health` node, first in every content template,
  names "Retry failed nodes" in its remediation: sign in, then retry — the idea,
  the track and everything else that finished are still there.
- `scheduler-loop.ts`'s `failJob` (a tool unregistered, a job the machine can
  never fit) now fails the NodeRun too and advances the run. It used to fail
  only the Job, leaving the run RUNNING with a QUEUED node forever.
- An approval on an independent branch now keeps waiting after another branch
  fails. Its `timeoutHours` still bounds it.
