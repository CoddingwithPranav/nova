# 5. A workflow node's execution is an ordinary Job

Status: accepted

## Context

Adding workflows meant deciding how a node actually executes. The obvious
alternative was a separate execution path: the orchestrator calls the tool
directly, or enqueues a distinct "node" queue with its own worker.

That path would need its own resource admission, its own cancellation, its own
progress streaming, its own artifact handling, its own retry classification, and
its own history — all of which the job pipeline already had, working.

Two implementations of the same thing drift. The second one is always the one
that has not yet learned about the bug the first one fixed.

## Decision

A node execution **is** a `Job` row, carrying a nullable `nodeRunId`.

`NodeRun` remains a separate table because it answers a different question: it
is the node's place in the DAG, and it can be `PENDING` or `SKIPPED` without any
job existing. A retry creates a second Job against the same NodeRun.

The orchestrator therefore never executes anything. It resolves a node's input,
creates a Job row, and stops.

## Consequences

Workflow nodes inherit, with no additional code:

- resource-aware admission against the same budget as manual runs;
- cooperative cancellation through the same Redis flag and `ctx.signal`;
- progress streaming to the dashboard;
- artifact storage;
- retry classification and exponential backoff;
- the log trail with correlation ids;
- execution history.

A tool cannot behave differently as a node than it does when run by hand, because
there is only one path. That makes the manual run page a genuine debugging tool:
if the same input succeeds there and fails as a node, the difference is the
binding, not the tool.

The scheduler treats a workflow node exactly like any other job, which is what
makes a mixed pipeline — a GPU node next to three API calls — schedule sensibly
without the engine knowing anything about GPUs.

The cost is one extra table and one join to answer "which run did this job belong
to". Cheap, and it keeps the Job row free of graph semantics.
