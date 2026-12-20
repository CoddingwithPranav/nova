# The workflow engine

`packages/workflow-engine` — pure, dependency-free, and unit-tested against
plain data. No Prisma, no Redis, no tools.

That separation is the point. The rules about parallelism, merging and failure
are the hardest part of the system to get right, and keeping them free of I/O
means they can be tested exhaustively in milliseconds. The impure half — the
orchestrator in `apps/worker/src/orchestrator.ts` — only writes rows.

## The core function

```ts
planAdvance(graph, nodeStates) -> {
  start: WorkflowNode[],       // create jobs for these now
  skip: string[],              // these can never run
  runStatus: WorkflowRunStatus // what the run becomes
}
```

The orchestrator calls this, applies the plan, and stops. Everything else in
this document is a consequence of how the plan is computed.

## Readiness is a set, not a cursor

```ts
readyNodes(graph, states)   // every node whose predecessors have all COMPLETED
```

Returning a set is the whole of parallel support. A diamond's two middle
branches both come back from one call, and the caller starts both:

```
        ┌──▶ Time ───┐
Weather ┤            ├──▶ Logger
        └──▶ Echo ───┘
```

`readyNodes` after Weather completes returns `[Time, Echo]`. Whether they
actually run at the same moment is then the resource scheduler's business, not
the graph's — which is exactly the right split.

A merge node appears in the set only when **every** predecessor has COMPLETED,
so `Logger` above waits for both branches. Verified in
`packages/workflow-engine/src/execution.test.ts`.

## Failure stops the run

Once any node FAILS or is CANCELLED:

- **nothing further starts**, including independent branches — output from half
  a workflow is not something to trust;
- **every remaining PENDING node becomes SKIPPED**, not just the failed node's
  descendants.

That second rule matters. Skipping only descendants would leave an unrelated
branch PENDING forever, and the run would never reach a terminal state. Marking
them SKIPPED rather than FAILED keeps the distinction an operator needs: one
node broke, the rest were collateral.

## Folding the run's status

```ts
foldRunStatus(graph, states)
```

- any node not yet terminal → `RUNNING`
- all terminal, any `FAILED` → `FAILED`
- all terminal, any `CANCELLED` → `CANCELLED`
- otherwise → `COMPLETED`

A single failure fails the run even when other branches succeeded. Partial
success is still a broken automation.

## Idempotence

`planAdvance` reads only the current states. Replaying it after the plan was
applied produces an empty plan, because the nodes it would have started are no
longer PENDING. A duplicated queue message is therefore harmless.

The per-run Redis lock exists to stop two passes *interleaving* — reading the
same state and both deciding to start the same node. It is not what makes
correctness hold; the `(workflowRunId, nodeId)` unique constraint is the
backstop under it.

## Input resolution

```ts
resolveNodeInput(node, outputsByNodeId) -> Record<string, unknown>
```

Literals pass through; bindings are looked up by path. A binding that cannot
resolve throws `BindingResolutionError`, which the orchestrator records against
the node — with no job ever created, because the failure is in the graph rather
than in the tool.

Fields the node does not set are **omitted**, not sent as `undefined`, so the
tool's own Zod defaults still apply.

## Running part of a graph

```ts
subgraphFor(graph, nodeId)
```

Keeps the node and everything it depends on; drops siblings and descendants.
"Test this node" and "run from here" execute the same engine on a smaller graph
rather than a second code path that could disagree with the real one.

```
a ──▶ b ──▶ d          subgraphFor(graph, 'b')  ->  a ──▶ b
 └──▶ c ──▶ d
```

## Test coverage

`packages/workflow-engine` has 41 tests. The ones worth knowing about:

- sequential chain advances one node at a time
- fan-out returns both branches in a single call
- a merge holds until every branch completes
- a failure skips everything remaining, including independent branches
- a run whose remaining nodes are all doomed settles rather than hanging
- replaying an applied plan produces nothing
- binding resolution, including array indices and missing paths
- a cycle is reported alone, without cascading binding noise

```bash
pnpm --filter @homelab/workflow-engine test
```
