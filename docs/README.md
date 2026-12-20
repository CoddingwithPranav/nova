# Documentation

Every feature has a page. Start with the architecture, then follow whichever
thread you need.

## Start here

| Page | What it covers |
|---|---|
| [architecture.md](architecture.md) | The whole picture: layers, dependency rules, and the path from a request to an artifact |
| [create-your-first-tool.md](create-your-first-tool.md) | The ten steps from empty folder to a tool running inside a workflow |

## Guide

A four-part walkthrough of the whole lab, meant to be read in order. Start with the overview.

| Page | What it covers |
|---|---|
| [guide/00-overview.md](guide/00-overview.md) | What the lab is, the idea that holds it together, and where to read next |
| [guide/tools.md](guide/tools.md) | The operator CLIs and scripts, and the registered tool nodes |
| [guide/workflow.md](guide/workflow.md) | How a run executes, a content pipeline end to end, configuration and deployment |
| [guide/gateway.md](guide/gateway.md) | The gateway client and the smaller provider wrappers every tool calls |

## Tools

| Page | What it covers |
|---|---|
| [tool-contract.md](tool-contract.md) | Every field of `ToolDefinition`, its default, and what it drives |
| [tool-manifest.md](tool-manifest.md) | Manifest resolution, discovery, and versioning |
| [resource-requirements.md](resource-requirements.md) | Declaring CPU/RAM/GPU/VRAM, and how to pick the numbers |
| [manual-execution.md](manual-execution.md) | Running a tool by hand, and why it is the same code path as automation |
| [tools-init.md](tools-init.md) | What `pnpm tools:init` does and its idempotency guarantees |
| [nodes.md](nodes.md) | The nodes that ship, their provider abstractions, and their limits |
| [tools/](tools/README.md) | One page per tool domain: purpose, inputs, outputs, credentials, limits |
| [tools/gateway.md](tools/gateway.md) | Deep research, image, video and music through personal web accounts, via the gateway container |
| [tools/product.md](tools/product.md) | Digital products: problem finder, outline, workbook, template, mini app, PDF layout, quality check, improvement agent, packaging, promo pictures and posts |
| [coding-agents.md](coding-agents.md) | Claude Code and Codex on your subscriptions, in sandboxes, with previews |
| [workboard.md](workboard.md) | Workboard: the lab's shared project board — cards, statuses, boards, reports, quick capture |
| [momentum.md](momentum.md) | Momentum: the private growth adventure — quests, XP that never drops, Quick Reset AI, the Guide |
| [editor.md](editor.md) | The CapCut-style editor: timeline, preview, AI actions, export as a Job |
| [account-recovery.md](account-recovery.md) | Automatic account checks: green/yellow/red, Auto switches, re-checks in quiet gaps — never a sign-in |
| [ideas-studio.md](ideas-studio.md) | The Ideas page: research, your own ideas, storyboards, open in the editor |
| [long-story.md](long-story.md) | A ten-minute animated story: written, checked by a story editor, approved by you, then rendered against character sheets |
| [lofi.md](lofi.md) | A peaceful ~20-minute lofi mix: planned, seven distinct tracks, a looping character, chapters |
| [remake-mix.md](remake-mix.md) | Trending songs remade: ~40 minutes of original songs written from what each chart song is about (never its words), one voice, ChatGPT pictures animated by Omni |
| [browser-publishing.md](browser-publishing.md) | Posting automatically through YouTube Studio and Meta Business Suite as you: channels, every setting, analytics, pacing |
| [growth-plan.md](growth-plan.md) | The growth plan: measured outliers (learnt from ViralMint) and where the effort goes — digital products, organic selling, the channels |
| [upload-kit.md](upload-kit.md) | What to paste where, on the approval card, for posting by hand |
| [tools/antigravity.md](tools/antigravity.md) | Chat and a quota gate on a signed-in Google Antigravity account, the scene-video render, the chat workspace, and the OpenAI-compatible `/v1` surface |

