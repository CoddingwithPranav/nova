# Human approval

A gate that stops a run and waits for a person, then routes on what they
decided.

`tools/approval` · `packages/approval-providers` · `apps/worker/src/discord-gateway.ts`

## Waiting costs nothing

A waiting node holds **no worker slot, no resource reservation and no queue
entry**. The run's other branches keep going, the scheduler keeps admitting
work, and a restart of the API or the worker changes nothing — the state is a
row ([ADR 0016](adr/0016-approval-is-an-engine-state.md)).

A `Job` row does exist, in `WAITING`, so the queue can show the one state that
is waiting on you. It is never enqueued while it waits, and becomes `QUEUED`
the moment a decision arrives ([ADR 0019](adr/0019-approval-decisions-route-the-graph.md)).

## Four decisions

| | Means | Carries feedback |
|---|---|---|
| ✅ Approve | Go on | no |
| ❌ Reject | Stop this branch | optional |
| 🔄 Regenerate | Try again from the same brief | **yes** |
| ✏️ Request changes | Try again with a specific edit | **yes** |

The last two are why this is worth more than a yes/no: they send the reviewer's
words back to the node that made the thing.

## Routing on the decision

A connection leaving an approval can carry only certain decisions. Click the
connection in the editor and pick them.

```
                  ┌── approve ─────→ Publish
   Review ────────┼── regenerate ──→ Generate video
                  └── reject ──────→ (nothing — the branch ends)
```

A connection with nothing selected carries every outcome, which is what every
connection did before this existed — **no saved workflow changed**.

Anything reachable only through a branch that was not taken is marked
**skipped**, and the run still completes. A rejection is a decision, not a
fault: reporting a failed run because a person said no would be reporting a
broken automation that worked.

Values are checked when you save. A condition the source cannot produce is a
red mark, not a branch that quietly never fires.

### Using the feedback

The node outputs `feedback`. Bind a downstream node's field to it like any
other value — there is no `{{...}}` syntax, because this repo resolves bindings
rather than evaluating expressions ([ADR 0007](adr/0007-typed-bindings-over-expressions.md)).

```
Review ──(regenerate)──▶ Generate video
                         prompt ← Review.feedback
```

## Where the question is asked

| Provider | Needs | Notes |
|---|---|---|
| Dashboard | nothing | The Approvals page. Always available. |
| Discord | a bot credential | Buttons in a channel, with the media attached. |

**The dashboard is not replaced by Discord, deliberately.** It needs nothing
configured, so a Discord outage, a rotated token or a deleted channel leaves
every waiting run resolvable instead of stranded. Any approval can be decided
either way.

## Discord

### Setting it up

1. Create an application and a bot at
   [discord.com/developers](https://discord.com/developers/applications).
2. Copy the bot token into **Settings → Integrations → Discord**.
3. Invite the bot with **Send Messages** and **Attach Files**.
4. With Developer Mode on, right-click the review channel → **Copy Channel ID**.

**No privileged intent is required**, and asking for one was a real bug. This
used to tell you to turn on **Server Members**, which is privileged exactly as
Message Content is: without it ticked in the Developer Portal, `login()` fails
with a disallowed-intents error and takes down *both* the client that posts the
review and the Gateway that listens for the button — so the approval either
never arrives or arrives with buttons that do nothing, and the cause is a portal
setting rather than anything in the lab.

It was there for the role check, and was never needed for it: Discord puts the
clicker's roles in the interaction payload. Its own documentation has a page
called "you might not need a privileged intent" saying so. If you turned it on
for an earlier version, you can turn it off.

This fix has **not yet been confirmed against a live server** —
[deferred.md](deferred.md) has the exact steps that would confirm it, including
the one case worth testing deliberately: a bot with Server Members *off*.

### It connects outward

The bot opens a **Gateway WebSocket**. Discord's other option — an Interactions
webhook — needs a public HTTPS endpoint, and this lab has none; it would need a
tunnel whose address changes every restart. The Gateway works behind NAT with
nothing exposed, which is the same reasoning that ruled a tunnel out for
Kaggle.

The connection runs under the worker's leader lock. Discord permits one session
per token, so two workers each opening one would knock each other offline in a
reconnect loop.

### Media

Files are **pushed as attachments, never linked**. Nothing here is reachable
from the internet, so a link to `/artifacts/:id/content` would be dead in a
reviewer's client and a signed MinIO URL points at `localhost:9100` — worse,
because it looks like it should work.

That means a hard ceiling: 10 MB on an unboosted server. Over it, a **short
downscaled preview** is generated with the FFmpeg arg builder and attached
instead, and the message says so. For a 20-minute lofi MP4 at 60–100 MB that is
the normal path, not an edge case. A file that cannot be shrunk — a PDF, a JSON
blob — is named rather than sent. **None of these fails the workflow**: a review
that arrives with four of five attachments is still a review, and failing here
would discard everything generated upstream of the gate.

### Feedback comes from a modal

Approve and Reject resolve on the click. **Regenerate and Request changes open
a text box first**, because both exist to send an instruction back to the node
that made the thing — a button carries no words, and a regeneration with no
note is a rejection that spends GPU quota. The note becomes the node's
`feedback` output.

### Who may decide

Leave the user and role lists empty and anyone who can see the channel may
decide — fine for a private server, poor anywhere else, and the message says
which applies. Otherwise a listed user id, or any listed role, is required.
An unauthorised click gets an ephemeral refusal and changes nothing.

**A second click is refused by the database**, not by the button: the decision
is claimed with a compare-and-swap on `PENDING`, so an old message in
scrollback resolves nothing. The message is edited to show the outcome and its
buttons removed once decided.

## Timeouts

`timeoutHours` — 0 waits indefinitely. `onTimeout` decides what an expiry means:

| | What happens |
|---|---|
| **fail** *(default)* | The run stops. Nobody decided, so nothing is assumed. |
| reject | Takes the rejected branch. |
| regenerate | Takes the regenerate branch. |
| approve | Only for a gate that is a courtesy, never a control. |
| continue | Carries on with no verdict. |

The default is `fail` deliberately: this gate sits on the path to publishing
something, and "nobody looked at it" must not become "so we published it".

A sweep runs every minute, so nothing sits in `waiting_for_approval` forever.

## Testing the node

Node test runs only that node — it posts the message and returns without
parking the workflow, so you can check delivery without holding a real run
open ([ADR 0017](adr/0017-a-node-test-is-a-bare-job.md)).

## Adding a provider

Implement `HumanApprovalProvider` in `packages/approval-providers` and register
it. Telegram, Slack, email or a push notification are each a file — the
workflow engine knows nothing about any of them, because where a question is
asked is a delivery detail and the gate is an engine state.

The interface deliberately has no `waitForDecision(): Promise<Decision>`: a
promise that resolves in six hours needs a process to hold it, and that process
gets restarted. A provider *delivers* a decision by calling the resolver, and
the durable state is the row throughout.

## A review at the end of a run

A gate with no edge leaving it — the phone review that ends every content
automation — does not hold its run open (operator, 2026-10-07). The
request is created and delivered as usual, then the node and its Job are
marked COMPLETED with `{ delivered: true, approvalId }` and the run settles.
The review stays pending on the phone and the dashboard; deciding it records
the verdict on the request and on the node's output, and resumes nothing.
An expiry likewise only records `EXPIRED`. A gate whose decision routes the
graph (`when` edges) still waits as before.
