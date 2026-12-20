# 12. A tool result may carry detail beside its output

Status: accepted

## Context

An HTTP node knows its status code, its response headers, how long the request
took and how many redirects it followed. A screenshot node knows the dimensions
it captured. An AI node knows which model answered and what it cost.

None of that is what a downstream node binds to, and all of it is worth showing.

Putting it in the output is the obvious move. It is also the one that quietly
ruins the binding picker: every field becomes a bindable path, `outputSchema`
stops describing what the node produces, and a downstream node can come to
depend on `status` in a way that makes changing the shape a breaking change.

## Decision

`execute` may return either its output, exactly as before, or an envelope:

```ts
toolResult(output, { metadata, metrics, logs })
```

The worker splits them. `output` is stored where output has always been stored;
the extras go to a separate `metadata` column that the run view renders only
where it has content.

The envelope carries an explicit `__toolResult` marker. Without one, a tool
whose genuine output has an `output` key — a formatter, a renderer — would be
silently unwrapped and lose its own shape. A tool opts in rather than being
guessed about.

## Consequences

**Nothing that exists changes.** A tool returning a bare value takes the same
path it always did, every saved binding still resolves, and no schema moved.
That is the property that made an envelope preferable to widening `NodeRun`
with typed columns per concern.

**Malformed extras are dropped, not fatal.** Presentation detail must never be
able to fail work that actually succeeded.

**The unbuilt nodes have somewhere to put their output.** A logger, a database
query, a shell command, a code runner, a monitor — each has secondary output
worth showing, and none of them now requires the workflow engine to learn
anything.

**Failures got the same treatment**: `errorCode` for recognising a failure
without matching on prose, and `remediation` for what to do about it. A failure
an operator cannot act on is one they will ask about instead of fixing.
