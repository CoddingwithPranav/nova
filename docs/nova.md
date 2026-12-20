# Nova

Nova is the lab's own agent. You tell it what you want; it reads the tool
registry, writes a workflow graph, and hands it to the orchestrator that runs
everything else. It is at **/nova** in the dashboard.

The design and the reasoning behind it are in `docs/adr/0037`.

## What it can do

**Read anything, for free.** Which tool does a thing, what its inputs are, what
ran last night, why a node failed, how a post performed. None of this spends
quota and none of it asks permission. That includes **anything current**: she
cannot search the web herself, so she runs the lab's own search tool —
`antigravity.chat` with web search on — and reads the answer back.

**Plan, for free.** It can write a whole workflow and check it against the same
validator the canvas uses, without running anything. If the plan is wrong it
reads the problems and repairs it.

**Look after the lab** (2026-10-06, `apps/api/src/nova/lab-tools.ts`).
`lab_health` is one free read of what could be holding work up: gateway
accounts that need a person, Flow's usable accounts and queue, Antigravity
accounts cooling down, quiet hours, the server's memory and disk, and what
failed today, as plain sentences under `problems`. `list_ideas` and `set_idea`
are the Ideas page (save, dismiss, mark your own idea an example);
`research_ideas` queues fresh research and asks first, because it spends
Antigravity quota. `delete_runs` removes finished runs from history (found with
`history`, which now filters by status). It asks first because it cannot be
undone, and the files are kept. Each calls the same service the dashboard
uses.

**Start work, once you say so.** Running a workflow or a single tool spends real
quota and may publish publicly, so Nova asks first — every time, with what it
will cost.

## When more than one tool would do

Ask for "a video" and several registered tools could make one. Rather than
picking silently, Nova offers them: a card in the conversation with each
candidate, what it costs and how healthy it is — all read off the manifest, so
a row cannot claim a tool is free or real because the model believed it was.

**Picking one also authorises it.** The tool you choose runs without a second
card, because asking "which one?" and then "are you sure?" for a single action
is what would make the chooser worse than no chooser. That authority is good for
exactly one run and does not outlive the question it came from.

The card blocks the turn exactly as a confirmation does, declines itself after
ten minutes, and can be answered by voice as well as by clicking. **None of
these** is a real answer rather than a cancel — it tells Nova to ask what you
would prefer.

## What it asks before doing

Its gated meta-tools are: starting a workflow run, running one tool on its
own, retrying a run's failed nodes, scheduling, exporting an edit, researching
ideas and deleting runs. Nothing else is — in
particular **stopping is never gated**. A confirmation in front of "stop" would
mean Nova cannot obey the most urgent thing anyone says to her, while the run
she was told to stop keeps going behind the dialog.

The card names the action and the cost, and the turn waits. Answering **No**
tells the model plainly that you declined, so it asks what you would prefer
rather than trying again. An unanswered card declines itself after ten minutes.

The gate lives in the loop, not in the prompt — a prompt is something a model
can be argued out of.

## What one real run looked like

Asked for *"a two-node workflow: ask Antigravity to write one short sentence
about the sea, then speak it with Kokoro"*, Nova searched the registry twice,
read both schemas, and proposed a plan that validated on the first try — then
asked before running it. The run produced a real MP3 of the sentence it had
just written:

> The sea hurled itself against the rocks like something that had never learned
> to be still.

The graph it wrote put both credentials in as literals, bound the speech node's
`text` to the writer's `text` output, and left the positions to `layoutGraph`.
That is the whole shape of what Nova does.

### The bottom panel: one result, and the steps beside it

The **right** of the panel lists every step Nova took in the conversation. Each
step has a faint bar showing how long it took. A step that made something (a
tool run or an automation run) is a button: clicking it shows that result on
the **left**, one at a time and at full size. That result can be a picture, a
video, a track, text, or a [visual](tools/visual.md) rendered in place. The
newest result is selected automatically unless you picked another in the last
30 seconds.

### She comes back when work finishes

A render outlives the turn that started it. When everything the turn started
has settled, the API runs one more turn (`followUp` in `nova.service.ts`). That
turn reads the result and reports it in a sentence or two. The report reaches
you in two ways:

- **On screen:** the page holds `GET /nova/conversations/:id/events` open for
  the conversation and draws the report as a turn without a question.
- **Out loud, on the phone:** the voice socket subscribes to the same bus and
  sends the report as `say` frames, sentence by sentence.

The report never talks over you. It waits for a turn you have in flight, and a
turn you start while she is reporting waits for her to finish.

