# Node results: output, and everything beside it

A tool returns the value downstream nodes bind to. Some tools also know things
worth showing that are *not* that value — an HTTP status and response headers, a
screenshot's dimensions, which model answered and what it cost.

Putting those in the output would be the obvious move and the wrong one. Every
one of them would appear in the binding picker, and `outputSchema` would stop
describing what the node actually produces. So they travel beside it.

## Returning one

Nothing changes for a tool that does not need this:

```ts
async execute(input, ctx) {
  return { temperature: 21.5, conditions: 'Clear' };   // still fine, forever
}
```

A tool that does, wraps:

```ts
import { toolResult } from '@homelab/shared';

async execute(input, ctx) {
  const started = Date.now();
  const response = await fetch(input.url);

  return toolResult(
    { status: response.status, body: await response.json() },   // bindable
    {
      metadata: { contentType: response.headers.get('content-type') },
      metrics: { durationMs: Date.now() - started, redirects: 2 },
      logs: [{ level: 'WARN', message: 'Followed a redirect to another host' }],
    },
  );
}
```

The worker unwraps it: `output` goes exactly where output has always gone, and
the extras go to a separate `metadata` column. **Every existing tool, binding
and saved graph is unaffected**, which is the property that made this worth
doing as an envelope rather than a schema change.

| Key | For |
|---|---|
| `metadata` | Facts about the execution. Rendered as a key/value table. |
| `metrics` | Numbers worth comparing: durations, sizes, counts, costs. |
| `logs` | Lines worth keeping with the result, beyond the `ctx.logger` trail. |

## Why there is an explicit marker

`toolResult` stamps `__toolResult: true`. Without it, a tool whose genuine
output happens to have an `output` key — a formatter, a renderer — would be
silently unwrapped and lose its own shape, breaking every binding into it.

The marker means the ambiguity cannot arise: a tool opts in rather than being
guessed about. It is stripped before the output is stored, so nothing downstream
sees it.

## Malformed extras are dropped, not fatal

If `metrics` contains something that is not a number, the extras are discarded
and the output is stored as normal. Presentation detail must never be able to
fail work that actually succeeded.

## What the run view shows

Only sections that have content. A tool returning none of this shows no extra
panels rather than three empty ones — `hasExtras()` is the predicate.

This is also the extension point for the nodes that have not been built yet: a
logger, a database query, a shell command, a code runner, a monitor. Each of
them has secondary output to show, and none of them needs the workflow engine to
learn anything new.

## Failures carry the same idea

A failed node records more than a message:

| Column | What it holds |
|---|---|
| `error` | The human-readable message. |
| `errorCode` | A stable name — `TIMEOUT`, `PERMANENT`, `ARTIFACT_TOO_LARGE`, `TOOL_INPUT_INVALID`. Recognising a failure without matching on prose that is free to change. |
| `remediation` | What to actually do about it, when the tool knew. |
| `durationMs` | How long it ran before it failed. |

A tool supplies the last of those deliberately:

```ts
throw new ToolPermanentError(
  'Groq rejected the API key',
  cause,
  { remediation: 'Check the key in Settings → Integrations, then test the connection.' },
);
```

The remediation is written into the job's log trail as well as the row, so the
log viewer alone is enough to act on a failure. A failure an operator cannot act
on is a failure they will ask about instead of fixing.
