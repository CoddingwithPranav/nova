# AI Home Lab: overview (read this first)

This is the entry point to a four-file guide for **AI Home Lab**, the
TypeScript monorepo in this repository (branch `automation-platform`). Read
this file first, then whichever of the other three you need.

---

## TLDR

- **What it is:** a self-hosted "operations console" that runs AI tools as
  **background jobs**, chains them into **visual workflows** (DAGs), and
  schedules everything against a **declared resource budget** (CPU, RAM, VRAM,
  GPU slots, account pools). It's TypeScript throughout: Next.js dashboard,
  NestJS API, a Node worker, Postgres, Redis/BullMQ, and MinIO (S3).
- **The idea that holds it together:** *one tool definition produces
  everything else.* A single `ToolDefinition` (a Zod input/output schema plus
  `execute`) gives you the manual run form, the workflow node, the API
  capability, the resource reservation, retries, logs, and history. Nothing
  about a tool is written down twice.
- **What it runs:** 46 registered tools. There are plain utilities (HTTP,
  search, email, RSS, screenshot/PDF, ffmpeg), GPU generation on **Kaggle**
  notebooks, and 15 nodes that reach **Gemini, Google Flow (Veo), ChatGPT,
  and Qwen** through personal signed-in web accounts. None of
  those five services has a public API.
- **How the no-API providers are reached:** a separate FastAPI server, the
  **gateway** (vendored at `gateway/`, the `gateway` container), drives signed-in
  browsers. This lab talks to it only over HTTP, through a typed client
  (`packages/apiwrapper-providers`).
- **What it automates end to end:** content pipelines. For example, *one
  theme → idea → music + video + thumbnail in parallel → ffmpeg assembly →
  human approval (dashboard or Discord) → private YouTube upload*. A pipeline
  can start on a schedule, from a webhook, or by hand.
- **What makes it safe to leave running:** retries go back through admission,
  a paid-for render is *resumed* rather than re-ordered, a failed node skips
  only its own descendants, and nothing is published without an approval.
- **After reading all four files you can:** set the lab up locally, run any
  tool or workflow, add a tool, extend the gateway client, deploy to an Ubuntu
  host, and debug a failed run.

---

## Main motive

> **Turn AI tools, including ones that have no public API, into scheduled,
> capacity-aware, recoverable background jobs that can be composed into
> workflows. Define each tool once and never describe it again.**

The specific pain points it removes:

| Before | With the lab |
|---|---|
| Every AI tool needed its own script, its own form, its own retry loop and its own logs. | One `ToolDefinition` generates the form, the node, the API route, validation, retries and history (`docs/adr/0008`). |
| Two GPU jobs on one card both checked "is VRAM free?", both started, and both crashed. | Resources are **reserved** from a declared budget through one atomic Redis Lua script *before* anything is queued (`docs/adr/0006`). |
| Gemini, Flow, Qwen and ChatGPT can only be used by clicking in a browser. | The gateway drives the browsers. The lab submits jobs, polls them, and pulls the files into its own storage. |
| A content video meant typing one theme into four generators, then a title, then a description, then uploading by hand. | The `idea.generate` node turns one theme into every downstream prompt. A template runs the whole pipeline and stops at a human review. |
| A crash, deploy, or flaky provider threw away 15 minutes of quota. | A gateway job id is checkpointed the moment it's issued, so a retry resumes the paid render (`docs/adr/0023`). A failed branch doesn't cancel its siblings (`docs/adr/0022`). |

The same motive appears at the top of every file in this guide, because each
detail in them serves it.

---

## Who this is for

- **The operator.** One person (the repo owner) running a home lab or a small
  cloud VM who wants AI generation and publishing to run unattended. Access
  control is deliberately minimal: there are no roles, and every signed-in
  principal can do everything (`docs/security.md`).
- **Developers extending it.** Adding a tool, a provider, a gateway route, or
  a workflow template. The repo is built so that each of those is a package or
  a registry line, never a redesign.
- **Not intended for:** multi-tenant SaaS use. Ownership columns exist but
  nothing filters on them. It's also not suited to anyone who can't keep a
  desktop with signed-in browser sessions online for the gateway nodes.

---

## High-level architecture

```mermaid
flowchart LR
  subgraph Operator
    UI[Dashboard<br/>Next.js :3000]
    CLI[Scripts / API keys<br/>curl, pnpm scripts]
    HOOK[Webhook caller]
    DISC[Discord reviewer]
  end

  subgraph Lab["AI Home Lab (this repo)"]
    API[API<br/>NestJS :3001]
    subgraph Worker["Worker process (apps/worker)"]
      SCHED[Admission loop<br/>+ schedule dispatcher]
      ORCH[Workflow orchestrator<br/>planAdvance — pure DAG]
      TW[Tool worker<br/>tool.execute&#40;input, ctx&#41;]
    end
    REG[(Tool registry<br/>46 ToolDefinitions)]
    PG[(Postgres :5434<br/>source of truth)]
    RD[(Redis :6380<br/>BullMQ + resource ledger)]
    S3[(MinIO :9100<br/>artifact bytes)]
  end

  subgraph Wrappers["API wrapper layer (packages/*-providers)"]
    GWC[apiwrapper-providers<br/>gateway client]
    AIP[ai-providers<br/>Groq, Cloudflare]
    SP[search / stock / email providers]
    KG[kaggle client]
    HTTP[http-client<br/>guarded ctx.http]
  end

  subgraph External
    GW[gateway container<br/>FastAPI :8000]
    WEB[Gemini · Flow · Qwen<br/>ChatGPT · AI Mode]
    KAG[Kaggle GPU notebooks]
    SAAS[Groq, Serper, Pexels,<br/>YouTube, SMTP …]
  end

  UI --> API
  CLI --> API
  HOOK --> API
  DISC <--> SCHED
  API --> PG
  API --> REG
  SCHED --> RD
  SCHED --> PG
  ORCH --> PG
  RD --> TW
  TW --> REG
  TW --> S3
  TW --> Wrappers
  GWC --> HTTP
  AIP --> HTTP
  SP --> HTTP
  KG --> HTTP
  HTTP -->|Cloudflare Tunnel in prod| GW
  GW -->|Playwright / Chrome extension| WEB
  HTTP --> KAG
  HTTP --> SAAS
```

