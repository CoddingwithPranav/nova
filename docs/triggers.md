# Triggers

A workflow runs when something starts it. Four things can:

| Trigger | How |
|---|---|
| **Manual** | The Run button, or `POST /workflows/:id/run` |
| **API** | The same route, from a script with an API key |
| **Webhook** | An HTTP request to a URL the workflow owns |
| **Schedule** | A rule on the workflow the worker fires — a setting, not a node; see [scheduling.md](scheduling.md) |

## A trigger is a tool

This is the load-bearing decision, and it is worth being explicit about.

A trigger looks like it wants to be special. It does not *do* work; it starts a
run and hands the run a payload. The obvious implementation is a new kind of
node the orchestrator understands — seed its `NodeRun` as `COMPLETED`, skip the
job, move on.

That would be a second execution path ([ADR 0005](adr/0005-a-node-run-is-a-job.md))
and a second place a node is described ([ADR 0008](adr/0008-node-generation-is-derived-not-registered.md)).

So a trigger is an **ordinary tool** whose `execute` returns the payload:

```ts
trigger: { kind: 'WEBHOOK', payloadField: 'payload', mustBeRoot: true }
```

It is registered in `packages/tool-registry` beside every other tool. It goes
through admission (reserving nothing), the queue and the worker unchanged. The
binding picker reads its `outputSchema` like any other node's. Cancellation, the
run view, the log trail and retries all work on it with no new code.

The cost is one no-op job per run — microseconds, no reservation. What that buys
is the complete absence of special cases, and one thing more: the payload lands
in `Job.input`, so **"what did the webhook actually send" is answerable from the
job detail page**, and re-running that job replays it. Putting the payload on
`ToolContext` instead would have worked and would have thrown both away.

The only engine change is in `startNode`:

```ts
const trigger = resolveToolManifest(tool).trigger;
const withPayload = trigger
  ? { ...resolved, [trigger.payloadField]: run.triggerPayload ?? null }
  : resolved;
```

That is input resolution — precisely what ADR 0005 says the orchestrator does.

## Binding to a payload nobody declared

A webhook's body is whatever the caller sends, so its shape is not knowable when
the workflow is saved. That looks like it should break save-time binding
validation, and it does not:

`z.unknown()` emits `"body": {}` in the JSON Schema, and `hasOutputPath` returns
`true` the moment it reaches a node with no `properties` — deliberately, per its
own comment. So `body.customer.email` validates at save and resolves at run,
with a genuinely absent value reported by the resolver at the point it is missing.

The trigger declares only the top level: `body`, `headers`, `query`, `method`,
`path`, `receivedAt`.

If you want the shape checked, list the paths on the node:

```jsonc
{ "requiredFields": ["orderId", "customer.email"] }
```

The run then fails **at the trigger**, naming every missing field at once, rather
than three nodes later with an error about a binding.

## Graph rules

`validateGraph` enforces two things about triggers, at save time:

- **A trigger must be a root.** A node running before the thing that started the
  run is a contradiction, not an unusual graph.
- **One trigger of each kind per workflow.** One webhook URL feeds one node. Two
  would be ambiguous, so both are flagged and you choose which to keep.

## Webhooks

### The URL

`POST /webhooks/:token`, where the token is 16 random bytes as hex. It lives on
a `WebhookEndpoint` row, **not in the graph** — so an exported workflow carries
no credential, and importing one does not inherit a live, publicly reachable
endpoint.

```bash
POST /workflows/:id/webhooks   { "nodeId": "hook", "authMode": "HMAC_SHA256" }
→ { "url": "/webhooks/842cd8…", "secret": "ADCnY3z8…" }   # shown once
```

Rotating issues a new token and secret and invalidates the old ones immediately:
`POST /webhook-endpoints/:id/rotate`.

### Authentication

This is **the only unauthenticated route in the system besides `/health`**, which
is why it has more than a URL standing in front of it.

| Mode | What is checked |
|---|---|
| `NONE` | Only the token. Fine on a private network; think before exposing it. |
| `BEARER` | `Authorization: Bearer <secret>`, compared in constant time. |
| `HMAC_SHA256` | A signature over the body, with replay protection. |

The signature is over `"<timestamp>.<raw body>"`, not the body alone:

```bash
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)

curl -X POST "$URL" \
  -H "x-homelab-timestamp: $TS" \
  -H "x-homelab-signature: $SIG" \
  -d "$BODY"
```

Signing the body alone would make a captured request replayable **forever**.
Including the timestamp, and bounding how old it may be (`toleranceSec`, 300 by
default), is what closes that. The raw bytes are used, not the re-serialised
body — key order and whitespace would otherwise change the signature.

**Every refusal answers the same way.** An unknown token, a disabled endpoint, a
missing signature and a wrong signature all return `401` with the same message.
A distinguishable `404` would make the route an oracle for guessing which tokens
exist. The actual reason is logged, never returned.

Rate limiting is a Redis `INCR` with a one-minute window, 60 requests per token.
Redis being unreachable fails *open on the rate limit only* — authentication
still applies.

### Getting a result back

Runs are asynchronous, so there are two honest answers:

```
POST /webhooks/:token          → 202 { runId, status: "QUEUED", statusUrl }
POST /webhooks/:token?wait=1   → 200 { runId, status, durationMs, outputs }
```

`wait` holds the request until the run reaches a terminal state, bounded by the
endpoint's `waitTimeoutMs` (30s default, 120s ceiling). It subscribes to the
existing event stream rather than polling, and reads the row at the end — the
event is a notification, the row is the truth
([ADR 0002](adr/0002-database-is-the-source-of-truth.md),
[ADR 0003](adr/0003-sse-for-live-updates.md)).

**A timeout returns 202, not 504.** The run is perfectly valid; the caller merely
stopped waiting. A 5xx would invite a retry, and the retry would fire the
workflow a second time.

### What is stored

Credential-carrying headers — `authorization`, `cookie`, `x-api-key`,
`x-homelab-signature` — are stripped before the payload is persisted. The whole
header set goes into `Job.input` so a node can bind to it, and from there it is
rendered on the job detail page and included in exports; an `authorization`
header sitting in that row would be a stored credential nobody meant to keep.

The body is **never logged**. It is arbitrary third-party data and routinely
carries personal information.
