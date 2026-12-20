# 37. Nova is a loop over the manifest

Status: accepted
Date: 2026-09-21

## Context

Everything this lab can do is reachable only by someone who knows where it
lives. Building a video means knowing which of fifty tools writes a script,
which draws a character sheet, how a binding names an upstream field, which
node pauses for approval and which lane a Flow render draws from. The canvas
makes that legible; it does not make it *sayable*.

The parts needed to close that gap were already here and already paid for. One
tool definition produces everything else (ADR 0008), so `GET /tools` publishes
a JSON Schema per tool — which is the same shape a model's tool-use API wants.
And `packages/antigravity` already round-trips function calling: `codec.ts`
encodes OpenAI `tools`/`tool_choice`/`tool_calls` into Gemini
`functionDeclarations`/`functionCall`, and decodes calls back out of streamed
frames. The `AntigravityMessage.toolCalls` comment records what was missing —
*"A person pastes the result — nothing here executes one."*

## Decision

**Nova is that loop, closed.** Four decisions make it, and each of them is a
rejection of the obvious version.

### It does not get fifty tools

The obvious build hands the model every `ToolDefinition` as a callable
function. That is wrong twice: fifty JSON Schemas is an enormous cost in the
context of every turn, and it makes the agent walk a pipeline node by node —
a second orchestrator, worse than the one that exists.

So **manifests are data Nova reads, not functions it calls**. Its surface is a
handful of meta-tools rather than the registry's fifty: `find_tools` and
`describe_tool` read the registry, `list_workflows` and `propose_workflow`
plan, `run_workflow` and `run_tool` start work, `check` and `history` read what
happened, `stop_run`, `stop_job` and `retry_run` change what is running, and
`recall`, `remember` and `forget` carry facts between conversations, and
`choose_tool` puts a fork to the operator when several tools would do. Fifteen
at the time of writing; the number is not the point and is not a contract. Adding a tool to the lab adds it to
Nova's reach with no change here, for the same reason the palette needs none.

### The unit of work is a graph, not a step

Nova writes a `WorkflowGraph` and hands it to the orchestrator. It inherits
bindings, parallelism, approval gates, admission, pacing, *Retry failed nodes*
and the canvas, because those are properties of a run and not of an agent. Its
job ends at submit: a fifteen-node content run is an hour of work, and a loop
babysitting it would hold an Antigravity account for the duration to do
nothing.

Node positions are computed with `layoutGraph`, never asked for. A layout is
derived from edges, and a model inventing coordinates produces a canvas nobody
can read.

### The authority gate is a property of a tool

`run_workflow` and `run_tool` carry `spends: true`, and the loop will not
invoke either until `confirm` answers. The gate is in the loop rather than in
the prompt because **a prompt is something a model can be argued out of**.

Splitting `propose_workflow` from `run_workflow` is what makes this liveable:
proposing is free, so the model may plan, get it wrong, read the problems and
repair — all without asking anyone for anything.

`choose_tool` uses the same gate and carries `spends: false`, because choosing
costs nothing — but taking an option **authorises that tool id once**, so
`run_tool` does not then ask again. Asking "which one?" and "are you sure?" for
one action is what would make the chooser worse than no chooser; single use is
what keeps it a gate rather than a standing permission.

**Amended 2026-09-24 — a third gate, `fields`, ahead of the spend gate.** The
loop gained an optional `prepare` step that runs before `confirm`, and the API
uses it to complete a call from what the lab knows: a sole account, an explicit
default. Only a real choice reaches the operator, as one card of options built
from the vault and the tool's schema — never from the model, so a card cannot
offer an account that does not exist. `choose_option` puts the model's own
"which one?" through the same card. The alternative, asking in prose, made the
operator type an answer the model then had to match against ids it had never
been shown.

The turn **blocks** while a gate is open, holding its account's queue slot.
That is the deliberate trade: the operator is looking at the page and answering
takes a second. An unanswered gate declines itself after ten minutes, and an
abandoned stream releases every gate it was holding — declining is the safe
direction, because nothing has been spent.

### The loop is pure

`packages/agent` has no database, no queue and no HTTP; everything that touches
the world arrives as `AgentDeps`. The cases worth being certain about are the
ones a running lab makes expensive to reproduce: a model that calls the same
tool forever, a tool that throws mid-chain, a confirmation declined after the
model has committed to a plan, an abort between a call and its result. None of
those need Postgres to be true.

Every failure inside the loop is **answered to the model rather than thrown**.
An invented tool id comes back with the list of real ones; malformed arguments
come back saying so. A model that can read what went wrong can try something
else; a thrown error ends the turn and leaves the operator with nothing.

## Consequences

**Nova's memory is not `ctx.memory`.** That is per-run, per-scope, append-only
state a *tool* reads through `ToolContext` (ADR 0029). Nova's is conversational
and semantic. Keeping them apart is what stops a tool quietly depending on
something a person said out loud.

**A turn is not a Job**, like an Antigravity chat turn and for the same reason:
it streams. ADR 0005's rule is about work, and what Nova starts *is* a Job.
The consequence is that a turn holds a per-account queue slot the scheduler's
ledger cannot see (`gateway.ts:426`) — fine while a person is chatting, and a
real problem the day Nova runs on a schedule and contends with `idea.generate`
for the same accounts with neither aware of the other.

**`web_search` is hard-wired off.** Google's grounding *replaces* the tool list
upstream rather than joining it, so asking for it would silently remove
everything Nova can do. Searching the web is a registered lab tool instead,
which is also the honest description of it.

**`askAntigravity` is no longer the only way a question is put.** It is still
the one place a *one-shot* question goes, and it sends no tools (`ask.ts:360`);
a tool-calling turn goes through `AntigravityGateway.chat()`. The ladder that
walks `MODEL_FALLBACKS` on a 429 lived only in the former, so Nova grew its own
— found on its first real turn, when `gemini-flash` was exhausted on nova while
the same account served `claude-sonnet-4-6` instantly and every quota bucket
read 100%.
