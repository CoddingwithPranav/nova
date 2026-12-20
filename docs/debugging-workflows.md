# Debugging a workflow

The short version: **open the run**. Almost everything you need is on
`/runs/:id` — the graph with per-node state, and each node's resolved input and
actual output.

## Read the graph first

Node borders carry the state, in the same colours the rest of the console uses.

| What you see | What it means |
|---|---|
| One red node, everything after it grey | That node failed; the grey ones were skipped. Start at the red one. |
| A node stuck queued, nothing running | The scheduler has not admitted it. Check **System → Waiting on resources**. |
| Everything grey, run still `QUEUED` | No advance happened. Is the worker running? |
| A node running far longer than expected | It will be aborted at its `timeoutMs`. |
| A node red with no job link | Its **input** could not be resolved — a binding problem, not a tool problem. |

Green edges mean data actually flowed along them.

## Then read the node's input

Click the node's row. `INPUT` is the **resolved** input — after literals and
bindings were applied. This is the single most useful field in the system,
because most workflow failures are not tool failures:

| Input shows | Cause |
|---|---|
| A field missing that you expected | The binding pointed at a path the upstream node did not produce. |
| `undefined` or an empty string | An empty literal fell through to the tool's default. |
| The right shape but wrong values | The binding is reading the wrong path — check the upstream node's `OUTPUT`. |
| Exactly what you intended | It really is the tool. Reproduce it on `/tools/:id`. |

That last row is the fork. If the manual run with the same input succeeds and the
node fails, the difference is not the tool.

## Common failures

### "reads from node X, which produced no output"

The upstream node did not complete. Usually it failed first — look further left.

### "X.path was not present in that node's output"

The path exists in the tool's `outputSchema` but not in this particular result —
an optional field, or a nullable one. Check the upstream node's `OUTPUT` and bind
to something guaranteed.

### "reads from X, which does not run before this node"

Save-time error. A binding may only name a strict ancestor. Draw the edge.

### The graph will not save

Problems appear in the editor header, each keyed to the node that owns it. All of
them are reported at once. See
[workflow-schema.md](workflow-schema.md#what-validation-rejects).

### A node retried three times and still failed

Its failure was classified retryable. If it never had a chance — bad credentials,
an unknown place — the tool should throw `ToolPermanentError` so it fails in one
attempt with the same message. See
[the tool contract](tool-contract.md#errors-and-what-gets-retried).

### One node failed and the rest were skipped

Only the nodes *downstream* of the failure are skipped; anything on another
branch finished and kept its output. Fix the cause — the failed node's
`remediation` names it, and for a gateway node the *metadata* section carries
the provider, the account, the route and the gateway's own response — then
press **Retry N failed nodes** on the run page. Only the failed nodes and their
collateral run again ([workflow-execution.md](workflow-execution.md#retries)).

### A gateway node failed and the error says nothing you can act on

It does now: every gateway failure is classified by the gateway's own `code`
and the remediation names the fix — "sign in to gemini.google.com in Firefox
on the gateway machine", "the lane allows more than the gateway does". Every
call is one worker log line (`POST /flow/v1/video → 202 in 1.2 s (account …)`),
so `grep` the job id in the worker log to see the whole exchange. The
[gateway failure table](tools/gateway.md#failures-and-what-each-one-means)
lists every code. If a *completed* node's output looks wrong, its metadata's
`gatewayResponse` is what the gateway actually returned, base64 elided.

### The whole run is stuck at `QUEUED`

In order:

```bash
# 1. Is the worker up and admitting?
pnpm dev 2>&1 | grep '"scope":"scheduler"'

# 2. Is anything blocked, and why?
curl -H "Authorization: Bearer $HOMELAB_API_KEY" localhost:3001/system/resources | jq '.blocked'

# 3. Is the queue moving?
curl -H "Authorization: Bearer $HOMELAB_API_KEY" localhost:3001/system/resources | jq '.queue'

# 4. Is Redis reachable?
redis-cli -p 6380 ping
```

`waiting` high with `active` at zero and nothing blocked means the worker is not
consuming. Restart it; recovery releases expired leases on start.

## Insert a Logger

When a value is not what you expect, put `tools/logger` between the two nodes.
It records what passes through and returns it unchanged, so inserting it never
alters what the rest of the workflow receives. Its `summary` field
(`object{a, b}`, `array(12)`) is usually enough to spot the shape mismatch.

## Test one node

Select a node in the editor and press **Test node**. That runs it and its
ancestors — the same engine on a smaller graph, not a separate path — so you can
iterate on one step without re-running the whole thing.

## Search the logs

```
/logs?workflowRunId=…
```

Every line every node produced, in order, with its level and duration. Filter by
`level=ERROR` to jump straight to failures. Rows link back to their job and run.

## After a crash

On start, the worker fails jobs whose resource lease expired, releases those
leases, and settles runs whose nodes are all terminal but which were still marked
`RUNNING`. A run that looked stuck before a restart should be correctly failed
after it.

If a lease leaked — System shows capacity reserved with nothing running:

```bash
redis-cli -p 6380 hgetall homelab:resources:leases
```

Restarting the worker clears expired entries. Do not delete the key by hand while
jobs are running; you would be telling the scheduler that in-flight work is free.
