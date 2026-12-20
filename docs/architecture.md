# Architecture

A self-hosted lab that runs tools as background jobs, composes them into
workflows, and schedules all of it against the machine's actual capacity.

The organising idea: **one tool definition produces everything else.** Register
a tool and you get a manual run form, an automation node, an API capability, a
resource reservation, retry handling, a log trail, and execution history —
without writing any of them.

## Layers

```
Dashboard  ──HTTP/SSE──▶  API  ──▶  Postgres        (definitions, history, truth)
                           │
                           └──▶  Redis              (queue, event bus, resource ledger)
                                   │
                                   ▼
                                 Worker
                                   ├── admission loop   which jobs may start
                                   ├── tool worker      runs them
                                   └── orchestrator     advances workflows
                                        │
                                        ▼
                                   Tool runtime  ──▶  local code · HTTP service · container
```

The API never executes a tool. The worker never decides what a tool does. The
workflow engine never learns what any individual tool is for.

## Packages

```
apps/dashboard          Next.js operations console
apps/api                NestJS — auth, tools, jobs, workflows, runs, logs, monitoring
apps/worker             admission loop + tool worker + workflow orchestrator

packages/shared         Zod contracts every app compiles against
packages/db             Prisma schema and client — the only importer of @prisma/client
packages/tool-sdk       ToolDefinition, ToolContext, manifest resolution, registry
packages/storage        StorageAdapter implementations, object keys, provider config
packages/tool-registry  The single registration point
packages/workflow-engine  Pure DAG logic — no database, no queue, no tools
packages/scheduler      Resource budget, atomic ledger, admission policy
packages/queue          BullMQ + Redis wiring

tools/*                 One package per tool
scripts/tools-init.ts   `pnpm tools:init`
```

### Dependency direction

`apps/*` may depend on `packages/*` and `tools/*`. `packages/*` never depend on
`apps/*`. `tools/*` depend only on `tool-sdk` and `shared`. **Nothing but
`packages/db` imports `@prisma/client`**, and **nothing but `packages/storage`
imports an object-storage SDK** — `tool-sdk` carries the `StorageAdapter`
interface but no implementation, so a tool never acquires one to satisfy a type.

`workflow-engine` and `scheduler` depend on `shared` and nothing else in the
repo. That is deliberate: both encode the rules that are hardest to get right,
and both are therefore unit-tested against plain data rather than a running
system.

## The path a job takes

```
POST /jobs                    row written, status QUEUED, returns immediately
      │
      ▼
admission loop (worker)       every 500ms, under a Redis leader lock
      │  planAdmission(budget, live leases, waiting jobs)
      │  ledger.reserve()  ← one atomic Redis script
      ▼
status RESERVED               resources are claimed; only now is it enqueued
      │
      ▼
BullMQ homelab-jobs
      │
      ▼
tool worker                   status RUNNING
      │  tool.execute(input, ctx)
      │    ├── ctx.reportProgress → Redis pub/sub → SSE → dashboard
      │    ├── ctx.saveArtifact   → storage + artifact row
      │    └── ctx.signal         → cancellation and timeout
      ▼
status COMPLETED / FAILED / CANCELLED
      │
      └── lease released, always, on every path
```

And back out again, when someone wants the file:

```
Files page
      │  GET /artifacts            cursor page, filters, search
      ▼
artifact rows                     never carrying storageKey
      │  GET /artifacts/:id/content
      ▼
StorageAdapter.read(key, range?)  authenticated, ranged, ETagged, streamed
      │
      ▼
browser viewer                    image, video, audio, PDF, text — or a download
```

The read path is documented in [artifacts.md](artifacts.md); why the bytes go
through the API rather than a static mount is
[ADR 0009](adr/0009-artifact-bytes-stay-behind-the-api.md).

Nothing reaches BullMQ until its resources are reserved, so a job sitting in the
queue is a job the machine can actually run. `WORKER_CONCURRENCY` caps how many
admitted jobs one process handles at once; it is not what stops two GPU jobs
colliding. See [resource-scheduler.md](resource-scheduler.md).

## The path a workflow takes

```
POST /workflows/:id/run       WorkflowRun + one PENDING NodeRun per node
      │                       returns { runId } immediately
      ▼
BullMQ homelab-workflow       an "advance" message
      │
      ▼
orchestrator (worker)         under a per-run lock
      │  planAdvance(graph, node states)  ← pure, from workflow-engine
      │    ├── start:  resolve inputs, create Job rows
      │    ├── skip:   mark nodes that can never run
      │    └── status: fold the run's state
      ▼
each started node is an ordinary Job              ← the load-bearing decision
      │
      ▼
when a node job finishes, the worker enqueues another advance
```

A node execution **is** a Job. That single choice is why workflow nodes inherit
queueing, resource admission, cancellation, progress, artifacts, retries and
history without any of it being reimplemented — see
[ADR 0005](adr/0005-a-node-run-is-a-job.md).

Advance is idempotent: it re-derives the plan from current state, so a
duplicated queue message produces an empty plan rather than a second execution.
The lock only stops two passes interleaving; it is not what makes correctness
hold.

## Where truth lives

| Thing | Home | Why |
|---|---|---|
| Tool behaviour | code (`ToolRegistry`) | a tool is a program, not a row |
| Tool enabled flag, last health | Postgres `tool` | operator state, not behaviour |
| Workflow definition | Postgres `workflow_version` | immutable, versioned, exportable |
| Run and node state | Postgres `workflow_run`, `node_run` | history must outlive Redis |
| Job state, logs, artifacts | Postgres | BullMQ evicts completed jobs on a timer |
| Queue entries | Redis | transport |
| Resource reservations | Redis (hot) + Postgres (mirror) | reservation must be atomic; the record must be durable |
| Events | Redis pub/sub | notification, never the record |

**The database is the source of truth; Redis is transport.** See
[ADR 0002](adr/0002-database-is-the-source-of-truth.md).

## Ports

Dashboard 3000 · API 3001 · Postgres **5434** · Redis **6380**. The data ports
are offset because 5432/5433 and 6379 are commonly already taken.

## What this architecture is built to absorb

Adding the tenth, fiftieth or hundredth tool should cost a package, not a
redesign. Concretely, none of these require touching the automation layer:

- a tool that shells out to a container instead of calling an HTTP API
- a tool that needs 14 GB of VRAM
- a tool whose retry would duplicate an external side effect
- a tool with a nested output that other nodes bind into

What *would* require design work is listed under "deferred" in the repo README:
Docker-isolated tool runtimes, MCP, an orchestrator agent, and triggers beyond
manual and API.
