# Logging

Every line the platform emits is a `JobEvent` row, and every job knows whether it
was a manual run or one node of a workflow. That makes "what did this workflow
do" a filter over one table rather than a search across process output.

## What a log line carries

| Field | From |
|---|---|
| `createdAt`, `level`, `message`, `progress` | the event itself |
| `jobId`, `toolId`, `jobStatus`, `durationMs` | the job |
| `workflowId`, `workflowRunId`, `nodeId` | the node run, when there is one |

The correlation ids are the point. Given a run id you can retrieve every line
every node produced, in order, without knowing which tools were involved.

### The completion line says what came back

A finished job's last event carries a short preview of its output, so a page of
jobs can be scanned rather than opened one at a time:

```
Completed — text: PONG
Completed — title: The Fish With a See-Through Head
Completed — image: ddf8930f7f5b4d7da0bea24c949a8387.jpeg · artifactId: 5k3k…
```

Before this, every one of those read `Completed`, and a node that answered
three paragraphs looked identical to one that answered an empty string.

`outputPreview` in `packages/shared` builds it, and is **pure and deliberately
lossy**: an array becomes a count, a long answer is truncated, a nested value is
labelled once rather than at each level, and an unrecognised shape reports its
keys — which is still useful, since those keys are what a binding is about to be
written against. Pure because it runs on every completed job, and a throw in it
would fail work that had already succeeded.

It is a hint, not the output. The full value is on the job row.

## Writing from a tool

```ts
ctx.logger.info('Resolved location', { name: place.name, latitude, longitude });
await ctx.reportProgress(55, `Reading conditions for ${place.name}`);
```

- `ctx.logger.*` → the worker's stdout as single-line JSON, greppable in
  `docker compose logs`.
- `ctx.reportProgress(percent, message)` → a `JobEvent` row **and** an SSE frame.
  This is what appears in the run timeline and the log viewer.

Use progress messages for what an operator should see; use the logger for detail
that belongs in the process log.

## Redaction

`packages/tool-sdk/src/logger.ts` strips anything that looks like a credential
from log metadata, recursively, before it is printed.

- **By field name**: `password`, `secret`, `token`, `apiKey`, `credential`,
  `authorization`, `auth`, `cookie`, `session`, `privateKey`, `bearer`,
  `signature` — matched case-insensitively as substrings, so `openaiApiKey` and
  `DB_PASSWORD` are both caught.
- **By value shape**: OpenAI (`sk-…`), GitHub (`ghp_…`), Slack (`xox…`), JWTs,
  and AWS access key ids — caught regardless of the field they arrive in.

Tool inputs reach the log trail, and a tool's input schema is written by whoever
added the tool. The safe assumption is that a secret *will* eventually be passed
as an ordinary field, and redaction at the sink is the only place that
assumption can be enforced once for every tool.

It is a safety net, not a licence. Do not put secrets in tool inputs — use
environment variables. See [security.md](security.md).

## The Logger node

`tools/logger` is the debugging tool. It records the value passing through it and
returns it **unchanged**, so inserting it never alters what the rest of the
workflow receives:

```
Weather ──▶ Logger ──▶ Current Time
```

| Input | Effect |
|---|---|
| `data` | usually bound from an upstream node |
| `label` | shown in the run timeline |
| `level` | `DEBUG`/`INFO`/`WARN`/`ERROR` |
| `saveArtifact` | also write it as a downloadable JSON artifact |

Its output includes a `summary` — `object{temperature, location}`,
`array(12)`, `string(4096)` — which is what you actually want when the value
itself is too large to read. Values over 4 000 characters are truncated in the
timeline; the full value is in the artifact if you asked for one.

Reach for it when a binding resolves to something you did not expect.

## Querying

```bash
GET /logs?workflowRunId=…&level=ERROR&since=2026-08-26T00:00:00Z&take=200
```

Filters: `workflowId`, `workflowRunId`, `nodeId`, `toolId`, `jobId`, `level`,
`status`, `q` (message contains), `since`, `until`. Cursor-paginated.

The Logs page in the dashboard is this endpoint with a search box, a tool
selector and level chips. Each row links to its job, and — when it was part of a
run — to that run.

## Worker process logs

Single-line JSON, one object per line:

```json
{"ts":"2026-08-26T04:42:44Z","level":"info","scope":"scheduler","message":"Resource budget","vramMb":5529,"source":"configured"}
{"ts":"2026-08-26T04:42:45Z","level":"info","scope":"worker","jobId":"cmt9…","toolId":"weather.current","message":"Job completed"}
```

Scopes: `worker-main`, `worker`, `scheduler`, `orchestrator`, `recovery`.

```bash
pnpm dev 2>&1 | grep '"scope":"scheduler"'
```

## Clearing history

Job events are the largest table in the schema by a wide margin — every job
writes several rows and DEBUG lines dominate — so the Logs page can delete as
well as read.

Two different acts, deliberately kept apart:

**Bulk delete** takes explicit ids. Tick rows, press Delete. The operator has
seen everything it will remove, so there is no preview; the response reports
per-id, because one bad member must not fail the batch.

**Purge** takes a *filter* — the same filter the viewer is showing. Nobody has
looked at the rows, so it is a two-step: `POST /logs/purge/preview` answers how
many match, and the dialog will not arm its button until the word `delete` is
typed. The purge itself deletes in batches of 500, up to a ceiling, and reports
`hasMore` when the filter still matches rows it stopped short of.

```
POST /logs/bulk-delete     { ids: [...] }
POST /logs/purge/preview   { level?, toolId?, q?, olderThanDays?, … }
POST /logs/purge           same filter → { deleted, hasMore }
```

The viewer and the purge share one `logWhere` function in
`apps/api/src/logs/logs.service.ts`, and that is the point: if a purge described
the rows it deletes even slightly differently from the way the viewer describes
the rows it shows, "delete what I am looking at" would quietly delete something
else.

Unlike the job and run purges, this one has **no status rule**. A `JobEvent` is
inert — it holds no queue entry, no resource lease and no bytes — so clearing
the DEBUG chatter of a job that is still running loses noise and nothing else.

`JobEvent` carries `@@index([createdAt])` and `@@index([level, createdAt])` for
exactly these two queries. Without them a purge by age is a sequential scan
over the biggest table in the database.