Two things used to hide the report, and both are fixed. It was always written
to the database, but the finished live turn was never cleared, so the
transcript hid every stored message after your last question. Your "is it
done?" was what made it visible.

### Visuals

For an answer that is better seen, such as the weather or a channel's numbers,
Nova can follow the data tool with `visual.html`. That tool designs a page for
the data, and the page appears in the results panel.

### Email

Nova writes an email body in markdown. It is sent as a formatted HTML email
with the markdown kept as the plain-text copy.

The panel can be pulled off the bottom
edge into a panel you can move and resize; its position is remembered per
browser, and the arrow in its title bar puts it back.

## Where it is

Nova is not a page. The orb sits in the vitals rail at the top of every screen,
showing what she is doing, and clicking it opens her full screen over whatever
you were looking at. Closing it leaves the conversation running — a turn in
flight survives, and the mark keeps reporting it.

Open it with the orb, close it with Escape. `/nova` still works and does the
same thing, for the sake of old links.

## Talking to it

**On the web Nova is typed to.** She speaks and hears only in the Android app
(ADR 0040), where the phone runs the voice and the listener itself: no cloud,
no quota, no audio uploaded. The app's Settings → Voice downloads them once.
`docs/nova-voice.md` has the protocol and the numbers.

On the phone she listens continuously and shows the words as you speak. She
sends when you stop and answers aloud a sentence at a time as she writes. Stop
(or one press of a headset's button) cuts her off mid-word. **She hears
English**; ask in Hindi by typing and she answers aloud in Hindi.

A spoken turn is answered more briefly than a typed one, on purpose: a
paragraph read aloud is unbearable, and the full version is on screen anyway.

## The hologram, and your hands

The orb is a JARVIS-style hologram of Nova's memory, and every part of it is
real. It uses the same graph as the brain view, and the readout in its corner
gives the counts:
- **Globe:** her tools and documentation pages sit on the surface, in their
  lobes' directions, joined by synapse arcs.
- **Core:** her memories, with dendrites reaching out to what they relate to.
- **Segment ring:** one arc per tool category, sized by how many tools it holds.
- **Tick ring:** one tick per documentation page.

**Colour:** each kind of thing has its own hue, the same one the brain view
uses: memories in the signal colour, tools in `--color-trace-gpu`,
documentation in `--color-trace-memory`. Each tool category's arc uses that
category's accent from the canvas, and the activity ring uses
`--color-trace-cpu`. The colours change with the theme and never with Nova's
state.

**Mouse:** the wheel zooms, dragging turns the hologram, and a double-click
resets both. A pinch gesture overrides the wheel while you hold it.

It shows what Nova is doing: idle, listening, thinking, **working** (a run is
in flight and the answer is minutes away), or speaking. The sweep ring and
scan band speed up while she works. The memories a turn recalls
flash.

Turn on the **Hand** switch in the vitals rail for gestures. It uses the
webcam and is off until you ask.

Gestures drive the whole lab, not only Nova — the camera is opened once and
every page can be reached with it. **There is no video preview.** A live
picture of your own hand pinned to the corner of every page is in the way, and
the camera does not need watching to work; the lit lamp in the vitals rail is
what tells you it is open, and Nova's own panel lists the vocabulary, the pose
being read, and a ring filling through the hold.

| Gesture | What it does |
|---|---|
| Thumbs up | **Confirm** a pending spend — or, with nothing waiting, open the item you are on |
| Thumbs down | **Decline** it |
| Point, then swipe sideways | Previous or next page |
| Point, then swipe up or down | Move through the items on the page |
| Thumb and finger, pinch or spread | Zoom the hologram or the brain |
| Point at a neuron and hold | Open it (the brain only) |
| Point, then swipe sideways | Walk to the strongest or weakest connection (the brain only) |

Swiping up and down moves a **focus ring** through whatever the page has
marked — the tools on Tools, the workflows on Automation — scrolling it into
view as it goes, and thumbs-up opens it. It is a focus rather than a cursor on
purpose: a pointing finger driving a pointer is jittery at a metre and
dangerous next to a Delete button.

Fist, open palm and two fingers do nothing any more (2026-09-25). Stop Nova,
open or close her, change the theme and dictate from the screen instead.

**How long a gesture must be held depends on what it costs.** Confirming and
declining take six frames; everything else fires in two, which
is close to the prototype these came from. The hold exists so a gesture cannot
fire on the way to itself — a fist is the pose a hand passes through reaching a
thumbs-up, and a fist confirming a run would be the worst way to lose an hour
of quota — and that reasoning only applies to the gestures with consequences.

The two thumb gestures are read before anything else. Thumbs-up is the only one
that costs money, and thumbs-down throws away an approval that waiting will not
give back — so both check the thumb is genuinely raised or lowered, and a fist
is excluded from both.

**The camera is off until you ask, remembered per browser, and lit in the rail
whenever it is open.** Everything works by keyboard alone.

## What it remembers

Nova searches the lab's own writing — every ADR, every feature page, CLAUDE.md,
and every tool's schema — by meaning rather than keyword, through the `recall`
tool. Ask it *why* something works the way it does and it will look it up
rather than guess.

**Tell it to remember something and it will**, for every conversation after
this one — a preference, an account, a decision, a correction. It says so when
it does. What it has been told is listed in the Memory panel on the surface, and
every entry there can be deleted: a memory nobody can read is one nobody trusts,
and a wrong fact is worse than a missing one because it is recalled confidently
for ever. That corpus is separate from the indexed documentation, and a reindex
never touches it.

**Rebuilding the index** is `POST /nova/memory/reindex`, and it is worth doing
after writing docs. Tool documents look after themselves: every API boot
compares them with the registry and re-embeds the tool rows alone when they
differ (`syncToolDocuments`), so a deploy that adds a tool is recalled from
the first turn. Nova's prompt also carries a one-line catalogue of every
enabled tool, generated from the registry under the quick reference, and
`find_tools` ranks by where the words land (`tool-search.ts`) rather than
listing the first thirty alphabetically. `GET /nova/memory` says how much is
indexed. The embedder runs in the lab itself, so neither costs quota and
neither can be rate-limited.

## The brain

The panel beside the conversation can show Nova's **brain** instead of the orb.
The **Brain · Orb** switch in its corner picks one, and the choice is
remembered per browser. The brain is her actual memory:

- **Memories** (the theme's signal colour, at the core) are one neuron per
  fact she was told. These are the only neurons that can be forgotten.
- **Capabilities** (front lobes) are one per tool, grouped by category.
- **Knowledge** (back lobes) is one per documentation page. A page's chunks
  are averaged into a single neuron, so the brain stays at a couple of
  hundred neurons rather than fourteen hundred indistinguishable ones.

**Synapses are nearest neighbours by meaning.** They use the same embeddings
`recall` searches, so what is drawn connected is what she would recall
together. When a turn starts, the neurons recalled for it **fire** (the
`recalled` event). When she `remember`s something, a new neuron **grows**, with
its synapses drawing outward, and a caption names it.

**Adding a memory moves nothing else.** The layout (`brain-layout.ts` in
`shared`) relaxes the tools and docs once, deterministically from their ids,
and then places each fact on its own at the centroid of what it connects to.
A structural neuron never takes a fact as a neighbour, because one that did
would reshape the whole brain on every `remember`. `brain-layout.test.ts`
holds that property.

Click a neuron, or hold a pointing finger on it until the ring fills, to open
it. The card shows what it holds and what it connects to, and each connection
travels there. Drag to orbit, scroll or pinch to zoom, and click empty space to
step back out.

`GET /nova/memory/graph` serves neurons, synapses and positions with no
content (about 40 KB), cached until a memory is written, forgotten or
reindexed. `GET /nova/memory/neuron?id=` serves one neuron's content. The id is
a query parameter because a doc neuron's id is a path, and nginx decodes `%2F`
when it strips `/api`.

It is four draw calls whatever the size of the memory:
- somas, synapses and signals are one buffer each, plus a faint cortex that
  gives the outline;
- signals move along their synapses in the vertex shader, so there is no
  per-frame work on the CPU;
- it draws at half rate when nothing is moving and not at all in a hidden tab;
- bloom is off on a light theme, where it would bloom the ground white.

## Outside tools, over MCP

The **MCP** chip in Nova's header (also Settings → MCP) connects remote Model
Context Protocol servers, and their tools join hers on the next message.

- **Add server:** paste the URL, e.g. `https://mcp.deepwiki.com/mcp`, which
  needs no sign-in. Leave *Sign-in* on **Detect** and the lab connects without
  credentials; if the server answers 401 it becomes an OAuth server and its
  sign-in opens in a popup. On a phone it opens as the whole tab, because
  popups are blocked there. **API key / headers** sends fixed headers,
  stored sealed in the vault and never shown again.
- **Each tool is Off, Ask or Auto.** *Ask* shows the same confirm card as a
  render, and *Auto* runs it without one. A tool the server marks read-only
  starts on Auto; everything else starts on Ask. The server's word is only a
  hint, so the switch is yours. *Asks first* in the header governs these
  cards too, and an unattended follow-up never runs an *Ask* tool.
- **Nova sees at most 40 MCP tools per message.** The panel says when you are
  over that; switch off what you do not use.
- **What a server returns is treated as data.** Nova is told that anything
  marked `untrusted` came from outside and never gives her instructions.
- **Remote HTTP only.** Nothing is ever launched on the server, and every
  request goes through the lab's SSRF guard. A server on your own network
  needs its host in `HTTP_ALLOWED_HOSTS`, and the panel says so when that is
  what refused it.

Why each of those choices was made is in
[ADR 0039](adr/0039-nova-reaches-mcp-servers.md).

## Things worth knowing

**The account and model are yours to move, at any time.** The chip in Nova's
header (model · account) opens a menu listing every Antigravity account with
its readiness (ready, cooling for N minutes, or why not), and every model that
can call tools. A switch applies from the next message and the conversation
carries over: the whole transcript is resent every turn anyway, so a move costs
only the upstream session's cache. Each reply records the model and account
that wrote it, and a thought signature from another model is dropped, because
it is valid only for the model that wrote it. *New conversation on this
account* starts a fresh thread on the chosen pair. Before any conversation
exists, the pick is remembered in this browser for the next one. When the
fallback ladder answered on a different model, the chip shows it
(`↳ gemini-pro`), so a switch that came back from another model does not read
as a switch that failed. If the chosen account cannot serve, the refusal names
another account that can.

**It walks models, not accounts.** If the model you chose is rate-limited, Nova
tries the next one on the same account — a 429 is about the model far more often
than the account, and nothing was submitted, so nothing is lost. It never moves
a request to a different Google account.

**It never guesses an id.** Tool ids, credential ids, run ids: if it does not
know one it will say so and offer the tool that would find out. If you catch it
inventing one, that is a bug in the prompt, not a quirk — say so.

**It fills in what the lab already knows.** An account field is filled when
exactly one account of that type is connected, and a field with a default gets
the default. When there is a real choice — two YouTube channels, a required
setting with several values — Nova shows a card with the options instead of
asking in words; the first option is already picked, so Continue is usually
the only click. An id the model made up is ignored and filled properly.

**A multi-step request runs as a draft, then Nova offers to keep it.** When a
request needs several tools, Nova writes a small automation and runs it, reads
back what each step produced and answers you. Then a card asks whether to keep
it: you can rename it, put it on a daily, weekly or every-few-minutes schedule,
or discard it. An unsaved draft never appears on the Automation page and is
deleted after a week. A plan that fails validation is never saved at all; Nova
gets each problem back with its exact fix.

**She knows the date, your places, and — if you allow it — where you are.** Each
turn tells her the date and time at home, your saved places and the device
position, so the weather "at home" or "here" is never a guess.

**Activity keeps the whole conversation.** Every step and every result Nova
produced in this conversation stays in the bottom panel, turn by turn, until you
start a new one.

**It tells you when long work finishes.** A render can take longer than the
turn that started it. When it finishes, Nova comes back on her own and says
what was made; the result also appears in the Activity panel at the bottom,
where pictures, clips, tracks and written answers preview in place.

**It cannot search the web directly.** Google's own grounding replaces the tool
list rather than joining it, so switching it on would take away everything Nova
can do. Ask it to use the lab's search tool instead.

**A turn is not a Job.** It streams inside the API, holds its account for the
length of the turn, and does not appear on the Jobs page. What it *starts* is
an ordinary Job and does.

## When something goes wrong

A failed turn names the real error now. If it says "Internal server error" with
nothing else, that is a gap worth reporting — the log beside it carries the
cause.

The commonest failures:

| What you see | What it is |
|---|---|
| The turn fails instantly on a new conversation | The account is not usable. Check Antigravity → readiness. |
| "Resource has been exhausted" after trying several models | Every model on that account is rate-limited. Use another account. |
| Nova proposes a plan that will not validate | Read the problems it reports; they are the validator's own. Usually a binding to a field that does not exist. |
| Nova invents a tool id | A prompt bug. `prompt.ts` tells it never to guess; the wording may need strengthening for that case. |

## Adding to what it can do

Nothing to register. Nova reads `GET /tools`, so a tool added through the
`add-tool` skill is reachable the moment it is in the registry — the same
property that means the canvas needs no per-tool node.

To change what Nova *itself* can do — a new meta-tool, a different gate — that
is `apps/api/src/nova/toolbox.ts`, and `spends: true` is the whole authority
model.

To change how it talks or plans, that is `apps/api/src/nova/prompt.ts`. It is
in its own file precisely so that someone reading a transcript that went wrong
can edit it without going near the loop.
