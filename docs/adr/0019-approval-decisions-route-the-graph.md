# 19. An approval decision routes the graph

Status: accepted · amends [ADR 0016](0016-approval-is-an-engine-state.md)

## Context

ADR 0016 made a human gate an engine state: the orchestrator writes an
`ApprovalRequest`, marks the node `WAITING`, enqueues nothing, and the decision
resumes the node through the ordinary advance path. That part was right and is
unchanged.

Two things it did not anticipate:

**A decision was a boolean.** Approved resumed the node; rejected *failed* it,
on the reasoning that the engine already knows how to stop a run. That works
for two outcomes and cannot express a third. "Regenerate" — send this back to
the generator with a note about what to change — is the outcome a content
pipeline actually needs, and it is neither an approval nor a failure.

**A rejection reported a broken automation.** Failing the node fails the run,
so a person choosing "no" produced a red run with an error message. The
automation did exactly what it was built to do.

**And a waiting gate was invisible.** A parked node had no `Job` at all, so the
Jobs page — the operator's queue — could not show the one state that is waiting
on them.

## Decision

### Four decisions, and the graph routes on them

`ApprovalDecision` becomes `APPROVED · REJECTED · REGENERATE ·
CHANGES_REQUESTED`, plus `EXPIRED` and `CANCELLED` for outcomes nobody chose.

**Every decision now resumes the node.** The gate's `execute` shapes the
verdict into its output — `decision`, and the reviewer's `feedback` — and
*where the run goes next is the graph's business*, not the approval service's.

A `WorkflowEdge` gains an optional `when: string[]`: the values of the source's
`decision` output that this edge carries.

```
                  ┌── approved ────→ publish
   review ────────┼── regenerate ──→ generate
                  └── rejected ────→ (nothing)
```

Absent, an edge is unconditional — so **every saved graph keeps working and
`WORKFLOW_GRAPH_VERSION` does not bump**.

This is **not an expression language**. ADR 0007 chose typed bindings over
expressions and that still holds: `when` is set membership against one declared
output field, which `validateGraph` checks against the source tool's own
`outputSchema`. A value the source cannot emit is a red mark at save time
rather than a branch that silently never fires — the worst kind of routing bug,
because nothing errors.

A node whose every inbound edge is dead is **`SKIPPED`**, reusing the state that
already means "this will never run" and already folds into a `COMPLETED` run.
So a rejection ends a branch cleanly and the run completes, because the
automation worked.

Feedback reaches a downstream generator as an **ordinary binding** to
`feedback`. Not `{{approval.feedback}}`: a template syntax would be a second
way to reference upstream data, needing an evaluator and a sandbox, for
something the binding picker already does.

### A parked gate has a Job

The orchestrator now creates the node's `Job` row when it parks, in a new
`WAITING` status. It is **never enqueued** while waiting — the admission loop
scans `QUEUED` and the orphan sweep scans `RUNNING`/`RESERVED`, so neither sees
it — and it holds no worker slot and no reservation. ADR 0016's actual argument
is untouched; what it gains is visibility.

When the decision arrives that same row becomes `QUEUED`, which keeps
`Job.nodeRunId` unique and lets one Job span the node's whole life. **Its input
is rewritten at that moment**, and must be: the job was created before anyone
decided, so its stored input has no verdict in it. Left alone the worker runs
the gate with an absent decision and the tool reads that as a rejection — which
is exactly the bug this caused in testing, where every decision came out
`REJECTED` however the reviewer voted.

### Delivery is a provider, and the engine knows nothing about it

`HumanApprovalProvider` in `packages/approval-providers`, following
`ai-providers` and `email-providers`. `dashboard` and `discord` implement it;
Telegram or Slack would be a file and a registry entry.

Deliberately **not** `waitForDecision(id): Promise<Decision>` as sketched. A
promise resolving in six hours is the blocking model ADR 0016 removed —
something must hold it, and that something gets restarted. A provider
*delivers* decisions by calling the resolver: a Discord button click is an
event on a socket, and the durable state is the row throughout.

Discord connects over the **Gateway**, outbound. The Interactions webhook would
need a public HTTPS endpoint and this lab has none — the same reasoning that
ruled a tunnel out for Kaggle. The connection lives under the worker's existing
leader lock, because Discord permits one session per token.

Attachments are **pushed, never linked**, for the same reason: nothing here is
publicly reachable. Over the server's limit, a short downscaled preview is
generated with the ffmpeg arg builder and the message says so — for a
20-minute lofi MP4 against a 10 MB limit that is the normal path, not an edge
case.

## Consequences

Verified against the running lab: all four decisions route correctly, feedback
reaches a downstream node through a binding, an approval survives a restart of
both the API and the worker, a second click is refused by the existing
compare-and-swap, and the Jobs page shows `WAITING` with the count in stats.

The dashboard provider stays. It needs nothing configured, so a Discord outage
or a rotated token leaves every waiting run resolvable rather than stranded —
and it is the "web dashboard provider" that would otherwise have to be built.

The cost: `JobStatus` gained a value, and it exists in three places — the
Prisma enum, `JOB_STATUSES`, and `STATE_STYLES` in the dashboard. All three
move together, which the `db-migrate` skill already warns about and the type
checker enforces.
