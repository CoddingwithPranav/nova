# 17. Testing a node is a bare job, not a workflow run

Status: accepted

## Context

The node inspector's **Test node** button called `POST /workflows/:id/run` with
`onlyNodeId`, which meant testing one node did all of this:

1. saved the workflow, running `validateGraph` over the **whole** graph — so an
   unrelated broken node elsewhere returned a 400 and the test never ran;
2. wrote a new immutable `WorkflowVersion` and bumped `currentVersion`;
3. created a `WorkflowRun` row and a `NodeRun` per node;
4. executed the node **and every transitive ancestor**, via `subgraphFor`;
5. navigated the browser away from the canvas to `/runs/:id`.

The operator who pressed it had usually just dropped an unattached node on the
canvas and wanted to see its JSON.

Running a branch is a real feature and `onlyNodeId` implements it correctly.
The mistake was giving two different acts one button and one endpoint.

## Decision

Two concepts, two endpoints, two names.

```
POST /workflows/:id/run                    executeWorkflow — a saved version, recorded as a run
POST /workflows/:id/nodes/:nodeId/test     executeNode     — this node, recorded as a job
```

`testNode` takes the node **in the request body**. So it needs no save, no
version, no `WorkflowRun`, no `NodeRun` — and an unsaved or unattached node is
testable, which is the entire point.

It is not a second execution path. A node execution is a Job
([ADR 0005](0005-a-node-run-is-a-job.md)); a test is that same Job with
`nodeRunId` null. Admission, cancellation, progress, artifacts, logs and
history are all the one implementation.

### Bindings are read from history, never satisfied by executing

A field bound to an upstream node resolves against **what that node last
produced**, read from the newest completed `NodeRun` in this workflow — the
same source the binding picker already uses.

Resolution is per field, not per node. `resolveNodeInput` throws on the first
binding it cannot satisfy, which is right for a real run and wrong here: an
operator testing a node with fifteen configured fields and one unrun upstream
wants the fifteen filled in and a clear note about the one that is not.

**An unfillable binding is reported, never invented.** Fabricating plausible
upstream data would make the test pass for reasons the real run will not
reproduce. If the missing value was required, the failure names the upstream
node and says to run it once — rather than "expected string, received
undefined" against a field that is configured correctly.

## Consequences

Pressing Test on an unattached node creates exactly one job, changes no
workflow version, creates no run, and leaves you on the canvas. Verified
against the running stack: version 2 → 2, workflow runs 0 → 0, jobs +1.

The dock and inspector wording changed with the behaviour — "Save & inspect"
became "Run to inspect", because nothing is saved any more.

A test appears in job history like any other job, distinguishable by having no
`nodeRunId`. That is deliberate: a test that ran a tool against a live API had
real effects, and hiding it from history would hide those.