## Automation

| Page | What it covers |
|---|---|
| [node-generation.md](node-generation.md) | How a tool becomes a node with no second implementation |
| [workflow-schema.md](workflow-schema.md) | The graph JSON, literals vs bindings, export/import, versioning |
| [workflow-engine.md](workflow-engine.md) | Dependency resolution, parallel branches, merges, skips |
| [workflow-execution.md](workflow-execution.md) | Definition vs execution, runs and node runs, cancellation, retries |
| [approvals.md](approvals.md) | Human gates: four decisions, routing on them, and Discord |
| [templates.md](templates.md) | The template gallery — empty since 2026-09-27, and how a new template is added and kept honest |
| [nova.md](nova.md) | The lab's own agent: ask for something, it writes the graph and asks before spending; its account, model and MCP servers |
| [mobile.md](mobile.md) | The Android app: Nova by voice through Bluetooth earbuds, her agent cards, Performance, Files and every theme |
| [nova-voice.md](nova-voice.md) | Nova speaks and hears only on the phone: the on-device models, the text-only protocol, the measurements |

## Execution

| Page | What it covers |
|---|---|
| [queue.md](queue.md) | BullMQ topology, the two queues, stalled-job recovery |
| [resource-scheduler.md](resource-scheduler.md) | The budget, the atomic ledger, admission policy, priority and aging |
| [events.md](events.md) | The event vocabulary, the Redis channel, the SSE bridge |
| [logging.md](logging.md) | Structured log fields, correlation ids, the Logger node, redaction |
| [monitoring.md](monitoring.md) | The resource monitor, and what the System dashboard does and does not show |
| [channels.md](channels.md) | Comparing several accounts on one platform: standing against the cohort median, and what each earns |
| [publishing-switches.md](publishing-switches.md) | The two kinds of switch: disabling a tool, and turning a platform or channel off |
| [appearance.md](appearance.md) | The ten dashboard themes, where the choice is kept, and the token contract behind it |
| [debugging-workflows.md](debugging-workflows.md) | Diagnosing a failed or stuck workflow |
| [node-results.md](node-results.md) | Output versus the detail beside it, and structured failures |
| [triggers.md](triggers.md) | Webhooks and schedule triggers, signatures, and why a trigger is a tool |
| [scheduling.md](scheduling.md) | Persistent schedules, timezones, DST, and firing exactly once |

## Operations

| Page | What it covers |
|---|---|
| [deployment.md](deployment.md) | Running the lab on a server: nginx, TLS, systemd, the Oracle VM, and the gateway container |
| [server-operations.md](server-operations.md) | Connecting to a deployed lab, shipping a change to it, and debugging on the box |
| [deferred.md](deferred.md) | Written but not yet proved against a real account, and the exact steps that would prove it |
| [artifacts.md](artifacts.md) | The artifact lifecycle, the content route, previews, and deletion |
| [storage.md](storage.md) | Object storage: the provider abstraction, keys, failure handling, backup and recovery |
| [docker.md](docker.md) | Container layout, and the seam a Dockerized tool runtime attaches to |
| [credentials.md](credentials.md) | The encrypted vault: declaring, storing, resolving and rotating secrets |
| [settings-backup.md](settings-backup.md) | Settings → Backup: sealed daily snapshots, restore, export/import between labs, `pnpm settings:pull` |
| [http-safety.md](http-safety.md) | The one guarded outbound client: SSRF, redirects, size and time limits |
| [security.md](security.md) | Trust boundaries, secrets, and what is explicitly not yet safe |

## Decisions

`adr/` records why things are the way they are, in the order they were decided.