How the three topics in this guide relate:

```
 tools.md          workflow.md                         gateway.md
 ────────          ───────────                         ──────────────
 ToolDefinition ─▶ a node in a WorkflowVersion graph
 (46 of them)      │
                   ▼
                   orchestrator makes each ready node an ordinary Job
                   │
                   ▼
                   scheduler reserves resources / a pool lane, then enqueues
                   │
                   ▼
                   worker runs tool.execute(input, ctx) ──▶ ctx.http ──▶ provider wrapper
                                                                         (gateway client,
                                                                          ai-providers, kaggle…)
                                                                         │
                                                                         ▼
                                                                         external API / gateway
```

- **Tools** are the units of work: every node, and also every operator
  script and CLI.
- **Workflows** are DAGs of tools. The engine is pure logic, and every node
  execution reuses the job pipeline (`docs/adr/0005`).
- **API wrappers** are the provider packages a tool calls to reach an outside
  service. By rule, a tool may depend on provider packages, `tool-sdk` and
  `shared`, but never on infrastructure (`db`, `queue`, `storage`,
  `http-client`). It gets those through `ToolContext`.

---

## The five-minute start

```bash
nvm use                 # Node 24 (.nvmrc)
pnpm install            # pnpm 11
pnpm infra:up           # postgres :5434, redis :6380, minio :9100/:9101
pnpm tools:init         # .env, resource budget, migrations, registry, health (idempotent)
pnpm dev                # dashboard :3000, API :3001, worker
```

Open <http://localhost:3000>, create the operator account, and run **Weather**
(`weather.current`) from the Tools page. It needs no API key, so one click
exercises the whole pipeline.

---

## Quick links

| File | What it covers |
|---|---|
| [`tools.md`](tools.md) | Every operator CLI and script (`tools:init`, `kaggle:probe`, `verify:gateway`, `deploy.sh`, …) and the catalogue of all 46 tool nodes: how to run each, inputs and outputs, examples, failure modes. |
| [`workflow.md`](workflow.md) | How a workflow run moves from trigger to finished output, a worked example of the lofi content pipeline, triggers and schedules, approvals, configuration, and deployment (local, Docker, Oracle VM, gateway tunnel, rollback, monitoring). |
| [`gateway.md`](gateway.md) | The gateway client (`packages/gateway-providers`) in depth: interface, auth, request/response examples, error classification, resume/checkpoint, and how to add a route. Also the other provider wrappers (AI, search, stock, email, Kaggle, guarded HTTP). |

For deeper detail, the repo's own index is `docs/README.md`, and the
decisions are recorded in `docs/adr/0001` through `docs/adr/0023`.

---

## Where the repo's existing docs disagree with the code

These came up while writing this guide. In each case the **code** is what's
described in these four files.

| Topic | Existing doc says | Code says |
|---|---|---|
| Orphaned jobs on worker start | `docs/workflow-execution.md` and `docs/debugging-workflows.md`: jobs with expired leases are *failed*. | `apps/worker/src/recovery.ts` and `CLAUDE.md`: they go back to `QUEUED` and are retried through admission, within the tool's attempt budget. |
| Backup before deploy | `docs/server-operations.md`: "`homelab backup` runs before each deploy". | `cmd_deploy` in `scripts/deploy.sh` never calls `cmd_backup`. Run `homelab backup` yourself before deploying. |
| Gateway poll interval | `.env.example`: 5 s default. | `pollIntervalMs()` in `packages/apiwrapper-providers/src/jobs.ts`: 10 s, ±30 % jitter. |
| Gateway video retries | `docs/tools/gateway.md`: "two attempts on every media node". | Flow and Qwen video nodes use `retry: { attempts: 3 }`. Image, music, and Gemini video use 2. |
| "Test node" | `docs/debugging-workflows.md`: runs the node *and its ancestors*. | ADR 0017 and `CLAUDE.md`: a node test is a bare Job for that node alone. Running a branch is `POST /workflows/:id/run` with `onlyNodeId`. |
| Tool count | `README.md`: "Thirteen ship today", and it lists human-approval nodes as not yet built. | `packages/tool-registry` registers 46 tools, including `approval.request`. |
| CI/CD | none | The repo has no `.github/` or other CI configuration. Checks are run locally with `pnpm turbo build typecheck lint test`. |
