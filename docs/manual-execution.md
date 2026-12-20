# Running a tool by hand

Every tool is usable on its own, outside any workflow. **Tools → pick one → Run.**

This is not a convenience feature bolted beside the automation layer — it is the
same code path. The form is generated from the tool's schema, the submission goes
through the same validation, and the scheduler admits it against the same
resource budget. A tool that works here works as a node, and one that fails here
would have failed there.

## The run page

`/tools/:id` gives you:

- a generated form — one control per input field, with its type, bounds, enum
  options and `.describe()` help text;
- **Run**, which creates a job and returns immediately;
- live status and a progress bar, over SSE;
- the log timeline as it happens;
- the output as formatted JSON, with a copy button;
- artifacts, with download links;
- **Run again with the same input**, for iterating;
- a link to the full job detail page.

The header shows the tool's id, version, timeout, attempt budget and — when it
declares any — the VRAM it will reserve. Worth a glance before you press Run on
something expensive.

## Testing a single node

The same idea, from the canvas. **Select a node → Test node.**

```
POST /workflows/:id/nodes/:nodeId/test
```

It runs *that node and nothing else*: no save, no version bump, no
`WorkflowRun`, and no ancestors. The node travels in the request body, so an
unsaved — or entirely unattached — node is testable, which is the usual reason
to press it. The result appears in a panel under the canvas rather than
navigating away.

Fields bound to an upstream node resolve from **what that node last produced**.
An upstream that has never run leaves the field unset and says so, naming the
node to run first; nothing is invented for it.

Running a *branch* — the node plus everything it depends on — is a different
act and still `POST /workflows/:id/run` with `onlyNodeId`. See
[ADR 0017](adr/0017-a-node-test-is-a-bare-job.md) for why these stopped sharing
a button.

## Why it is the same path

```
Manual run                    Workflow node
     │                              │
     ▼                              ▼
POST /jobs                   orchestrator creates a Job
     │                              │
     └──────────┬───────────────────┘
                ▼
         Job row (QUEUED)
                ▼
      resource scheduler admits
                ▼
          tool worker
                ▼
      tool.execute(input, ctx)
```

The only difference is who created the row, and whether it carries a `nodeRunId`.
Everything after that — validation, admission, execution, progress, artifacts,
cancellation, retries, history — is one implementation.

That is what makes this the right place to debug a tool. If the manual run
succeeds and the same tool fails as a node, the difference is the *input*, which
means a binding — not the tool. See
[debugging-workflows.md](debugging-workflows.md).

## From the API

```bash
curl -X POST localhost:3001/jobs \
  -H "Authorization: Bearer $HOMELAB_API_KEY" \
  -H 'content-type: application/json' \
  -d '{
        "toolId": "weather.current",
        "input": {
          "mode": "city",
          "location": "Pune, India",
          "sections": ["current", "daily"],
          "forecastDays": 3,
          "include": ["temperature", "precipitation", "wind", "weatherCode"]
        },
        "priority": 3
      }'
```

Returns the job immediately, `QUEUED`. Poll `GET /jobs/:id`, or watch
`GET /jobs/stream`.

`priority` is 1 (highest) to 10, default 5. Interactive work deserves a lower
number than a batch backfill; aging stops the batch from starving. See
[resource-scheduler.md](resource-scheduler.md).

### Idempotency

```json
{ "toolId": "youtube.upload", "input": { … }, "idempotencyKey": "episode-14" }
```

A second submission with the same key returns the original job instead of running
the tool again. Use it for anything with an external side effect — upload, send,
deploy, pay — where a retried HTTP request would otherwise duplicate the action.

The key is scoped per tool. An explicit **Retry** deliberately drops it: that is
the operator asking for the side effect again.

## Disabled tools

A disabled tool cannot be submitted, and its Run button is inert. Disabling is
how you take a tool out of service without unregistering it — useful while the
service behind it is down, and it also stops any workflow that uses it from
saving or running with a clear message.

## Validation

Input is validated **twice**: against the tool's own Zod schema at submit, so a
bad payload never reaches the queue, and again in the worker before `execute`,
because a job row can outlive a schema change.

A rejection comes back as a 400 with field-level issues, which the run page
renders one line per bad field.

## Clearing job history

The Jobs page deletes as well as lists. Tick rows and press Delete, or use the
purge control to clear everything matching a filter.

```
POST /jobs/bulk-delete     { ids: [...] }
POST /jobs/purge/preview   { status?, toolId?, olderThanDays? }
POST /jobs/purge           same filter → { deleted, hasMore }
```

**A job that is not terminal is never deleted.** `QUEUED`, `RESERVED`,
`RUNNING` or `WAITING` means there may be a live BullMQ entry and — for
`RESERVED` and `RUNNING` — a `ResourceLease` the scheduler's ledger is still
counting. Deleting the row cascades that lease away without ever releasing it,
so the budget it held is lost until the worker restarts: the job would be gone
and the machine would quietly believe it had less capacity than it does. A
selection delete reports those per-id (`Still running — cancel it first`); a
purge intersects its filter with the terminal statuses, so "everything older
than a week" cannot sweep up a Kaggle generation submitted eight days ago and
still going.

**The files a job produced are kept.** They are detached rather than cascaded —
see [artifacts.md](artifacts.md). Log lines *do* cascade: a line about a job
that no longer exists is not something anyone can act on.

A purge deletes in batches of 500 up to a ceiling, one transaction per batch,
and reports `hasMore` when the filter still matches rows it stopped short of.
A filter is written by someone who has not seen the rows and may match a year
of history; a single `deleteMany` over that is a long lock on a small machine.
