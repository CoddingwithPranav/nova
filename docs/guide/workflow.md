# Automation workflows

> **Main motive, restated:** turn AI tools, including ones that have no public
> API, into scheduled, capacity-aware, recoverable background jobs that can be
> composed into workflows. Define each tool once and never describe it again.

A **workflow** is a DAG of tool nodes, built in the visual editor or shipped
as a template. This file covers how a run executes, walks one real content
pipeline from trigger to YouTube, and explains how the whole thing is
configured and deployed.

---

## Contents

- [Core concepts](#core-concepts)
- [Workflow 1: The run pipeline (every workflow)](#workflow-1-the-run-pipeline-every-workflow)
- [Workflow 2: AI content pipeline (lofi template), with a worked example](#workflow-2-ai-content-pipeline-lofi-template-with-a-worked-example)
- [Workflow 3: Scheduled and webhook automations](#workflow-3-scheduled-and-webhook-automations)
- [Configuration](#configuration)
- [Deployment](#deployment)
- [Edge cases and known limitations](#edge-cases-and-known-limitations)
- [Related](#related)

---

## Core concepts

```
Workflow            name, description, currentVersion
   └── WorkflowVersion   version, graph (immutable once saved)
          └── WorkflowRun    status, trigger, priority, timings
                 └── NodeRun     per-node state, resolved input, output
                        └── Job     one execution attempt (queue entry, lease, progress, artifacts, logs)
```

| Concept | What it is |
|---|---|
| **Graph** | `{ version: 1, nodes: [{ id, toolId, label, inputs }], edges: [{ id, source, target, when? }] }`. |
| **Input binding** | A node input is either a literal (`value(...)`) or a typed reference to an upstream output path (`from('idea', 'thumbnailPrompt')`, `from('story', 'scenes.0.prompt')`). There's no expression language (`docs/adr/0007`). |
| **Conditional edge** | `when: ['APPROVED']` matches the source node's `decision` output. An edge without `when` is unconditional. A node whose every inbound edge is dead becomes `SKIPPED` (`docs/adr/0019`). |
| **A node run is a Job** | Every ready node becomes an ordinary Job and goes through the same admission, queue, worker, retries, and artifacts as a manual run (`docs/adr/0005`). There's no second execution path. |
| **Pure engine** | `packages/workflow-engine` (`planAdvance`, `resolve`, `validateGraph`) touches no database, no queue, and no tools. That's why its parallel and failure semantics are unit-tested. |

Node states: `PENDING`, `QUEUED`, `RESERVED`, `RUNNING`, `WAITING` (human
approval), `COMPLETED`, `FAILED`, `CANCELLED`, `SKIPPED`. Run states:
`QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED`.

---

## Workflow 1: The run pipeline (every workflow)

Every workflow, whatever its tools, runs through this pipeline.

### Trigger

Any of the following. All of them create a run the same way:

| Trigger | How |
|---|---|
| Manual | The **Run** button, or `POST /workflows/:id/run` |
| API | The same route with `Authorization: Bearer <api key>` |
| Webhook | `POST /webhooks/:token` (see [Workflow 3](#workflow-3-scheduled-and-webhook-automations)) |
| Schedule | A `WorkflowSchedule` row on the workflow, fired by the worker's leader (see Workflow 3). A setting, not a node. |

### Step by step

1. **API: create the run.** `POST /workflows/:id/run` (`apps/api/src/workflows`)
   validates the graph again against the live registry. It then writes a
   `WorkflowRun` pinned to the current `WorkflowVersion` with `PENDING`
   `NodeRun`s, and **returns immediately**
   (`202 { runId, status: "QUEUED" }`). Nothing executes inline.
2. **Worker orchestrator: advance** (`apps/worker/src/orchestrator.ts`).
   1. It takes a per-run lock. A duplicate advance is re-queued after 250 ms.
   2. It calls `planAdvance(graph, states)` from `packages/workflow-engine`.
      Readiness is a set, so a fan-out starts every ready branch at once and a
      merge waits for all of them.
   3. It marks unreachable nodes `SKIPPED`.
   4. For each node to start, it resolves the input bindings (a trigger's
      payload is injected into its `payloadField`), stores the **resolved
      input** on the `NodeRun`, sets the NodeRun to `QUEUED`, and creates a
      Job carrying `nodeRunId`.
3. **Worker admission loop: reserve**
   (`apps/worker/src/scheduler-loop.ts`, `packages/scheduler`). Every 500 ms
   the leader picks `QUEUED` jobs by priority, with aging so nothing starves,
   and calls `ResourceLedger.reserve()`. That's **one Redis Lua script** which
   sweeps expired leases, sums what's in use, and writes the lease, or
   reports which dimension is short. Dimensions are CPU, RAM, VRAM, GPU slots,
   and credential pools and lanes (`api-wrapper:flow`, `kaggle`, …). The
   ledger also chooses the credential for pooled tools. Only after the
   reservation succeeds is the job enqueued to BullMQ (`RESERVED`).
4. **Tool worker: execute** (`apps/worker/src/processor.ts`). It validates
   the input against the tool's schema a third time, builds a `ToolContext`
   (`ctx.http`, `ctx.credentials`, `ctx.saveArtifact`, `ctx.checkpoint`,
   `ctx.signal`, `assignedCredentialId`), and runs `tool.execute(input, ctx)`.
   The job is `RUNNING`, and its lease is heartbeated every 30 s (lease TTL is
   2 min). Progress streams to the dashboard over SSE (`/jobs/stream`).
5. **Settle.** On success the output is stored and the NodeRun is set to
   `COMPLETED`. A `ToolTransientError` sends the job back to `QUEUED` and
   through admission again, after the longer of the tool's backoff and any
   `Retry-After`, jittered. A `ToolPermanentError`, or running out of
   attempts, marks it `FAILED` with an `errorCode` and a `remediation`. The
   lease is released on every path.
6. **Advance again.** In a `finally`, the worker enqueues another advance for
   the run. Steps 2–5 repeat until nothing is runnable.
7. **Fold.** The run becomes `COMPLETED` or `FAILED` once nothing is left
   running. A failed node skips **only its descendants**; sibling branches
   finish and keep their outputs (`docs/adr/0022`).

### Diagram

```mermaid
sequenceDiagram
  autonumber
  participant C as Caller (UI / API / webhook / schedule)
  participant API as API (NestJS)
  participant PG as Postgres
  participant O as Orchestrator (worker)
  participant S as Admission loop (worker)
  participant R as Redis (ledger + BullMQ)
  participant W as Tool worker
  participant T as tool.execute → ctx.http → provider

  C->>API: POST /workflows/:id/run
  API->>PG: WorkflowRun + PENDING NodeRuns (pinned version)
  API-->>C: 202 { runId, status: QUEUED }
  API->>R: enqueue advance(runId)
  R->>O: advance(runId)
  O->>PG: planAdvance → resolve inputs → NodeRun QUEUED + Job
  loop every 500 ms (leader)
    S->>PG: QUEUED jobs by priority
    S->>R: reserve() — one Lua script
    alt budget/lane available
      S->>R: enqueue job (RESERVED)
    else short
      S->>PG: blockedReason "waiting for …"
    end
  end
  R->>W: job
  W->>T: execute(input, ctx)
  T-->>W: output / ToolTransientError / ToolPermanentError
  W->>PG: Job + NodeRun terminal (or back to QUEUED on transient)
  W->>R: release lease; enqueue advance(runId)
  R->>O: advance(runId) … until nothing runnable
  O->>PG: fold run status
```

### Recovery, cancellation, and retrying a run

| Act | What happens |
|---|---|
| Worker crash or deploy | On start, `recoverOrphanedJobs` (`apps/worker/src/recovery.ts`) finds jobs whose lease expired. It **removes their BullMQ entry first**, because Redis persists and a stale entry would run unadmitted, then puts them back to `QUEUED` so they're retried within the tool's attempt budget. It also settles runs whose nodes are all terminal. |
| `POST /runs/:id/cancel` | Queued jobs are removed and marked `CANCELLED`; running ones get `ctx.signal` aborted. Leases are released on every path, and the remaining `PENDING` nodes become `CANCELLED`. |
| `POST /runs/:id/retry-failed` | On a `FAILED` or `CANCELLED` run: failed, cancelled, and collateral-`SKIPPED` nodes go back to `PENDING`, while `COMPLETED` nodes keep their outputs. The same Job rows are reused with a fresh retry budget. A branch that was simply not taken stays skipped. |
| A gateway render mid-flight | The gateway job id is saved in `Job.checkpoint` the moment it's issued, so the next attempt **polls instead of paying again** (`docs/adr/0023`). |

---

## Workflow 2: AI content pipeline (lofi template), with a worked example

The flagship automation, and the one the rest of the design exists to
support. It shipped as the `lofi-long-form-video` template; the template catalogue was
emptied on 2026-09-27, so a lab that has it installed keeps it as an ordinary
workflow (the template itself is in git history, `b5bbd7c`).

> **One concept becomes a track and a scene. The scene is looped to exactly
> the length of the track, and the run stops at a review before YouTube.**

### Trigger

Manual (Run button or `POST /workflows/:id/run`), or a schedule you attach
from the workflow header. The template ships without a trigger node, so the
graph starts at the gateway check.

### Step by step

| # | Node id | Tool | Lane / resources | What it does |
|---|---|---|---|---|
| 1 | `gateway` | `apiwrapper.health` | `api-wrapper:health` | Checks that `gemini` and `flow` are signed in with usable accounts. Fails the run in seconds, naming the provider and the sign-in, instead of fifteen minutes in. |
| 2 | `concept` | `idea.generate` | `api-wrapper:gemini` | One theme in; `title`, `caption`, `tags`, `musicPrompt`, `videoPrompt`, `thumbnailPrompt` (and more) out, as separate bindable fields. |
| 3a | `music` | `apiwrapper.music` (`pro: true`) | `api-wrapper:gemini` | Full-length track from `concept.musicPrompt`. The gateway call is synchronous (up to ~15 min), and the node walks the account roster if Gemini says "try again". |
| 3b | `clip` | `apiwrapper.flow.text-to-video` (`model: "Veo 3.1 - Fast"`, 16:9) | `api-wrapper:flow` | 8 s 720p clip from `concept.videoPrompt`. Paced (30 s ±50 %), checkpointed, and polled. |
| 3c | `thumb` | `apiwrapper.image` (`provider: gemini`) | `api-wrapper:gemini` | Thumbnail from `concept.thumbnailPrompt`. Gemini is used because its image route always returns a picture. |
| 4 | `video` | `ffmpeg` `fitToAudio`, `files: [clip.video, music.audio]` | 2 CPU / 1000 MB | Loops the clip to the track's length and lays the audio over it. |
| 5 | `review` | `approval.request` (`provider: dashboard`, 48 h, `onTimeout: fail`) | none (engine `WAITING`) | Stops the run for a human. |
| 6 | `publish` | `youtube.publish` (`privacy: private`) | none | Only on the edge `when: ['APPROVED']`. |

3a, 3b, and 3c run **in parallel**. The Gemini lane (2 slots by default)
takes the music and the thumbnail while the Flow lane (1 slot) takes the
clip.

```mermaid
flowchart LR
  G[gateway<br/>apiwrapper.health<br/>require: gemini, flow] --> C[concept<br/>idea.generate]
  C -->|musicPrompt| M[music<br/>apiwrapper.music<br/>Gemini lane]
  C -->|videoPrompt| V[clip<br/>Flow text-to-video<br/>Veo 3.1 - Fast · Flow lane]
  C -->|thumbnailPrompt| T[thumb<br/>apiwrapper.image<br/>Gemini]
  V -->|video| F[video<br/>ffmpeg fitToAudio]
  M -->|audio| F
  F -->|file| R{review<br/>approval.request<br/>WAITING}
  T -->|image| R
  R -->|when APPROVED| P[publish<br/>youtube.publish<br/>private]
  R -.->|REJECTED: no edge, branch SKIPPED| X((run COMPLETED))
```

### Worked example

> The shapes, routes, and timings below follow the live runs recorded on
> 2026-09-11 in `docs/tools/gateway.md` and the recorded fixtures in
> `packages/apiwrapper-providers/fixtures/`. The ids are made up for
> illustration, and `…` marks elided values.

**0. Prerequisites.** Credentials in Settings → Integrations:
`api-wrapper` (base URL, key; press **Test** so its lanes match the
roster) and `google-youtube` (OAuth). The gateway is running with Gemini and
Flow signed in.

**1. Install and run.**

```bash
curl -s -X POST "$LAB/templates/lofi-long-form-video/install" -H "Authorization: Bearer $KEY" | jq '.id'
# "cmfwf01lofi"

curl -s -X POST "$LAB/workflows/cmfwf01lofi/run" -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"trigger":"MANUAL","priority":5}'
# { "runId": "cmfrun01", "status": "QUEUED" }
```

State: `WorkflowRun cmfrun01 QUEUED`, and all 8 NodeRuns `PENDING`.

**2. `gateway` (apiwrapper.health).** The orchestrator makes it a Job, and
the scheduler reserves one `api-wrapper:health` slot. The node reads
`GET /health` on the gateway:

```json
{ "status": "ok", "services": ["gemini", "chatgpt", "flow"],
  "providers": { "gemini": { "ready": true, "signed_out": false,
                             "accounts": [ { "account": "utsj5yh1-profile-2", "ready": true, "cooling": false }, … ] },
                 "flow":   { "ready": true, … } } }
```

`gemini` and `flow` are both ready, so the node → `COMPLETED` in a few
seconds. Run → `RUNNING`.

**3. `concept` (idea.generate).** Input after resolution (stored on the
NodeRun):

```json
{ "theme": "a study desk by a rainy window at night, warm lamp light",
  "tone": "calm", "format": "video", "durationSeconds": 8, "aspect": "16:9" }
```

The output, abbreviated:

```json
{ "title": "Rainy Night Study Desk — Lofi to Focus",
  "caption": "Warm lamp, soft rain, and slow beats for a late study session…",
  "tags": "lofi, study music, rain, night, focus",
  "musicPrompt": "Slow lofi hip-hop, 70 bpm, dusty vinyl crackle, soft Rhodes chords, rain ambience…",
  "videoPrompt": "Static close shot of a wooden desk by a rain-streaked window at night, warm lamp glow, steam rising from a mug, gentle rain, seamless loop, 16:9",
  "thumbnailPrompt": "Cozy desk by a rainy window at night, warm lamp, lofi illustration, 16:9",
  "theme": "a study desk by a rainy window at night, warm lamp light", … }
```

**4. Fan-out: `music`, `clip`, and `thumb` start together.**

`clip` (Flow). The progress lines stream to the run page:

```text
5   Preparing the request
10  Submitting to flow                      POST /flow/v1/video → 202 in 1.0s (account utsj5yh1-profile-2)
                                            Job.checkpoint = { gatewayJobId: "d3a197b1-…", wrapper: "flow", path: "/v1/video" }
10  Flow text to video: queued on utsj5yh1-profile-2 (0s)
30  Flow text to video: running on utsj5yh1-profile-2 (12s)
80  Flow text to video: completed on utsj5yh1-profile-2 (70s)
85  Downloading the clip                    GET /flow/files/47e8….mp4 → 200, streaming to storage
100 Stored
```

Output: `{ "video": { "type": "file", "artifactId": "cmfart01", "mimeType": "video/mp4", "size": 752113, … }, "gatewayJobId": "d3a197b1-…" }`.

`thumb` (Gemini image) finishes in about 25–55 s with
`{ "image": { "type": "file", "artifactId": "cmfart02", "mimeType": "image/png", … } }`.

`music` (Gemini, synchronous). `POST /gemini/v1/music` blocks for minutes.
On 2026-09-11, two of three accounts answered `422 "Something went wrong … try
again"`. `withAccountFallback` pinned the next account, and the third produced
the track: `{ "audio": { "artifactId": "cmfart03", "mimeType": "audio/mpeg", … } }`,
about 74 s long.

If `clip` had failed here, `music` and `thumb` would still finish and keep
their outputs. `video`, `review`, and `publish` would be `SKIPPED`, and **Retry
failed nodes** would re-run only `clip` onward.

**5. `video` (ffmpeg fitToAudio).** `files` resolves to
`[cmfart01 (clip), cmfart03 (track)]`, in that order. The scheduler reserves
2 CPU and 1000 MB. The 8 s clip is looped (`-stream_loop` before `-i`) to the
track length, giving `{ "file": { "artifactId": "cmfart04", "mimeType": "video/mp4", … } }`,
about 73.9 s.

**6. `review` (approval.request).** The NodeRun goes to `WAITING`, holding no
worker slot and no reservation. It appears on the dashboard's **Approvals**
page with the title from `concept.title`. The reviewer plays the video and
decides:

```bash
# GET /approvals lists pending requests by default (?all=true for every one), filterable by run
curl -s "$LAB/approvals?workflowRunId=cmfrun01" -H "Authorization: Bearer $KEY" | jq '.[0].id'
# "cmfappr01"
curl -s -X POST "$LAB/approvals/cmfappr01/decide" -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"decision":"APPROVED","comment":"Looks good"}'
```

`decision` is one of `APPROVED`, `REJECTED`, `REGENERATE`, or
`CHANGES_REQUESTED`. The node resumes and outputs
`{ "decision": "APPROVED", "feedback": "Looks good", … }`, and the
`when: ['APPROVED']` edge is live.

**7. `publish` (youtube.publish).** It uploads `cmfart04` with thumbnail
`cmfart02`, title, description, and tags bound from `concept`, and
`privacy: private`. Output:
`{ "videoId": "…", "url": "https://www.youtube.com/watch?v=…", "status": "private", "publishedAt": null, "thumbnailUploaded": true, "addedToPlaylist": false }`.

**8. Fold.** Every node is terminal, none failed, so the run is `COMPLETED`.
`GET /runs/cmfrun01` shows every NodeRun's resolved input, output, and
duration.

Had the reviewer chosen **Reject**, no edge would match, `publish` would be
`SKIPPED`, and the run would still be `COMPLETED`, because a reviewer saying
no is the automation working, not failing.

### Sibling content templates

They share the same skeleton: gateway check → idea → parallel generation →
ffmpeg → review → private publish.

| Template id | Difference |
|---|---|
| `music-channel-song` | `format: song`. The idea writes lyrics, `apiwrapper.music` sings them, and a 10 s Flow scene is looped to the song. |
| `kids-cartoon-short` | `format: story`, 4 scenes. Scene 1 is text-to-video; scenes 2–4 are **image-to-video from the previous scene's `lastFrame`**, so they form a chain. The scenes are concatenated and the song is laid over them with `replaceAudio` (the film sets the length). Portrait 9:16. |
| `sabzi-squad-short` | The cartoon's chain with `audio: 'clips'`. The idea node gets a fixed `cast`, `speech: dialogue` and Hinglish, so each scene prompt ends with the characters' lines and Flow voices them. There's no music node and no `replaceAudio`; the stitch *is* the film. |
| `youtube-short-reviewed` | Idea → Flow thumbnail + Flow clip → **Discord** review. `REGENERATE` or `CHANGES_REQUESTED` routes to a second `idea.generate` whose `avoid` is bound to `review.feedback`. |

---

## Workflow 3: Scheduled and webhook automations

The simpler templates, and how a run gets started without a person. A schedule is a setting on any workflow — the clock button in the editor header — and starts the graph from its roots; there is no schedule node.

| Template id | Trigger | Flow |
|---|---|---|
| `webhook-ai-summary` | Webhook | payload → `ai.summarize` |
| `screenshot-on-demand` | Webhook | URL → `browser.screenshot` |
| `download-to-storage` | Manual | `http.request` (binary → artifact) → report |

### Schedule trigger

- **Where it runs:** in the worker, inside the admission loop's leader
  election, every 20 ticks (10 s). Schedules are Postgres rows, not BullMQ
  repeatables (`docs/adr/0014`).
- **Firing exactly once:** a compare-and-swap on `nextRunAt`, not the leader
  lock:
  ```ts
  const claimed = await prisma.workflowSchedule.updateMany({
    where: { id, enabled: true, nextRunAt: observed },
    data:  { lastRunAt: now, nextRunAt: following },
  });
  if (claimed.count === 0) continue;   // another dispatcher took it
  ```
- **Create one:**
  ```bash
  curl -s -X POST "$LAB/workflows/$WF/schedules" -H "Authorization: Bearer $KEY" \
    -H 'content-type: application/json' -d '{
      "name": "Morning report", "nodeId": "schedule",
      "kind": "DAILY", "hour": 9, "minute": 0, "timezone": "Asia/Kolkata",
      "priority": 5, "catchUp": false, "enabled": true }'
  ```
  `kind` is `ONCE` (`runAt`), `INTERVAL` (`intervalMinutes`), `DAILY`
  (`hour`, `minute`), `WEEKLY` (+ `weekday`, 0 = Sunday), or `CRON`
  (`cronExpression`, 5 fields, evaluated in `timezone`).
  `POST /schedules/:id/run-now` tests it **without** moving `nextRunAt`.
- **What the trigger node outputs:**
  ```json
  { "firedAt": "2026-08-27T09:00:02.000Z", "scheduledFor": "2026-08-27T09:00:00.000Z",
    "scheduleId": "cmt…", "scheduleName": "Morning report", "timezone": "Asia/Kolkata" }
  ```

### Webhook trigger

- `POST /workflows/:id/webhooks { "nodeId": "hook", "authMode": "NONE" | "BEARER" | "HMAC_SHA256" }`
  returns `{ url: "/webhooks/<32-hex token>", secret }`. The secret is shown
  once. The endpoint lives on a `WebhookEndpoint` row, **not in the graph**,
  so an exported workflow carries no live URL.
- HMAC signing covers `"<timestamp>.<raw body>"`, with a 300 s tolerance:
  ```bash
  TS=$(date +%s); BODY='{"url":"https://example.com"}'
  SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)
  curl -X POST "$LAB/webhooks/842cd8…" -H "x-homelab-timestamp: $TS" -H "x-homelab-signature: $SIG" \
       -H 'content-type: application/json' -d "$BODY"
  # → 202 { runId, status: "QUEUED", statusUrl }       (or ?wait=1 → 200 { runId, status, durationMs, outputs })
  ```
- Limits: 60 requests per minute per token. Every refusal is the same `401`.
  Credential-bearing headers are stripped before the payload is stored in
  `Job.input`.

---

## Configuration

### Environment variables

All of these live in `.env` at the repo root. `.env.example` documents each
one.

| Variable | Example | Purpose |
|---|---|---|
| `DATABASE_URL` | `postgresql://homelab:homelab@localhost:5434/homelab?schema=public` | Postgres, the source of truth. |
| `REDIS_URL` | `redis://localhost:6380` | BullMQ and the resource ledger. |
| `API_PORT` / `API_URL` / `CORS_ORIGIN` | `3001` / `http://localhost:3001` / `http://localhost:3000` | API. |
| `BETTER_AUTH_SECRET` | `openssl rand -base64 32` → `****` | Session signing. The shipped placeholder counts as absent. |
| `BETTER_AUTH_URL` | `http://localhost:3001` (prod: bare origin `https://nova.example.com`) | Must **not** contain a path. |
| `API_PUBLIC_URL` | prod: `https://nova.example.com/api` | The URL the outside world uses to reach the API (OAuth callbacks). |
| `SIGNUP_ENABLED` | `true` locally, `false` in prod | The only barrier to account creation, since there are no roles. |
| `CREDENTIAL_MASTER_KEYS` | `v1:****` | AES-256-GCM vault keys, newest first. The worker won't boot without one. |
| `STORAGE_PROVIDER` | `s3` | `s3` or `local`. |
| `S3_ENDPOINT` / `S3_BUCKET` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` / `S3_FORCE_PATH_STYLE` | `http://localhost:9100` / `homelab-artifacts` / `homelab-app` / `****` / `true` | Artifact bytes. |
| `ARTIFACT_MAX_BYTES` | `1073741824` | Largest stored file (tool output or upload). |
| `HTTP_ALLOWED_HOSTS` | `127.0.0.1` | SSRF exemptions for **private** hosts only. Needed for a loopback gateway. |
| `WORKER_CONCURRENCY` | `2` | A ceiling. Admission is the actual gate. |
| `HOMELAB_API_KEY` | `hl_****` | The key the worker uses to post Discord decisions back to the API. |
| `RESOURCE_CPU_CORES` / `RESOURCE_MEMORY_MB` / `RESOURCE_VRAM_MB` / `RESOURCE_GPU_SLOTS` | `16` / `12000` / `8000` / `1` | The declared budget. `tools:init` detects these. `VRAM_MB=0` is correct with no GPU. |
| `APIWRAPPER_POLL_INTERVAL_MS` | `10000` (code default) | Gateway job poll interval, ±30 %. |
| `APIWRAPPER_FLOW_PACING_MS` | `30000` (default) | Pause before each Flow submit, ±50 %. `0` disables it. |
| `FFMPEG_PATH` | `/usr/bin/ffmpeg` (prod image) | Unset in dev, where `ffmpeg-static` is used. |
| `BROWSER_EXECUTABLE_PATH` | `/usr/bin/chromium` | For Screenshot and PDF. Auto-detected if unset. |
| `NEXT_PUBLIC_API_URL` | `http://localhost:3001` (prod: `/api`) | Inlined into the dashboard at build time. |
| `POSTGRES_PASSWORD`, `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` | `****` | `docker/compose.yml` only. It has no defaults and refuses to start without them. |

### Secrets and credentials (Settings → Integrations)

Secrets are **vault rows referenced by id**, never env vars and never inputs
in a graph. For the content pipelines:

| Credential type | Fields | Used by |
|---|---|---|
| `api-wrapper` | `baseUrl` (`http://127.0.0.1:8000` or `https://gateway.<domain>`), `apiKey` (= gateway `WRAPPER_API_KEY`), pool lanes (`gemini: 2, flow: 1, chatgpt: 1, qwen: 1, google-ai-mode: 1, health: 4` by default) | every `apiwrapper.*` node and `idea.generate` |
| `google-youtube` | OAuth client + managed access and refresh tokens | `youtube.publish`, `youtube.analytics` |
| `discord` | bot token | `approval.request` with `provider: discord` |
| `kaggle` | username, key, `poolSlots` | `kaggle.*` |
| `groq`, `cloudflare`, `serper`, `pexels`, … | API key | the matching nodes |

---

## Deployment

### Environments

| Environment | Where | How it runs |
|---|---|---|
| **Local dev** | Your workstation | `docker/compose.dev.yml` (Postgres, Redis, MinIO) plus `pnpm dev` on the host, which keeps direct GPU access. |
| **Production** | One Ubuntu host. The reference is an Oracle Cloud Always Free Ampere A1 (2 OCPU, 12 GB, Ubuntu 24.04) at `nova.example.com`, checkout `/opt/homelab`, branch `automation-platform` | `docker/compose.yml` (project `homelab`): `postgres`, `redis`, `minio`, `minio-init`, `migrate`, `registry-sync`, `api`, `worker` (4 GB, 120 s stop grace), `dashboard`. nginx with TLS in front, and systemd units to start it at boot. |
| **Gateway** | The `gateway` container on the same host (ADR 0033) | Built from `gateway/`; its browser sessions are imported or signed into through Settings → Gateway. A desktop gateway behind a Cloudflare Tunnel is an optional second credential. |
| **CI** | none | The repo has no CI configuration. The local `pnpm turbo build typecheck lint test` is the gate. |

```
                    ┌─ nginx :443 ────────────────────┐
   browser ────────▶│  /           → dashboard :3000  │
                    │  /api/auth/  → API (no rewrite) │
                    │  /api/jobs/stream (unbuffered)  │
                    │  /api/       → API :3001        │
                    └─────────────┬───────────────────┘
                                  │ compose network
       postgres · redis · minio · worker · kokoro · gateway :8000 · housekeeper
                                                        │
                                   Playwright Firefox on imported profiles;
                                   Xvfb + x11vnc only while someone signs in
                                   through Settings → Gateway
```

### Local setup

```bash
pnpm install
pnpm infra:up
pnpm tools:init
pnpm dev
pnpm gateway:up                            # the gateway container, on 127.0.0.1:8000
# .env of this repo:
GATEWAY_URL="http://127.0.0.1:8000"
GATEWAY_API_KEY="dev-gateway-key"
HTTP_ALLOWED_HOSTS="127.0.0.1"
```

### Production: first deploy

1. **Oracle side.** Open 80 and 443 in the VCN security list **and** in the
   instance's iptables with `-I` (the INPUT chain ends in REJECT, so `-A`
   never matches). Don't use `ufw`.
2. **DNS.** Create an A record for the host. It must be **DNS-only**, not
   proxied: a Cloudflare proxy caps uploads at 100 MB and turns an idle SSE
   stream into a 524.
3. **Bootstrap.**
   ```bash
   ssh ubuntu@nova.example.com
   sudo git clone git@github.com:<owner>/<repo>.git /opt/homelab && sudo chown -R ubuntu: /opt/homelab
   cd /opt/homelab && ./scripts/deploy.sh bootstrap --domain nova.example.com --email you@example.com
   ```
   This installs Docker, nginx, and certbot, and writes `.env`. It generates
   `BETTER_AUTH_SECRET`, `POSTGRES_PASSWORD`, `MINIO_ROOT_PASSWORD`,
   `S3_SECRET_ACCESS_KEY`, `HOMELAB_API_KEY`, and `CREDENTIAL_MASTER_KEYS`
   with `openssl rand`, and sets `API_PUBLIC_URL=https://<domain>/api`,
   `RESOURCE_VRAM_MB=0`, and `RESOURCE_GPU_SLOTS=0`. It then obtains the
   certificate, installs `homelab.service`, `homelab-deploy.service`, and
   `/usr/local/bin/homelab`, starts the stack, creates the operator account,
   and sets `SIGNUP_ENABLED=false`. **Back up `CREDENTIAL_MASTER_KEYS`**: if
   you lose it, every vault credential becomes unreadable.
4. **Gateway.** On the desktop, run `./scripts/gateway-tunnel.sh`. Set
   `WRAPPER_API_KEY` and `PUBLIC_BASE_URL=https://gateway.<domain>` in the
   gateway's `.env`.
5. **Keys.** On your laptop, run `./scripts/sync-integrations.sh` to copy
   credentials to the server. Then set the `api-wrapper` credential's base URL
   to `https://gateway.<domain>` and press **Test**.
6. **Verify.** Run `homelab doctor` on the server and
   `./scripts/smoke-test.sh https://nova.example.com` from outside.

### Production: every release (build → test → deploy)

```bash
# 1. local: the only automated gate
pnpm turbo build typecheck lint test
git push

# 2. server
ssh homelab
homelab backup            # NOT run automatically by deploy; see the note below
homelab deploy            # systemd: git pull --ff-only → backfill_env → compose build
                          #          → compose up -d --remove-orphans (reruns migrate + minio-init)
                          #          → image prune → doctor
homelab doctor

# 3. exercise what changed, once, from the dashboard (or pnpm verify:gateway locally)
```

`homelab deploy` runs as `homelab-deploy.service` under the checkout's owner
(not root), so a dropped SSH session can't kill a build between `migrate` and
`up`. Ctrl-C at the log is safe.

> **Note:** `docs/server-operations.md` says a backup runs before each
> deploy. `cmd_deploy` in `scripts/deploy.sh` doesn't do that, so run
> `homelab backup` yourself.

### Rollback

There's **no automatic rollback**. When a deploy breaks something:

1. Read the logs before touching anything: `homelab logs api`,
   `homelab logs worker`. Most `doctor` failures come from a `.env` value, not
   the code.
2. **Prefer a forward fix.** An applied Prisma migration doesn't un-apply
   itself.
3. For a code-only regression (no migration in the bad release):
   ```bash
   cd /opt/homelab
   git log --oneline -5
   git checkout <previous-good-sha>     # detached; `deploy` does `git pull --ff-only`, so rebuild directly:
   docker compose --env-file .env -f docker/compose.yml build
   docker compose --env-file .env -f docker/compose.yml up -d --remove-orphans
   homelab doctor
   # later: git checkout automation-platform && homelab deploy
   ```
4. If the bad release included a migration, restore the database from the
   pre-deploy backup as well:
   ```bash
   docker compose --env-file .env -f docker/compose.yml up -d postgres
   gunzip -c /var/backups/homelab/<stamp>/postgres.sql.gz \
     | docker compose --env-file .env -f docker/compose.yml exec -T postgres psql -U homelab -d homelab
   ```
   Restoring a dump into a database that already has newer tables may need
   the schema dropped first. The repo doesn't document that step, so test it
   on a copy first.

### Monitoring and logging

| Where | What you see |
|---|---|
| Dashboard → **System** | Live CPU, RAM, GPU, VRAM, and disk; the declared budget next to the machine's readings; live reservations; what's blocked and **why**; queue depth; workers (`GET /system/metrics`, `/system/resources`, `/system/workers`, `/system/history`). |
| Dashboard → **Runs** / run page | Per-node status, resolved input, output, timings, and a **Retry N failed nodes** button. Node metadata for gateway nodes includes `provider`, `route`, `account`, `gatewayJobId`, and `resumed`. |
| Dashboard → **Jobs** | Live over SSE (`/api/jobs/stream`). If it stops updating in production, `proxy_buffering` is on for that route. |
| Dashboard → **Logs** / `GET /logs` | Structured log rows filterable by `workflowId`, `workflowRunId`, `nodeId`, `toolId`, `jobId`, `level`, `q`, `since`, `until`. Secrets are redacted. |
| Worker stdout | Single-line JSON with `scope` set to `worker-main`, `worker`, `scheduler`, `orchestrator`, or `recovery`. In prod: `homelab logs worker`. |
| Gateway calls | One worker log line per call: `POST /flow/v1/video → 202 in 1023ms (account …)`, `→ 503 busy, Retry-After 30s`. |
| Deploys | `sudo journalctl -u homelab-deploy -f`. |
| `homelab doctor` | Invariant checks: TLS, the SSE content type, auth path, OAuth callback, and more. |
| Alerts | **None built in.** There's no paging or e-mail on failure. You could build one as a workflow (a schedule → `http.request` to `/runs?status=FAILED` → `email.smtp`), but none ships. |

**Is it working?** The quick checklist for a run stuck at `QUEUED`:

```bash
pnpm dev 2>&1 | grep '"scope":"scheduler"'                                   # admitting at all?
curl -H "Authorization: Bearer $KEY" $LAB/system/resources | jq '.blocked'   # blocked, and why
curl -H "Authorization: Bearer $KEY" $LAB/system/resources | jq '.queue'     # moving?
redis-cli -p 6380 ping
```

| Symptom (production) | Cause |
|---|---|
| Connection to :443 hangs | VCN security list, or instance iptables. Both are needed. |
| Every auth route 404s | Something rewrote `/api/auth/`, or `BETTER_AUTH_URL` has a path in it. |
| OAuth credential never connects | `API_PUBLIC_URL` is unset or missing `/api`. |
| Worker restarts constantly | `CREDENTIAL_MASTER_KEYS` is missing or malformed. |
| Gateway nodes fail at connect | The tunnel is down, or the credential still points at `127.0.0.1`. |
| Large upload fails with 413 | `client_max_body_size` is below `ARTIFACT_MAX_BYTES`, or there's a Cloudflare proxy in front. |
| New `.env` variable missing after deploy | It was added to `write_env` (bootstrap only) and not to `backfill_env`. |

---

## Edge cases and known limitations

- **Cancelling doesn't stop a remote generation.** The gateway and Kaggle
  have no cancel endpoint, so the quota is spent either way. Cancelling only
  stops the polling.
- **A gateway restart loses its in-memory jobs.** A `404` on a known id
  clears the checkpoint and resubmits once, which spends quota again.
- **Media retries are deliberately narrow.** A `504` or `502` on a media
  route is permanent because the generation may already have been charged.
  Only `busy` and `provider_unavailable`-shaped codes retry.
- **Flow chooses image or video from the wording** unless a Veo model is
  named. The templates pin `Veo 3.1 - Fast`, which always makes an 8 s 720p
  clip and *refuses* `duration` and `resolution`.
- **Gemini music is per account and synchronous.** Some accounts refuse, and
  the node walks the roster. A lost call is a lost generation, with nothing
  to resume.
- **`pnpm dev` restarts the worker on every rebuild.** An in-flight Kaggle
  job is retried and re-pushed, spending quota again.
- **Order matters in ffmpeg `files`.** Video first, then audio, or you get a
  silent video with no error.
- **No multi-user enforcement.** Anyone signed in can do anything. Sign-up
  must stay closed on a public host.
- **No offsite backup.** `homelab backup` writes to the same boot volume.
- **The gateway can't move to the server.** The sessions are bound to the
  desktop's browsers and residential IP, so the desktop must be on for
  gateway nodes to run.
- **Not built:** loop nodes, conditional nodes beyond `when` on approval
  decisions, file and event triggers, Docker-isolated tool runtimes, MCP,
  RAG.

---

## Related

- [`00-overview.md`](00-overview.md): what the lab is and why it exists.
- [`tools.md`](tools.md): every node used above, and the scripts
  (`deploy.sh`, `verify:gateway`, `gateway-tunnel.sh`) referenced here.
- [`gateway.md`](gateway.md): how the gateway nodes in Workflow 2
  submit, poll, resume, classify errors, and store files.
