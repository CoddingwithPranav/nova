# Nova: a self-hosted AI agent and workflow platform

**Say what you want in plain words. Nova picks the tools, builds a workflow, checks it, runs it, and stops to ask a person before anything spends money, publishes or deletes.**

[![Nova and super-claude, screen-recorded running: 2 min 15 s with timestamps](docs/media/screens/workflow-editor.jpg)](https://coddingwithpranav.github.io/cv/deep-dive/#walkthrough)

▶ **[Watch it running](https://coddingwithpranav.github.io/cv/deep-dive/#walkthrough)**: a 2-minute screen recording with chapter timestamps (Nova is the first 1 min 40 s). There's also a 24-second [before-and-after film](https://coddingwithpranav.github.io/cv/media/clip-02-nova.mp4).

Built by **[Pranav Mishra](https://coddingwithpranav.github.io/cv/)** from August to December 2026. It ran on an Oracle Cloud ARM server, handling scheduled work every day.

---

## What it does

| | |
|---|---|
| **An agent that plans** | Nova reads the manifest of 120+ tools, turns a sentence into a workflow graph, and checks it with the validator the visual editor uses. It repairs its own mistakes before anything runs. Streaming tool calls over SSE, RAG over pgvector, and MCP servers with per-tool *off / ask / auto* policies. |
| **Workflows you can see** | A visual DAG editor ([React Flow](https://reactflow.dev)). Node forms are generated from each tool's Zod schema, and outputs bind to inputs through a typed picker, not string templates. Branches run in parallel, and a merge waits for all of them. |
| **One definition per tool** | A tool is one `defineTool({...})`. From it you get a manual run form, a workflow node, an API endpoint, resource reservations, retries, logs and history. 127 tool definitions ship. |
| **People in the loop** | Approval is a state of the engine, not a UI trick. A run waits for *Approve / Reject / Regenerate / Request changes*, and the decision can route the graph. |
| **Scheduling that respects the machine** | Nothing is queued until its CPU, RAM and VRAM are reserved, in one atomic Redis script. Schedules are database rows that a leader-elected loop fires exactly once, across restarts and daylight-saving changes. |
| **Safe by default** | Credentials are encrypted at rest and referenced by id. All outbound HTTP goes through one guarded client (SSRF, size and redirect limits). Coding agents (Claude Code, Codex) run in throwaway Docker sandboxes with no internet. |
| **AI through your own accounts** | A Python gateway drives signed-in Gemini, ChatGPT, Flow, YouTube Studio and other web apps in a real Firefox. It exposes them as one local API, with OpenAI-compatible endpoints included. |
| **A phone app** | An Expo / React Native client: chat with Nova by voice, approve steps, see runs. |
| **A public demo mode** | `DEMO_MODE=true` puts a deny-by-default route policy, a tool allowlist enforced in the worker, per-IP and daily quotas, and a nightly reset in front of the platform ([scripts/demo](scripts/demo/README.md)). |

<p>
<img src="docs/media/screens/ask-nova.jpg" width="49%" alt="Ask Nova: the agent's home screen">
<img src="docs/media/screens/tools.jpg" width="49%" alt="The tool catalog">
<img src="docs/media/screens/workflow-run.jpg" width="49%" alt="A workflow run: four nodes completed">
<img src="docs/media/screens/approval.jpg" width="49%" alt="A step waiting for human approval">
</p>

## Architecture

```mermaid
flowchart LR
  user([Person: web or phone]) --> dash[Dashboard<br/>Next.js 16]
  user --> mobile[Mobile app<br/>Expo]
  dash -- REST + SSE --> api[API<br/>NestJS 11 · Better Auth]
  mobile --> api
  api --> pg[(PostgreSQL 18<br/>+ pgvector)]
  api --> redis[(Redis 8<br/>BullMQ)]
  api -- plans with --> agent[Nova agent loop<br/>tool calling · RAG · MCP]
  redis --> worker[Worker<br/>orchestrator · resource scheduler]
  worker -- tool.execute --> tools[127 tools]
  tools --> gw[AI gateway<br/>Python · FastAPI · Firefox]
  tools --> sandbox[Coding-agent sandboxes<br/>Docker, no network]
  tools --> store[(Artifacts<br/>local disk or S3)]
  worker --> pg
```

How a run moves:

```
POST /workflows/:id/run     a WorkflowRun and PENDING NodeRuns, returns at once
      │
orchestrator (worker)       planAdvance(graph, states)   ← pure function, unit-tested
      │
each ready node becomes an ordinary Job                   ← the key decision (ADR 0005)
      │
resource scheduler          reserve, then enqueue          QUEUED → RESERVED
      │
tool worker                 tool.execute(input, ctx)       RUNNING → COMPLETED
      └── enqueues the next advance
```

Because a node run *is* a job, every node gets queueing, cancellation, progress, artifacts, retries and history for free.

## Decisions, written down

43 architecture decision records live in [`docs/adr/`](docs/adr). A few that shaped the system:

- [0005 A node run is a job](docs/adr/0005-a-node-run-is-a-job.md): one execution path for everything.
- [0006 A budget ledger over live GPU readings](docs/adr/0006-budget-ledger-over-live-gpu-readings.md): reserve before running, don't guess from sensors.
- [0007 Typed bindings over expressions](docs/adr/0007-typed-bindings-over-expressions.md): no template strings between nodes.
- [0013 A trigger is a tool](docs/adr/0013-a-trigger-is-a-tool.md) and [0014 Schedules are rows the leader polls](docs/adr/0014-schedules-are-rows-the-leader-polls.md).
- [0016 Approval is an engine state](docs/adr/0016-approval-is-an-engine-state.md) and [0019 Approval decisions route the graph](docs/adr/0019-approval-decisions-route-the-graph.md).
- [0028 An outage parks, a refusal is rewritten](docs/adr/0028-an-outage-parks-a-refusal-is-rewritten.md): how failures are classified.
- [0037 Nova is a loop over the manifest](docs/adr/0037-nova-is-a-loop-over-the-manifest.md) and [0039 Nova reaches MCP servers](docs/adr/0039-nova-reaches-mcp-servers.md).

## Stack

| Layer | Choice |
|---|---|
| Dashboard | Next.js 16 · React 19 · Tailwind 4 · TanStack Query · @xyflow/react |
| API | NestJS 11 · Better Auth · SSE · OpenAPI |
| Worker | Node 24 · BullMQ · workflow orchestrator · resource scheduler |
| Data | PostgreSQL 18 + pgvector · Prisma 7 · Redis 8 · S3-compatible storage |
| Agent | Tool-calling loop · embeddings + RAG · MCP client |
| Gateway | Python 3.14 · FastAPI · Playwright / Firefox |
| Mobile | Expo · React Native |
| Monorepo | pnpm workspaces · Turborepo · TypeScript 5.9 |

About 240,000 lines of TypeScript and 50,000 lines of Python, with 360 test files.

## Run it locally

Requires Node 24 (`nvm use`), pnpm 11 and Docker.

```bash
pnpm install
pnpm infra:up      # postgres on 5434, redis on 6380
pnpm tools:init    # .env, resource budget, migrations, tool registry, health checks
pnpm dev           # dashboard :3000, API :3001, worker
```

Open http://localhost:3000, create the first account, then run **Current Weather** from the Tools page. It needs no API key, so it proves the whole pipeline in one click. Production images: `docker compose -f docker/compose.yml up --build` (see [docs/deployment.md](docs/deployment.md)).

## Add a tool

```ts
export const myTool = defineTool({
  id: 'my.tool',
  name: 'My Tool',
  version: '1.0.0',
  description: 'One line. It shows on the card and under the node title.',
  category: 'image',
  inputSchema: z.object({ prompt: z.string().describe('What to generate') }),
  outputSchema: z.object({ artifactKey: z.string() }),
  resources: { vramMb: 8000, cpuCores: 4 },   // what the scheduler reserves
  timeoutMs: 10 * 60_000,
  retry: { attempts: 2, backoffMs: 5000 },
  async execute(input, ctx) { /* … */ },
});
```

Register it in `packages/tool-registry` (one line), and it can be listed, validated, run, scheduled and used as a node. The full walkthrough is in [docs/create-your-first-tool.md](docs/create-your-first-tool.md).

## Repository layout

```
apps/api            NestJS: auth, tools, jobs, workflows, runs, approvals, Nova, demo policy
apps/dashboard      Next.js operations console and visual editor
apps/worker         admission loop, tool worker, workflow orchestrator, demo gate
apps/mobile         Expo client: voice, approvals, runs

packages/agent            Nova's planning loop
packages/workflow-engine  pure DAG logic: no database, no queue, no tools
packages/scheduler        resource budget, atomic ledger, admission policy
packages/tool-sdk         ToolDefinition, ToolContext, manifest
packages/mcp              MCP client and per-tool policies
packages/embeddings       vectors for RAG
packages/credentials      the encrypted vault
packages/http-client      the one guarded outbound client
…and 21 more (providers, storage, queue, db, shared contracts)

tools/        34 tool packages (127 definitions)
gateway/      the Python AI gateway
docker/       compose files and images
docs/         one page per feature, plus docs/adr
```

## Working with Claude Code

I built Nova with Claude Code as a pair. I designed the architecture, wrote the decision records, and reviewed every change. [`CLAUDE.md`](CLAUDE.md) holds the rules the agent works under, and [`.claude/skills/`](.claude/skills) has the project skills: `add-tool`, `db-migrate`, `stack-versions` and `homelab-ops`.

## Notes

- This repository is a fresh public copy of a private one: its history starts at publication. Account names and server details were replaced with placeholders.
- The gateway works through accounts you sign in to yourself. Automating a web app can break its terms of service, so check them before pointing the gateway at an account you care about.
- No license has been chosen yet, so all rights are reserved. If you'd like to use part of it, open an issue.
