# 13. A trigger is a tool

Status: accepted

Amends `0008-node-generation-is-derived-not-registered`.

## Context

Webhook and schedule triggers had to be added. A trigger is not obviously a
tool: it does no work, consumes no resources, and produces its output by being
handed a payload rather than by computing one.

The natural implementation is a new node kind. Give the orchestrator a
`TriggerDefinition` registry, and when it meets a trigger node, seed the
`NodeRun` as `COMPLETED` with the run's `triggerPayload` and move on. No job, no
queue, no admission.

## Decision

A trigger is an **ordinary `ToolDefinition`**, registered in
`packages/tool-registry` beside every other tool, whose `execute` returns the
payload it was given. `ToolDefinition` gains one optional field:

```ts
trigger?: { kind: 'WEBHOOK' | 'SCHEDULE' | …; payloadField: string; mustBeRoot?: boolean }
```

The orchestrator merges `run.triggerPayload` into that field during input
resolution — which is precisely what ADR 0005 says the orchestrator does — and
`validateGraph` gains two rules: a trigger must be a graph root, and a graph may
hold at most one trigger of each kind.

### Why not the registry

The `TriggerDefinition` version is disqualified twice over. It is a second place
a node is described, which ADR 0008 exists to prevent. And an orchestrator that
completes a node without creating a Job is a second execution path, which is
what ADR 0005 exists to prevent.

What it buys is one database row and about half a second of admission latency
per triggered run. That is not a trade worth making.

### What the ordinary path buys back

Everything works with no new code: the binding picker reads the trigger's
`outputSchema` like any other node's, graph validation needs no new concept,
and cancellation, retries, the run view and the log trail all apply.

One thing more, and it is the part that decided it: **the payload lands in
`Job.input`**. "What did the webhook actually send" is answerable from the job
detail page that already exists, and re-running that job replays the request.
Putting the payload on `ToolContext` instead would have worked and would have
thrown both away.

## Consequences

**A node's output schema may now be looser than its bindings.** A webhook's body
is whatever the caller sends, so the trigger declares `body` as `unknown`.
`hasOutputPath` already accepts a path into a schema it cannot see into, so
`body.customer.email` validates at save and resolves at run. This is a genuine
widening of "nodes are derived from tools" — the *shape* is still the tool's,
but the useful paths within it are the operator's — and it is why this amends
ADR 0008 rather than merely citing it.

**Triggers cost a no-op job each.** Visible in the job list, counted in history,
and admitted through the scheduler reserving nothing. That is the price, and it
is the same price every other uniformity in this system charges.

**The webhook route is the first unauthenticated route besides `/health`.** It
authenticates by token and optionally by HMAC signature rather than by session.
See `docs/triggers.md` for what that route does to earn it.

## Amendment (2026-09-12)

The schedule trigger tool was removed. A schedule is a per-workflow setting
(`WorkflowSchedule`, ADR 0014) with its own time picker in the editor header,
and a run it starts begins at the graph's roots with the firing payload on the
run. Keeping a Schedule *node* meant describing the same thing in two places
and left graphs whose downstream bindings depended on a node that did nothing.
Webhook remains a trigger tool: its payload is genuinely the node's output.