- [0001 — TypeScript everywhere](adr/0001-typescript-everywhere.md)
- [0002 — The database is the source of truth](adr/0002-database-is-the-source-of-truth.md)
- [0003 — SSE for live updates](adr/0003-sse-for-live-updates.md)
- [0004 — TypeScript 5.9, not 7](adr/0004-typescript-5-9-not-7.md)
- [0005 — A node run is a job](adr/0005-a-node-run-is-a-job.md)
- [0006 — Budget ledger over live GPU readings](adr/0006-budget-ledger-over-live-gpu-readings.md)
- [0007 — Typed bindings over expressions](adr/0007-typed-bindings-over-expressions.md)
- [0008 — Node generation is derived, not registered](adr/0008-node-generation-is-derived-not-registered.md)
- [0009 — Artifact bytes stay behind the API](adr/0009-artifact-bytes-stay-behind-the-api.md)
- [0010 — Object storage, addressed through the S3 API](adr/0010-object-storage-behind-the-s3-api.md)
- [0011 — Credentials are encrypted rows referenced by id](adr/0011-credentials-encrypted-at-rest.md)
- [0012 — A tool result may carry detail beside its output](adr/0012-tool-results-carry-detail-beside-output.md)
- [0013 — A trigger is a tool](adr/0013-a-trigger-is-a-tool.md)
- [0014 — Schedules are rows the leader polls](adr/0014-schedules-are-rows-the-leader-polls.md)
- [0015 — OAuth credentials refresh on read](adr/0015-oauth-credentials-refresh-on-read.md)
- [0016 — A human approval gate is an engine state](adr/0016-approval-is-an-engine-state.md)
- [0017 — Testing a node is a bare job, not a workflow run](adr/0017-a-node-test-is-a-bare-job.md)
- [0018 — A worker pool is a scheduler dimension](adr/0018-a-credential-pool-is-a-scheduler-dimension.md)
- [0019 — An approval decision routes the graph](adr/0019-approval-decisions-route-the-graph.md)
- [0020 — An uploaded file is an artifact without a job](adr/0020-an-uploaded-file-is-an-artifact-without-a-job.md)
- [0021 — A pool has lanes](adr/0021-a-pool-has-lanes.md)
- [0022 — A failed node does not cancel its siblings](adr/0022-a-failed-node-does-not-cancel-its-siblings.md)
- [0023 — A gateway job id is a checkpoint](adr/0023-a-gateway-job-id-is-a-checkpoint.md)
- [Connecting social accounts](guide/social-accounts.md) — YouTube, Instagram, Facebook and TikTok: the console steps, mirrored from Settings → Integrations
- [Publishing generated content without getting restricted](guide/platform-compliance.md) — what a Meta app restriction and a YouTube private-lock look like, what the lab does, and what only you can do
- [Performance](performance.md) — published posts, their numbers, and how they are refreshed
- [The growth loop](growth-loop.md) — each episode learns from the last ones and what is trending, one experiment at a time; how to read Performance → Growth
- [0026 — Publishing is paced per account](adr/0026-publishing-is-paced-per-account.md) — and, amended 2026-09-15, the order and gaps live in Settings alone; a full day skips the post and says so
- [0031 — A tool learns from the lab's own results](adr/0031-a-tool-learns-from-the-labs-own-results.md) — `ctx.performance`, `insights.learn`, the `experiment` output
- [0032 — Antigravity is in-process](adr/0032-antigravity-is-in-process.md) — the one provider that needs no separate server, an account as a pooled credential, and why the chat turn is not a Job
- [0033 — The gateway lives on the server](adr/0033-the-gateway-lives-on-the-server.md) — the api-wrapper as a container, sessions imported with a one-liner or signed into through the dashboard, and why *which profile* is the whole point
- [0037 — Nova is a loop over the manifest](adr/0037-nova-is-a-loop-over-the-manifest.md)
- [0038 — Nova's voice leaves the browser](adr/0038-novas-voice-leaves-the-browser.md) (superseded by 0040)
- [0039 — Nova reaches MCP servers](adr/0039-nova-reaches-mcp-servers.md)
- [0040 — Nova speaks and hears only on the phone](adr/0040-nova-speaks-only-on-the-phone.md)
