# AI Home Lab

A self-hosted lab that runs AI tools as background jobs, composes them into
visual workflows, and schedules all of it against the machine's real capacity.
TypeScript end to end; Python AI services are external services behind HTTP
adapters, never in-process dependencies.

**One tool definition produces everything else** — the manual run form, the
automation node, the API capability, the resource reservation, retries, logs and
history. Preserve that property.

## Layout

```
apps/dashboard            Next.js 16 — operations console, plus Workboard and Momentum
apps/api                  NestJS 11 — auth, tools, jobs, workflows, runs, logs, monitoring
apps/worker               admission loop + tool worker + workflow orchestrator
apps/mobile               Expo (Android) — Nova by voice over Bluetooth, Performance, Files (docs/mobile.md)
packages/shared           Zod contracts shared by all three
packages/db               Prisma schema + generated client
packages/tool-sdk         ToolDefinition, ToolContext, manifest, registry
packages/storage          StorageAdapter implementations, object keys, provider config
packages/tool-registry    The single registration point for tools
packages/workflow-engine  Pure DAG logic — no database, no queue, no tools
packages/timeline         The editor's pure timeline ops — split, trim, ripple, beats, captions (ADR 0041)
packages/nova-visual      The orb and brain scenes (three.js) — dashboard and phone WebView
packages/scheduler        Resource budget, atomic Redis ledger, admission policy
packages/queue            BullMQ + Redis wiring
packages/credentials      AES-256-GCM vault — the only place secrets are opened
packages/http-client      The one guarded outbound client (SSRF, size, redirects)
packages/mcp              Nova's MCP client — names, policy, schema cleaning, OAuth provider (ADR 0039)
packages/browser          One pooled, lazily-launched Chromium
packages/*-providers      AI, search, stock-media and email vendor abstractions
packages/kaggle           Kaggle notebook executor — image, video, music and TTS
packages/antigravity      Google Antigravity transport — the one provider in-process (ADR 0032)
packages/voice            Sentence splitting for Nova's `say` frames — she speaks on the phone (ADR 0040)
gateway/                  The AI gateway (Python/FastAPI), vendored — the `gateway` container (ADR 0033)
docker/housekeeper        The one container holding the Docker socket: usage, a bounded prune, and auto-heal restarts of `homelab.autoheal` services
packages/approval-providers  Human review channels — dashboard, Discord
packages/templates        Ready-to-install workflows — the catalogue is empty (2026-09-27), to be refilled
tools/*                   Tool packages, grouped by domain (one ToolDefinition per node)
docs/                     One page per feature — docs/README.md is the index
```

## Rules

**Dependency direction.** `apps/*` may depend on `packages/*` and `tools/*`.
`packages/*` never depend on `apps/*`. A tool may depend on `tool-sdk`,
`shared`, and _provider packages_ (`ai-providers`, `search-providers`,
`email-providers`) — which themselves depend on nothing but those two. A tool
must never depend on infrastructure: no `db`, no `queue`, no `storage`, no
`http-client`. Those reach a tool through `ToolContext` instead, which is what
makes them substitutable and what stops a tool opting out of the guards on
them. **Nothing but `packages/db` imports `@prisma/client`.**
`workflow-engine` and `scheduler` depend on `shared` and nothing else in the repo.

**Workboard is shared; Momentum is private** (`docs/workboard.md`,
`docs/momentum.md`). A `Wb*` row's user ids say who did something, never who
may see it — every signed-in user works on the same board. Every `Mo*` row
carries `userId` and every read is scoped by it. Momentum's XP is an
append-only ledger (`MoXpEvent`): a missed day never subtracts, and levels,
region stages and achievements only rise. Quick Reset is the Guide (one
Antigravity question), never a second chatbot, with the offline
`RESET_LIBRARY` behind it. Users are made with `pnpm users` (the API's
`dist/cli/users.js`), because sign-up stays closed on a deployment.

**The database is the source of truth; Redis is transport.** Completed queue
entries are evicted on a timer, so job history, run history, artifacts and the
audit trail must never live in Redis alone.

**One tool registration point.** `packages/tool-registry`. Adding a tool there
makes it listable, validatable, runnable, schedulable and available as a node at
once. Use the `add-tool` skill.

**A node execution is a Job.** Workflow nodes reuse the job pipeline rather than
having their own. That is why they inherit admission, cancellation, progress,
artifacts and retries for free (`docs/adr/0005`). Do not add a second execution
path.

**A node test is a bare Job, not a workflow run** (`docs/adr/0017`). Testing one
node executes exactly that node — no save, no version bump, no `WorkflowRun`,
no ancestors. Bindings resolve from what upstream nodes *last produced*, read
from history; an unfillable one is reported, never invented. `POST
/workflows/:id/run` with `onlyNodeId` is the different act of running a branch.

**Nodes are derived, never registered.** The palette, the node component and the
config panel are computed from `GET /tools` — and so is the phone's Tools screen
(`isPhoneTool`, `packages/shared/src/tool-catalogue.ts`; `docs/mobile.md`). There is no node registry and no
per-tool node component — adding one would create a second place where a tool is
described (`docs/adr/0008`).

**An orphaned job is retried, not failed** (`apps/worker/src/recovery.ts`).
Losing a worker is the textbook transient failure — the work was never shown to
be wrong — so it goes back to `QUEUED` and through admission again, bounded by
the tool's own attempt budget. Failing it outright made every deploy discard
in-flight work. **Its BullMQ entry must be removed first**: Redis persists
across a restart and a leftover entry is picked up before the scheduler's first
tick, so the retry runs unadmitted — no lease, and for a pooled tool no
account.

**A queue delivery with no lease was never admitted, and does not run.**
BullMQ re-delivers a stalled entry on its own when a worker is replaced
mid-render, and that path skips the scheduler: no lease, and for a pooled
tool no account — `scene1` on nova failed "No AI gateway was available" thirty
seconds after the new worker was ready. The orphan sweep never saw it because
the row was not RUNNING when the sweep ran. `deliveredUnadmitted` in the
processor sends a pooled job with no lease back to QUEUED; the checkpoint
resumes the render it already paid for (ADR 0023).

**An outage parks a job; it does not spend attempts** (`docs/adr/0028`). A
failure coded `UPSTREAM_DOWN` or `SIGNED_OUT` (`FailureCode` in `tool-sdk`)
goes back to `QUEUED` with its attempt given back and `Job.outageSince` set,
and the worker's gateway watcher releases it within a minute of the gateway's
`/health` answering; six hours without one fails it. Code only "nothing was
submitted" shapes — a media `timeout` may have spent quota and stays
permanent. A tunnel's own `502`/`530` HTML page is the gateway being away,
never the provider's answer.

**A content refusal is the prompt's fault, on every account.** Never walk the
roster on one (`isContentRefusal`); Flow's "Please edit your prompt and try
again" contains the words of a hiccup and is not one. The video nodes rewrite
the prompt through Gemini up to twice (`tools/apiwrapper/src/refusal.ts`),
keeping the rewrite under the checkpoint's `nodeState` key — the only part of
a gateway checkpoint the submission bookkeeping carries forward. Refusals,
outages and signed-out providers post to Discord (`failure-notifier.ts`,
Settings → Publishing → Alerts), deduplicated in Redis.

**A refusal's *reason* decides its recovery, and there are two rungs**
(`docs/adr/0030`, amended 2026-09-20). `refusalReason` (`gateway-providers`)
reads the verdict off `NodeRun.error` and answers `safety` or `originality`.
**Rung 1 is the frame**: `recoverRefusedFrame` follows the `image` binding back
to the generator (`frameSourceOf`) and resets that chain with
`checkpoint.nodeState.redesign`. For a **safety** refusal it also sets
`unsafe` — so the hint is `SAFETY_REDESIGN_HINT`, *change* the character, with
the cues named — and walks one hop further (`characterSourceOf`) to redraw the
`apiwrapper.character` sheet, because a face the filter refuses is refused in
every later episode. **Rung 2 is the wording**: the refused node alone comes
back with `nodeState.rewriteAfterFrame`, the only thing that raises
`maxRewrites` above 0 for a node with an image, and `rewriteInstruction`
branches on the reason. **Rung 3 is the failure**, and it says both were
tried. `retryFailed` clears `NodeRun.metadata` so the button restarts the
ladder — leaving it made a retry resubmit a byte-identical request. What this
cost: a minors refusal redrew the frame under an instruction reading "keep the
reference character exactly as shown", and Flow refused the new frame for the
same reason 2m36s later, on a second account. Every gateway media prompt carries
`ORIGINALITY_HINT` on the wire — a style guide that names a studio's look
("family-animation-film style") made Flow draw a Disney character into a
frame, and every scene animated from it was refused.

**An unfinished run's files live in the Bin for a day** (ADR 0027, amended).
`metadata.kept` is the only thing that saves them (`POST /artifacts/keep`,
`POST /runs/:id/keep-files`); `expiresAtOf` in
`apps/api/src/artifacts/intermediates.ts` is the one clock. A retry after the
Bin has emptied re-runs the producers whose files are gone.

**Publishing order and gaps live in Settings alone; a full day skips the
post** (ADR 0026, amended 2026-09-15). `publishing.order` (YouTube → Facebook
→ Instagram → TikTok) and `labGapMinutes` decide when one run's publishers
go; `startAfter` returns null for any `social.role: 'publish'` tool, so a
node's `startDelayMinutes` never applies to one. An account at its
`maxPerDay` is *skipped* — Job CANCELLED with `DAILY_LIMIT`, node SKIPPED,
`dailyLimitMessage` on the node, in Discord and as a warning on the Run
button and the approval card — never waited out for a day. Held publishers
are re-paced every 30 s sweep, so raising a limit releases a job parked under
the old one; each new hold reason is a job event, and the canvas shows a
countdown.

**Today's ideas are reading matter, not a queue** (`docs/growth-loop.md`).
`ideas.research` asks Antigravity with web search on, per **topic** — any
subject, managed on the Ideas page (stored as `ideas.niches`, a name in data
that stays) — each on its own cadence (`topicDue` in `shared`), gated on the
last *attempt*; the worker and "Research now" queue the one Job through
`queueIdeaResearch` (`db`). The worker records the list as `ContentIdea` rows
**after** the job completes, skipping any title the topic already holds in any
status — a dismissed idea is a tombstone, and so is a deleted topic's key, until
the operator clears them (*Clear ideas*, *Delete topic and its ideas*, typed
`DELETE`; after that research may repeat a title). Ideas the operator marks
**example** (their own only) reach research as text — `ideaExamples` → the
job's `examples` — to follow, never to copy. **An automated topic is the one
exception to "reading matter"** (operator's call, 2026-09-27): *Automate it*
installs `topic-video-to-phone` for it, and each run's `ideas.next` takes the
oldest unused non-example idea through `ctx.ideas.claimNext` — a status CAS to
`USED`, the same job getting the same idea back on a retry — so a video a day
comes from the topic's queue and lands on the phone under the topic
(`ApprovalRequest.category`). Every other topic is still only read. Nothing else binds
to it: the idea node still writes each episode, and a queue of hand-picked
concepts jumping that queue would make the experiment unreadable.
**Every channel is a topic, and a topic has a format** (operator's call,
2026-09-28; `docs/ideas-studio.md`, Channels). The fifteen YouTube channels
are the `youtube-channels-15` pack — researched daily, each automated: a
**story** topic's scene 2 opens on scene 1's last frame
(`topic-video-to-phone`), a **showcase** topic's is another variation from
text, cut in (`topic-showcase-to-phone`). **A prompt is screened, not
word-swapped** (`content-safety.ts`): `screenPrompt` files a researched idea
carrying a refused cue as Dismissed, and `SAFETY_HINT` ends every gateway
media prompt on the wire. **A reel-led video is physical, means something, and runs 30–40 s**
(operator, 2026-10-17; `docs/ideas-studio.md`, From a reel). `withReelWorld`
(`packages/templates`) is applied to a reel import *and* the automation its
approval stands up: a **location map** drawn once (`apiwrapper.character`
`kind: place` — a wide view plus a top-down plan with every object in its
spot, remembered under `place:<series>`, never the cast's key) is handed to
the opening frame beside the cast sheet (`apiwrapper.image` `references`,
Gemini's route takes up to three); every scene counts its objects ("exactly
once"), places the camera on the map, and nothing appears from nowhere; four
beats of 6–10 s chosen by the writer (`beatSeconds`) are kept by the stitch
(`keepSeconds`) — before this every reel was 4 × (10 − 0.4) = 38.4 s.
**Since 2026-10-24 a reel-led video is as long as its source** (operator:
"make the duration dynamic based on the source reel"): `reelLengthOf` turns
the probed length into 2–6 scenes and a range ±10 % (12–57 s); the import is
built at it and the topic keeps it as `seconds` (`storyTopicGraph`). **A reel
with captions makes captioned videos**: `withCaptions` burns each scene's
quoted spoken line, or a short caption, before the review and the posts, and
passes the cut through when the writer wrote none. The new cast keeps the
source's appeal (`characterLook`: as cute, as beautiful, the same kind of
outfit, place and props) and the topic's `cast` is the exact text the approved
sheet was drawn from, so episodes never redraw it.
`ideas.reel-inspire` sends the reel itself as inline video (`video_url`,
falling back to frames and audio on a refusal) and returns `motionBeats`
(the movement is the joke), `genre` (funny, satisfying, scary, cute,
meaningful — the new video delivers the same one) and `point`.
**A reel can change a channel's idea, and the old idea is archived, never
deleted** (operator, 2026-10-20; `docs/ideas-studio.md`, Change a channel's
idea). `POST /ideas/topics/:key/reimagine` imports a reel for an existing
topic. Approving its review runs `repointTopicFromReel`, not
`automateFromReel`: the same workflow id is re-versioned, and the channels
and schedules stay. The old brief goes on `previous`, the old queue is
Dismissed, and the reel's idea is the topic's example. **A topic's `series`
decides its cast memory**: `topicGraph` pins every `apiwrapper.character`
node to it, and absent means the topic key, so no saved graph changed. A
channel's picture and details change on the platform as a Job
(`apiwrapper.youtube.channel`, `apiwrapper.facebook.profile`). A Facebook
Page's *name* is Meta's review and is refused, never sent.

**A topic video is four 10 s scenes, cut tight**
(operator's call, 2026-10-02, 10 s since 2026-10-03; `docs/ideas-studio.md`, Formats):
- A story fixes its cast and place first.
- It is checked for sense, appeal and consistency.
- Its opening frame is drawn from a character sheet.
- At most one character speaks per scene, the line attached to how they look.
- A showcase shows four *different* subjects.

**A `fan-art` topic (AnimeDrift) may name existing characters.** Only the
originality rules are lifted; every safety rule stays.

**The channels are Flow, as they were; the songs and lofi are particles**
(operator, 2026-10-04: "all previous channels should be as they were, with
Flow sound, not narration"). ffmpeg `particles` — a breathing zoom and a
periodic particle layer drawn in Node, so a 10 s clip loops — is the daily
song's and the lofi mix's picture only. A topic *can* be put on particles
(`visual: 'particles'`), but never switch a channel off Flow, or add a
narrator, without the operator asking.

**Every Flow video is Omni 1.2 at 15 s, and there is no other choice**
(operator, 2026-11-07: "omni 1.2 as 15 sec video, only use it, dont have any
other options"; it was Omni 1.1 at 10 s from 2026-10-03). `flowBody` always
sends `FLOW_VIDEO_MODEL` / `FLOW_VIDEO_SECONDS` (`shared`); a node's `model` and
`duration` are hidden and ignored, kept only so saved graphs still validate.
The gateway sets 1.2's **Length slider** (`mat-slider.duration-slider`, 3–15 s,
moved by keyboard and read back off "Length N sec") and treats `model` and
`duration` as **required** — an account that cannot give Omni 1.2 at 15 s fails
the render, never downgrades it. Durations come from `TOPIC_SCENE_SECONDS` /
`STORY_SHOT_SECONDS` (both 15) — never a literal; the writers pace for them,
whatever `sceneSeconds` a saved graph carries. **A 15 s clip costs 60 Flow
credits at 720p** (8 s: 24) — four times a 10 s 1.1 clip, so budget runs by
it. **Flow's release announcement is closed by the gateway**
(`MARK_ANNOUNCEMENT_DISMISS`): "Introducing Omni 1.2!" sat over the composer
and failed every submit on the accounts that showed it; a dialog about the
account is still only logged.

**A song a day, a mix at 45 minutes** (operator's call, 2026-10-04;
`docs/remake-mix.md`). `song-daily-to-phone` replaces the weekly remake mix:
`music.pick` takes an unused chart song (`ctx.memory`), one song goes to the
phone under *Songs*, and `songs.collect` keeps its sound and loop as `kept`
copies and answers `COMPILE` once the songs since the last mix reach 45
minutes — the mix joins the *sound* and copies one loop under it, because 45
minutes of 1080p cannot be encoded inside ffmpeg's budget on nova.

**A thumbnail is designed by ChatGPT, then cropped by code** (operator,
2026-10-03: the code-drawn title on a still was "really bad design").
`apiwrapper.thumbnail` sends ChatGPT's image route a design brief — one
expressive face, one curiosity hook, two to five huge words spelled exactly —
with the video's own frame as the reference; `thumbnail.build` only crops it
to 1280×720. The lofi, remake and long-story templates all do this.

**A remade song takes what a chart song says, never its words**
(`docs/remake-mix.md`, operator's call 2026-10-03). `remake-mix-to-phone`
runs `music.inspire` per chart song: web search for the theme, new lyrics
and title, names stripped. Lyrics are never fetched and never paraphrased
line by line — that is still the song to Content ID.

**A story's go-ahead is its own tab** (`isStoryApproval`, `shared`): the long
story's script gate files under `STORY_APPROVAL_CATEGORY` and shows under
*Stories* on the dashboard's Approvals page and on the phone, apart from the
videos to post — approving one spends a film's renders.

**A material is held by a picture, and Hindi by a narrator**
(`docs/ideas-studio.md`, Per-topic switches). Each is a topic switch:
- `stills` (CrystalCut): each scene is animated from a still Flow draws
  first. From text, a "glass" fruit came out real.
- `narrator` (VeggieTale): nobody speaks on screen. Kokoro tells the story,
  one line per scene, placed by ffmpeg `voiceover` and captioned. Flow's
  Hindi lip-sync was poor.

**"Where the operator is" is a saved place or a browser that was asked**
(`docs/tools/location.md`). The lab runs on a server, so its IP means the data
centre. Places are the `places` lab setting, read by tools through the
read-only, optional `ctx.settings.places()` and offered by the uncached `places`
option set; Nova's turn carries the device position only when *Location* is on
in her header, and every turn states the date at home and the saved places
(`turnContext`). Geocoding is `@homelab/geo-providers` — Open-Meteo for search
and zones, Nominatim (User-Agent, 1 req/s) for naming a point — tested against
captured responses. `time.current` and `weather.current` infer their defaults in
`execute`, never with `.default()`, so a graph saved before places existed still
means what it did.

**A Nova graph runs as a draft and is kept only from the save card.**
`run_workflow` without an id validates first and saves nothing on a problem;
a valid plan becomes a `Workflow.draft` (hidden from Automation, deleted by
`DraftSweeper` after 7 days, never while a run is in flight) and runs. `check`
on a run returns each node's output within one budget, so Nova answers from
what the chain made; then `save_workflow` shows the save card — name, optional
schedule, Discard. The proposal is built from the row, so a card cannot offer
to keep what does not exist; an unanswered card keeps and deletes nothing.
Problems reach the model through `explainProblems` (`workflow-engine`), each
with its fix — the output paths that exist, the missing edge.

**A digital product is typed blocks, and code draws the page**
(`docs/tools/product.md`). The `product.*` nodes ask Antigravity for content
as a `ProductDocument` (`packages/shared/src/product.ts`), never for HTML;
`tools/product/src/print.ts` draws it and Chromium prints it
(`renderHtmlToPdf`, `packages/browser/src/render.ts`), so a theme is a re-run of
`product.layout`, and `product.promo` photographs HTML cards at exact sizes
because an image model misspells the headline. `product.improve` writes
general rules to `product:lessons`, which every product writer reads first.
The reply JSON reader (`extractJsonBy`, `extractJsonObjects`) and the HTML
helpers live in `@homelab/antigravity` — a tool may not import another tool.

**A coding agent runs in a sandbox, and the sandbox reaches only the
internet** (`docs/coding-agents.md`). `claude.code` and `codex.code` run the
official CLIs on the operator's subscriptions inside `homelab/sandbox`
containers the **sandboxer** starts — the second holder of the Docker
socket, token-guarded on every route. The `homelab-sandboxes` network is
`internal`; `sandbox-egress` (a separate container, no socket) is the only
way out, to public addresses on 80/443/9418 — before it, a sandbox reached
the host's Postgres. A tool never sees the agent's secret: `ctx.sandbox.exec
({agent})` has the worker open it, and Codex's rotated `auth.json` is
re-sealed after every run (one pool slot per account, or two runs sign each
other out). **A preview is a capability path with CSP sandbox**
(`/api/previews/<id>/<key>/`): the page is the agent's, so it gets an opaque
origin and never the lab's cookie.

**The operator posts by hand, so an approval carries an upload kit**
(`docs/upload-kit.md`). `ApprovalRequest.kit` holds, per platform, the
title, caption, tags, settings and files; the idea node emits one from its
captions and every content review binds `uploadKit`. The kit's files join
the approval's attachments, which is also what keeps them from the sweeper.

**A TikTok Ads profile with an expired session is signed out, not a changed
page** (2026-10-17). `/create` renders TikTok's marketing landing in place,
with no login redirect, so the URL check missed it and twenty expired
profiles were each reported as "TikTok may have changed the page" after a
~40 s browser start — a walk that outlasted the lab's 60 s submit, parked as
`UPSTREAM_DOWN`. The jar is checked for an unexpired `*_ads` login cookie
before a browser launches, and the landing page is recognised
(`looks_signed_out`).

**The creator dashboards are a second door, and a post leaves by the door
it came in** (`docs/browser-publishing.md`, ADR 0042). The gateway's `youtube`
and `facebook` wrappers drive YouTube Studio and Meta Business Suite as the
operator: one Google sign-in serves Flow, Gemini and Studio; Facebook is
signed in inside the same profile. Act through the UI, **read through the
dashboard's own JSON**, read every write back. A channel is a `youtube-studio`
/ `facebook-studio` credential naming the profile and channel (no secret), made
from Settings → Gateway → Channels; `PLATFORM_ROUTES` keys stats and delete on
the credential type. Writes are paced gateway jobs — one per account, a random
gap, a per-channel day cap at submit, YouTube's own "Daily upload limit"
held a day, a two-hour title/caption dedupe — never retried by BullMQ. Studio's
Analytics screens render blank in an automated Firefox: ask
`creator/get_channel_dashboard` per table instead. Run them **headless**: a
hidden or locked headful window stops painting and every click hangs on
"stable" (`core/page_actions.py`). A topic posts straight after the cut when it
names a channel or Page (`withPublishers`, operator's call 2026-10-07).

**A tool reads the lab's own results only through `ctx.performance`**
(`docs/adr/0031`). Read-only, like `ctx.memory`: each live post with its
numbers at 1/24/72 h and the idea that made it (`experiment` included).
`insights.learn` scores against the channel's own median and never fails the
episode; the idea node names one `experiment` per episode and keeps "Part N"
out of the title. `music.trending`'s previews are copyrighted: never mixed in
by a workflow. The editor's Music tab may put one on a timeline (operator's
call, 2026-09-27) — always marked © on the clip (`MediaItem.credit`) and
warned about at export (`docs/editor.md`, Music).

**A tool remembers across runs only through `ctx.memory`** (`docs/adr/0029`).
Append-only rows in `node_memory`, under a scope the tool names; `recent`
skips the current run and any FAILED/CANCELLED run. The idea node's `series`
field is its one user: each episode reads the last six recaps and is written
as the next part. Never smuggle cross-run state through a checkpoint or a
workflow input.

**A character is a sheet, not a paragraph** (`docs/adr/0035`). A cast
described in words underdetermines a face: Flow drew a new Aloo every
episode. `apiwrapper.character` draws the cast **once** through Gemini's image
route — from the cast text, or from a **source picture** the operator picks,
which it is told to keep exactly rather than redesign — stores it with `metadata.kept` — nothing downstream of a sheet reaches
a review, so the sweeper would bin it — and remembers `{artifactId, cast,
version}` under `character:<series>`; every later run hands the same file back
with no generation unless the cast text changed, *Redraw* is ticked, or the
file is gone (it reads the artifact back to know). The sheet anchors the
*opening* frame only: `apiwrapper.image` edits it into `scenes.0.frame`, Flow
animates that, and the last-frame chain carries the picture through the rest —
re-editing every scene would break the continuous cut, and Gemini's route
takes one image. `apiwrapper.image` reads the orchestrator's `redesign` flag
now (it did not, so ADR 0030's reset landed on nothing), and **with a
reference attached the hint is `REFERENCE_REDESIGN_HINT`**: keep the character,
change the scene — "redesign every character" would throw away what the sheet
is for.

**An arc compiles itself, routed on a decision** (`docs/adr/0036`). A series
in `seriesMode: 'arcs'` tells four-part stories; the run that publishes part 4
gathers all four from `ctx.performance` (which now carries each post's
`videoArtifactId`/`thumbnailArtifactId`) and publishes them as one film.
`series.collect` answers `COMPILE | WAIT` and the branch hangs off
`when: ['COMPILE']` — one workflow, no second schedule. **Only the deciding
node's own edges may carry `when`**; the edge from `compile` is unconditional
and dies with its SKIPPED source. The film is **16:9** (`ffmpeg
padToLandscape`, the concat *filter* with every stream normalised): a 9:16
video under three minutes is a Short whatever its length, so a portrait
compilation would compete with its own parts. No review — every part had one.

**There are two switches, and they are not the same** (`docs/publishing-switches.md`).
`Tool.enabled` is *structural*: a disabled tool fails `validateGraph`, so
every saved graph naming it turns red — which is why disabling is **refused**
while an automation still uses it (409, naming them; `GET /tools/:id/usages`
asks first). `apps/api/src/common/graph-usage.ts` answers "what uses this" for
tools and credentials both, reading a credential only from the fields the
tool's manifest marks credential-typed — the substring match it replaced could
not tell an account id from the same characters in a title, and only the
*current* version of each workflow counts. The `platforms` lab_setting is the
*operational* one: saved graphs stay valid and the publisher is **skipped at
admission** (`SWITCHED_OFF` — Job CANCELLED, node SKIPPED, run completes), as
rule 0 of `pacePublishers`, ahead of the run order and the daily cap — a post
that will not happen must not wait its turn or spend a place in the account's
day. **Absent means on** in both maps, validated one entry at a time: a
channel connected later must publish without anyone turning it on, and a
mangled row must fail towards the lab working. Admission reads `Tool.enabled`
too (`TOOL_DISABLED`), because a job queued before the switch would otherwise
still run.

**A terminated channel is read off its public page, and benched**
(`docs/channels.md`, Standing; 2026-11-06). Google signs a terminated
channel's account out, so every gateway read says "signed out" — eight channels
were removed under *Spam, deceptive practices and scams* and the lab asked for
sign-ins. `channel-standing.ts` reads `youtube.com/channel/<id>` every six
hours, writes `metadata.standing`, and benches a terminated or gone channel
(`Removed from YouTube:`), clearing only its own bench when one comes back.
Never create a channel on an account whose channel was terminated: that is
circumvention, and YouTube removes the new one too.

**A channel is a credential, and channels compare only within a platform**
(`docs/channels.md`). `Credential.category` groups them and **never routes a
publish** — a node names its channel outright. Standing is against the median
of the channel's own platform cohort, on the Growth panel's `WINNER_AT` /
`LOSER_AT` scale (shared, not duplicated); under five posts it is `even`
whatever the numbers. **YouTube revenue is a channel-report metric behind a
third scope**, `yt-analytics-monetary.readonly`, and **a 403 on it is the
reading** — a non-YPP channel — so `youtube.analytics`'s Earnings operation
returns `monetized: false` rather than failing. A missing *scope* also 403s
and is checked first, on its own: its message names no permission, and calling
it "not monetised" would zero a channel that earns. Every channel connected
before the scope existed must press Connect again. Earnings are integer micros
on `AccountMetricSnapshot`, read by a daily Job over a window ending three
days back (YouTube lags; yesterday reads as zero), recorded after the
completion write, never inside it.

**A settings backup names accounts by type and name, never by id**
(`docs/settings-backup.md`). Per-channel limits, channel switches and the
alerts' Discord account are keyed by credential id, and ids differ between
labs, so a backup carries `@credential:<type>/<name>` and the importing lab maps
it back — `CREDENTIAL_REFS` in `settings-portable.ts` is the one list, and a
test fails when a new id-bearing field is missing from it; an unmatched ref is
dropped and reported, never kept dangling. Snapshots are sealed under the vault
key, taken daily (gated on the last attempt), on demand, and before every
restore or import. A restore is *exact* — a section the snapshot lacked goes
back to its default; a file import is additive. **`pnpm settings:pull --yes`
copies nova's settings into the local lab** — the way to test locally against
the real configuration.

**A row's `backend` and `bucket` pick the store that holds its bytes**
(`docs/storage.md`). `StorageResolver` is the one mapping; every write goes
to the hot tier, every read by the row, and an unknown tier throws rather
than guessing. **Google Drive is an archive tier, never the hot store** — two
requests a second, 750 GB a day, no presigned URLs — moved into by
copy → verify MD5 → re-point → delete, in that order only, for `kept` or
published files older than the setting. The worker holds one adapter and no
Drive credential on purpose: `ctx.storage.open` refuses an archived row
naming where it went, and `ctx.shareArtifact` never links to one.

**A daily job gates on its last *attempt*, not its last *success*.** The
earnings pass waited for a reading; a channel whose grant lacked the scope
never produced one, and it was re-queued every tick — 951 failed jobs in a
night. A failed attempt counts as tried. **A generic failure alert dedupes by
cause, not by job** — tool plus the error with cuid-shaped ids stripped, one
an hour — or a re-queue loop posts the identical alert dozens of times.

**Test a parser against a captured response, and test a feature on the
deployment.** Today's live run found what the unit tests could not: a 401
where the code expected a 403, a double-press that was not refused, a
"Format error" that was a 404, an MP4 index at the tail of the file, and a
scoreboard calling a channel "ahead" of nobody. `pnpm remote deploy`, then a
real session, before calling anything done.

**The palette is a theme, and a theme is a token set in `packages/shared`**
(`docs/appearance.md`). Ten of them, eight dark and two light, defined once in
`packages/shared/src/themes.ts` — the dashboard's `@theme` block declares only
the token *names*, because a Tailwind v4 utility compiles to
`var(--color-panel)` and the root layout injects one `html[data-theme]` block
per theme. So switching is a single attribute write and no component knows a
theme exists. The choice is **each account's own** (`UserPreference.theme`,
`/me/preferences`, operator 2026-11-01), shared by that person's dashboard and
phone; the **`appearance` lab setting** is only the default for someone who has
not chosen. Each keeps a local copy only
for its first paint, and the phone may follow its own System dark/light instead.
**A literal colour opts out of every theme** — including an arbitrary
`text-[#b0a0c8]`, which bakes the colour into the class name; that was the
canvas's category accents, invisible on a light ground. `brand-mark.tsx` is
the one exception, because a brand colour is an identity. The palettes are
data in `shared` so `themes.test.ts` can hold them to contrast and
colour-distance bars the dashboard has nowhere to test. **React Flow is themed
through its own `--xy-*` contract**, in one unlayered block in `globals.css` —
unlayered, because Tailwind v4 puts utilities in a cascade layer and unlayered
CSS beats layered whatever the specificity, so the library's stylesheet beat
the canvas's own `bg-ink` class and the ground stayed `#141414` on every
theme.

**An edge is routed, not drawn straight** (`workflow-engine/src/routing.ts`,
`dashboard/.../routed-edge.tsx`). Every canvas edge is the `routed` type:
a plain bezier unless it would cross a node, then a rounded lane above (a
fan-out) or below (a fan-in). `layoutGraph` holds the longest path level and
hangs side branches off it. Test layout changes against real saved graphs —
no edge may cross a node. (`catalogue.test.ts` proves it for every template,
but the catalogue was emptied on 2026-09-27 to be refilled, so for now it
proves nothing.)

**Nothing is enqueued until it is admitted.** `POST /jobs` writes the row and
returns; the scheduler in the worker reserves resources and only then enqueues.
`WORKER_CONCURRENCY` is a ceiling, not the gate. Retries go back through
admission — never rely on BullMQ `attempts` for tool jobs.

**An artifact belongs to a job, or to the person who uploaded it**
(`docs/adr/0020`). `Artifact.jobId` is nullable and `source` is `JOB | UPLOAD`;
an upload keys under `uploads/<artifactId>/` rather than a fake job segment,
because `jobPrefixOf` is what "delete everything job X produced" reads. The
two-phase write lives once, in `packages/storage/src/write-artifact.ts` — the
worker and the API's `POST /artifacts/upload` both call it, because the
reconciler's four states are a contract about write *ordering* and two
implementations of it would not stay in step.

**Clearing history never deletes bytes** (`apps/api/src/common/job-deletion.ts`).
`Artifact.jobId` is `onDelete: Cascade`, so deleting a job would take the
artifact *rows* and leave the objects referenced by nothing — invisible on the
Files page, unreachable by any bulk delete, and never seen by the reconciler,
because every one of those reads a row. So artifacts are **detached** first,
`jobId` set to null, in the same transaction. Jobs and runs share the one
helper. A non-terminal job or run is never deleted at all: it may hold a BullMQ
entry and a `ResourceLease` the ledger is still counting, and cascading that
lease away without releasing it loses the budget until the worker restarts.

**A file input is `fileReference({ kinds })`, not a hand-rolled union.** It
carries the `file` control — the asset picker, which opens the MinIO library
before it ever opens the browser's file dialog — and the same three reference
shapes already in saved graphs (a bare id, `{artifactId}`, `{id}`).
`artifactIdOf` in `tool-sdk` reads them. It is a factory for the `$defs` reason
above.

**Artifact bytes go through `StorageAdapter`, never a filesystem call.** The
application speaks the S3 API, not MinIO's SDK, so the backend is an `.env`
change (`docs/adr/0010`). `packages/storage` is the only place that imports an
object-storage SDK and the only place that switches on provider. Writes are
two-phase — row `PENDING`, upload, promote to `READY` — because an object store
write cannot join a database transaction.

**Secrets are vault rows, referenced by id.** A tool declares what it needs on
the field with `credential('groq')`; the graph stores an id; the worker opens the
secret at execute time through `ctx.credentials`. Never put a secret in a tool's
input schema, never return one in output, and never let a credential field be a
binding — `validateGraph` refuses that outright (`docs/adr/0011`).

**Every outbound request goes through `ctx.http`.** SSRF policy is enforced at
connect time, in one place, for every node. A tool that reaches for global
`fetch` opts out of all of it (`docs/http-safety.md`).

**A trigger is a tool, not a node kind** (`docs/adr/0013`). It runs as an
ordinary Job so the payload lands in `Job.input` and is replayable.

**Schedules are Postgres rows the worker's leader polls** (`docs/adr/0014`), not
BullMQ repeatables. Firing exactly once comes from a compare-and-swap on
`nextRunAt`, not from the leader lock.

**Only a model known to be free is ever chosen for you.** `ModelTier` is
`free | paid | unknown`, normalised at each provider's adapter because no two
agree on how to say it. `paid` needs `allowPaid`; `unknown` is refused either
way — unverified is not "probably free", and guessing in that direction is how
an automated router produces a bill. Enforced in `execute`, not only in the
dropdown: a graph can be imported, hand-edited, or written by an agent.

**A pool has lanes** (`docs/adr/0021`). One gateway credential fronts five
independent capacities — Gemini takes two at once, Flow one, and a Flow render
and a Gemini track never collide — so a tool declares `resources: { pool:
'api-wrapper', lane: 'flow' }` and the scheduler counts `pool:lane` as its own
pool, sized by `Credential.poolLanes`. A tool whose lane is an input (`provider`
dropdown) sets `laneFor(input)`. `poolSlots: 0` keeps a credential out of every
lane; the credential's **Test** suggests lane slots from the gateway's roster.

**A retry resumes a render it already paid for** (`docs/adr/0023`). The
gateway's job id is saved to `Job.checkpoint` the moment it is issued, and
`submitOrResume` polls it on the next attempt instead of submitting again —
after a worker crash, a transient failure, or *Retry failed nodes*. Only a
`404` (the gateway restarted) or the gateway's own `failed` clears it; a
poll-deadline failure keeps it. Anything that hands work to another system
and waits belongs on `ctx.checkpoint`, saved before anything else happens.

**A failed node skips only its descendants; the run can be retried from
there** (`docs/adr/0022`). Sibling branches finish and keep their outputs;
`POST /runs/:id/retry-failed` resets the failed nodes and their collateral,
reuses their Jobs, and advances. A content run is fifteen minutes of quota;
losing the track because the clip failed is what this stops.

**A run whose every failure was transient re-runs itself, every ten minutes,
up to twenty times** (ADR 0034, amended 2026-10-03 — once was not enough: an
account cooling down left a film failed for good; six → twenty on
2026-10-17, operator: "at least 20 times for all automations"). `settleIfDone` stamps
`WorkflowRun.autoRetryAt` ten minutes out when every
FAILED node's code is `TRANSIENT`, `UPSTREAM_DOWN`, `SIGNED_OUT`,
`RATE_LIMITED`, or `TIMEOUT` on an idempotent tool; the worker leader's
sweep then calls the operator's own `retryFailed` over an `@Internal()`
route, so ADR 0022's reset has one implementation. Counted on the run
(`autoRetries`, incremented in the claiming update and never reset, capped at
`AUTO_RETRY_LIMIT`), on the row rather than in a timer — the fault being waited out is
very often a restart of the process that would hold the timer. A refusal, a
bad input, a missing credential and an expired approval never qualify: they
would fail again identically.

**A human approval gate is an engine state, not a blocking tool**
(`docs/adr/0016`). A job that waits holds a worker slot and a resource
reservation; a `WAITING` node holds neither. The node is still an ordinary
`ToolDefinition` with `approval: true`.

**A review with nothing after it ends the run** (operator, 2026-10-07;
`docs/approvals.md`). A gate with no outgoing edge — the phone review every
content automation ends on — is *delivered*: the request is written and
pushed as before, then the node and its Job are COMPLETED (`delivered: true`)
and the run settles. The decision is still recorded on the request and
written onto the node's output by `resume`, which never re-opens or fails a
finished run, expiry included. A gate whose decision routes the graph still
waits. The leader's `sweep` delivers runs parked before this existed.

**Scheduled runs are never held** (operator, 2026-10-31: no constraints;
`docs/scheduling.md`). `claimStart` moves every QUEUED run to RUNNING at once;
`releaseHeldRuns` only frees runs held under the old 20-run limit.

**An approval decision routes the graph** (`docs/adr/0019`). Four decisions —
approve, reject, regenerate, request changes — and **every one resumes the
node**; where the run goes next is the graph's business. A `WorkflowEdge` may
carry `when: string[]`, matched against the source's `decision` output;
unconditional without it, so no saved graph changed. A node whose every inbound
edge is dead is `SKIPPED`, so a rejection ends a branch and the run still
completes. Not an expression language — `validateGraph` checks the values
against the source tool's own `outputSchema`.

**Delivery is a provider, and the engine knows nothing about it.** Discord
connects over the **Gateway** (outbound, no tunnel, one session per token so it
lives under the worker's leader lock). Attachments are pushed, never linked —
nothing here is publicly reachable — and anything over Discord's limit becomes
a generated preview rather than a failure.

**The gateway is a separate server and stays one.** Flow, Gemini, Qwen and
ChatGPT have no public API; reaching them means driving a signed-in browser —
Nova Browser, below — and `gateway/` (vendored; its own tests are
`cd gateway && uv run pytest`) does that behind one FastAPI document.
The lab's side is `ctx.http` and nothing else — no session handling, no
browser, no provider logic. Its base URL and key are one `api-wrapper`
credential serving every gateway node, pooled, because a gateway holds one
browser session per provider.

**The name in the database is not the name in the tree, and deliberately so.**
The folder is `gateway/`, the packages `@homelab/gateway-providers` and
`@homelab/tool-gateway` — but the tool ids are `apiwrapper.*`, the credential
type is `api-wrapper` and the scheduler pool is `api-wrapper` (lane keys
`api-wrapper:flow`). Those three live in saved graphs, job history, credential
rows and the Redis ledger; renaming them means a data migration of every live
workflow for a string no operator sees. Do not "fix" them. The session-bundle
format tags in `gateway/src/core/bundle.py` are the fourth, for the same reason.

**The gateway's browser is Nova Browser, and Playwright is gone**
(operator, 2026-10-31; `docs/gateway-browser.md`). Debian's stock
`firefox-esr` — the build Google accepts — branded, policy-locked and stripped
at image build (`gateway/nova-browser/install.py`), driven over WebDriver BiDi
by `gateway/src/core/nova_browser/`, which keeps Playwright's method names so
the wrappers read the same. **One browser for the whole gateway**; each account
is a BiDi user context (its own jar) in its own window — a background tab is
hidden and throttled, and a page can tell — opened through
`nova_browser.launcher.open_context`, the one place a wrapper starts a browser.
The process runs on a throwaway profile in `/dev/shm`; an account's login is
`nova-session.json` in its own directory, saved after every page load and
restored first, so a killed browser comes back signed in. A crashed page heals
itself inside the wait that found it. **A response body is collected only while
a `response` listener is attached** — Firefox keeps every collected body in the
page's process (38 → 382 MB over 600 loads); attach around an operation, remove
after. **No launch holds the launch gate for long**: opening an account is
bounded (`NOVA_BROWSER_OPEN_TIMEOUT`, 60 s; a browser that then fails a
no-op command is closed) and a start holds `browser_slot` at most
`BROWSER_SLOT_TIMEOUT_SECONDS` (180 s) — one unanswered
`browsingContext.create` from a YouTube start held it for good on 2026-10-31,
and every Flow render queued behind it. The dev
tool is `/admin/nova/*` — the page as text with `[ref=eN]` refs an agent acts
on; reach for it before guessing at a selector.

**The gateway is a container on the server, and a person reaches its browsers
through Settings → Gateway** (`docs/adr/0033`). `docker/Dockerfile.gateway`,
service `gateway`, never published; `deploy.sh` mints `GATEWAY_URL` /
`GATEWAY_API_KEY` and the API seeds the credential (`apps/api/src/gateway`).
Sessions arrive by **import** — a one-liner on the desktop runs the stdlib
`exporter.py`, which snapshots each Firefox profile's cookie jar and keeps
*only* provider cookies (never `cf_clearance`), and `core/bundle.py` merges
per profile — or by **sign-in** through the gateway's own Firefox on Xvfb,
shown over noVNC (`core/display.py`, `/admin/sessions/*`). **Which profile is
the whole point**: *Sign in* opens the **source** profile (Flow re-reads it
before every op, Gemini on its loop — no restart); *Fix challenge* opens the
provider's **runtime** Playwright profile, where a Cloudflare clearance is
bound to the UA and IP that earned it. Only a *new* account restarts the
gateway; a re-import is live. One display session at a time. Accounts are
discovered from `FIREFOX_PROFILE_ROOTS`, at pool build; an account's id is its
Firefox profile *directory* name, so two laptops whose profiles are both
`default-release` import as the same account and the second replaces the first.
A login made inside a runtime session is promoted back to the source jar on
Finish (`core/promote.py`) or the next launch would overwrite it. **Google AI
Mode and the Remotion scene-video route are gone** (2026-09-19): neither could
live in a container and nothing in the lab called them.

**Nova's memory is pgvector, and the embedder is local** (`docs/nova.md`).
Both compose files run **`pgvector/pgvector:pg18`**, not `postgres:18-alpine` —
the extension is not in the Alpine image, and the volume mount stays
`/var/lib/postgresql` because `PGDATA` is the same. **Prisma has no vector
type**: `NovaMemory.embedding` is `Unsupported("vector(384)")` and every read
and write of it is `$queryRaw`; `toVectorLiteral` in `packages/embeddings` is
the one place a vector is formatted. The model is `bge-small-en-v1.5` running
in-process on ONNX — 384 dims, ~90 MB, 5 ms warm, and **not a provider call**,
because a lab whose memory depends on a provider is one that forgets when the
provider is busy. `onnxruntime-node` needs an `allowBuilds` entry or the native
binding is never placed. Two corpora in one table: `doc` is rebuilt wholesale
by a reindex (the ADRs, the feature pages, CLAUDE.md, and one synthetic
document per tool manifest), `fact` is learned in conversation and a reindex
never touches it. A hit past the distance floor is **dropped, not padded out to
a count** — weak context is worse than none, because the model will use it.

**Nova's surface is opaque, and the orb does not spin up.** Four regions and
each answers one question: **top left** whether she is doing anything,
**left** the conversation (collapsible), **right** the orb, **bottom** what she
made and did. The bottom panel is **Activity**: a results shelf — the picture,
a video that plays in place, a track, the text an answer tool wrote — beside a
steps list. The shelf reads what the conversation started from the stored
`run_tool`/`run_workflow` tool messages as well as the live turn, so it
survives a reload; a receipt reading "artifactId: 6c2w…" and an Open button
made every result a trip out of Nova. The time axis it replaced was a row of
unlabelled grey pills for a turn of lookups and one render, so duration is now
a faint bar behind each step, and identical consecutive calls collapse to one
row, ×N. `nova-trace.ts` keeps `formatElapsed`. **One result at a time**: the steps list is on the right, and a step that
started a job or run is a button selecting it into the viewer on the left,
newest auto-selected unless the operator picked one in the last 30 s. An HTML
artifact renders in `HtmlPreview` — `sandbox="allow-scripts"` through `srcDoc`,
never `allow-same-origin` and never a blob URL in its own tab — with the theme
injected as `--bg`/`--accent`/… variables; `visual.html` is the tool that makes
them. **Activity is the whole conversation, not the live turn**: stored calls come
from `GET /nova/conversations/:id/activity` (`buildActivity`, timed from when the
loop wrote each message) and the live turn is appended — merged like the
transcript, by the turn count taken when the live turn began — so only a new
conversation empties it. Both lists are virtualised (`@tanstack/react-virtual`).
A spoken turn re-reads the conversation on `done` itself: it has no `send`
whose `finally` does, and without it the next utterance erased the last.
**Voice latency is Google's round trip, per step** (~3 s), so the prompt carries
a generated reference of the most-used tools (`quickReference`) and a request
no longer opens with two lookups; the account check refreshes in the background after its first
pass; and `low` thinking is asked only of a model that offers it — the
fallbacks throw on it. notices. It detaches into a `FloatingPanel` whose rectangle is re-clamped on
every read (`panel-layout.ts`): a panel restored onto a smaller screen with its
title bar off the top is a layout nobody can repair from the UI. Nothing is translucent — the orb used to sit
full-bleed behind `backdrop-blur` panels that appeared nowhere else in the
dashboard, and every one of them was harder to read than the same panel on any
other page. `ORB_LOOKS` gives every state the **same `spin` and the same
colour token**: spin ran 0.002 → 0.06 so asking anything sent the hologram
spinning, and a token that changes makes `applyPalette` dispose and rebuild
every buffer mid-turn. State reads as scale, bloom and the microphone's own
pulse. **Typing into an empty surface creates the conversation** —
`ensureConversation` in `nova-provider.tsx`, passing the id to `send(turn, to)`
explicitly, because a conversation created this tick has not reached state yet;
without it `send` returned silently and the draft vanished. `micLabel` in
`shared` names the phone's voice state and never says "Listening" when nothing
is connected. It starts on the
first **`agentic`** model (tool calling, text out): the registry's first key is
an *image* model, and Nova opened every conversation on it.

**The orb reads theme tokens, and a gesture must be held** (`components/nova/`).
The hologram is the prototype's, driven by the agent's five states rather than
only by a hand, and it resolves `--color-signal` and friends at mount and on
every `data-theme` change — a baked colour would make it the one surface that
ignores the theme, which is the bug the canvas's category accents already
were. Gestures
fire only after six held frames, and `isThumbsUp` — the only gesture that
spends money — checks the thumb actually points up, because four curled fingers
alone is a fist. `packages/shared/src/gestures.ts` holds the thresholds, in
`shared` rather than the dashboard for the reason `themes.ts` is:
**the dashboard has nowhere to put a test.**

**Nova reads the manifest; it does not hold the tools** (`docs/adr/0037`).
The lab's own agent is an agent loop whose surface is about twenty meta-tools —
`find_tools`, `describe_tool`, `list_workflows`, `propose_workflow`,
`run_workflow`, `run_tool`, `choose_tool`, `check`, `history`, `recall`,
`remember`, `forget`, `stop_run`, `stop_job`, `retry_run`, and
`schedule_task` / `list_schedules` / `unschedule` — not the registry's sixty.
**`schedule_task` spends** (a schedule commits every future run's quota) and
saves a single tool as a real one-node workflow, never a draft — the draft
sweeper would delete what the schedule points at. **`check` carries a finished job's `output`**, truncated: `run_tool`
returns only a job id, so without it Nova can run a tool, watch it succeed and
have nothing to report — which is what "what is the news" looked like.
**`choose_tool` is the one gate that is not about spending**: several tools
would do, the operator picks one, and taking an option authorises that tool id
*once* so `run_tool` does not ask again. Manifests are **data it reads**,
so adding a tool reaches Nova the day it is registered, exactly as the palette
does (ADR 0008). The unit of work is a **graph handed to the orchestrator**,
never a pipeline walked node by node: it inherits bindings, approval gates,
admission, pacing and *Retry failed nodes* because those are properties of a
run. Positions come from `layoutGraph`, never from the model. `packages/agent`
is pure — no db, no queue, no HTTP — because the cases worth being sure of (a
model that never converges, a tool that throws mid-chain, a confirmation
declined after the model committed to a plan) are the ones a running lab makes
expensive to reproduce. Every failure inside the loop is **answered to the
model**, never thrown: an invented tool id comes back with the real ones.
**`spends: true` is the authority gate and it lives on the tool, not in the
prompt** — a prompt is something a model can be argued out of. The operator
can switch it off (`lab_setting` `nova.autoApprove`, the header's *Asks first*
switch, off by default); read once per turn, a failed read means ask, and it
never answers a *choice* — only an approval. The turn blocks
while a gate is open, holding its account's queue slot; an unanswered gate
declines itself after ten minutes and an abandoned stream releases every one it
held, because declining is the direction in which nothing was spent.

**Nova reaches MCP servers over HTTP only, and the operator's policy is the
gate** (`docs/adr/0039`). Streamable HTTP, falling back to SSE only on a
400/404/405 — the SSE transport throws a failed stream outside every `await`,
so trying it on a 401 crashed the probe. No stdio: the API never spawns what it
is handed. The SDK's `fetch` is `createGuardedFetch` (`http-client`), so
discovery, client registration and calls all pass the SSRF guard. Secrets
(headers, OAuth client + tokens keyed by issuer) are an `mcp-server` vault row;
the OAuth `state` is the lab's, single-use in Redis, because the SDK does not
check it. Each tool is `off | ask | auto`; `ask` is `spends: true`, so it sits
behind the same confirm card; `readOnlyHint` only *defaults* to `auto`. A turn
reads the cached `McpServer.tools`, never the network, at most 40 tools, named
`mcp_<server>_<tool>`; results come back `untrusted: true` and the prompt says
that means data. With no auth provider a 401 is an `SdkHttpError` with
`data.status` 401, not `UnauthorizedError` — `isUnauthorized` reads both.

**A status read never renews a Google session**: the
nightly check and the verify pass use `probe()`, which starts Flow with
`renew=False` — renewing rotates the session and signs the user's copy out.

**A Flow start that failed is retried, and a browser starts only into free
memory** (`docs/server-operations.md`, 2026-10-03). A `start_error` used to
be permanent — `state()` said not ready, `usable_ids` left the account out,
the queue never tried it again — so OOM-killed launches took 14 of 19
accounts out for nine hours while `/health` said `ok`. Now a failure no
person can fix backs off (30 s → 10 min) and comes back on its own; only
signed out, no session, no project and no credits wait for one. `make_room`
needs `LAUNCH_HEADROOM_MB` free and never fails open on memory, and the
account watch alerts when Flow has work queued and ≤ ¼ of its accounts.
Each account's credit balance is recorded whenever the gateway sees it
(before and after every clip) and shown on the Overview.

**A Flow render is timed from Flow's submit, not from `running`**
(2026-10-17). The gateway calls a job `running` from the moment an account
is assigned, which includes starting that account's browser — 5 m 10 s
cold on nova — so the lab's 5-minute render deadline (the operator's "past
5 minutes is stuck") expired before Flow had seen the prompt, and renders
"sometimes never finished". The gateway's `VideoJob.submitted_at` is set
when the prompt goes in (`Reservation.on_commit`); `pollGatewayJob` starts
the clock there (`stillStarting`), and an older gateway is timed from
`running` as before. A render still running past the deadline is **stuck**:
`abandonsStuckRenders` withdraws it and the next attempt submits afresh on
another account — resuming the same job made every retry fail identically.

**A Google login is one thing, and the newest evidence decides a row**
(operator, 2026-10-18; `docs/account-recovery.md`). Flow, Gemini and YouTube
on one profile share a verdict (`shareGoogleLogin`): a Gemini refusal while
Flow works is never *Sign in*. A complaint carries `detail_at` and loses to a
later passing check; a finished render (`ok_at`) is a passing check; a check
that learnt nothing (timeout, busy, gateway away) is never a strike.
**Whether a Google login is signed in is Google's answer, not the jar's**
(`google_session.login_state`, `ListAccounts`): a signed-out profile keeps
every cookie — on nova sixteen full jars read "ready" while Google listed
them signed out (state 0) and only the two it listed valid ever rendered. A
"Working again." from the cached roster is never proof. Flow writes a newer
Google session its browser was handed back into the profile
(`google_session.adopt`), and a new sign-in joins its pools live — the
gateway no longer restarts under a render.

**One Flow account is drained before the next, and the working one stays in
use** (operator, 2026-10-17). `VideoBudget.choose` takes the account that
last *finished* a video (`last_ok`, persisted), then the lowest known credit
balance, then never-read balances. Lowest-balance alone handed a scene to an
account whose recorded credits outlived its expired Google session — eleven
minutes to find out. Since 2026-10-31 there is no pacing at all (above).

**The account and model move at any time** (`docs/nova.md`). The header's
session chip patches the conversation; the next turn runs on the new pair.
Each assistant row records the *catalogue* id it was asked on (never the
gateway's effective name — `gemini-3.8-flash-medium` never equals
`antigravity-gemini-3.8-flash`, and comparing those dropped every signature),
and `toAgentMessages` drops a thought signature another model wrote.

**A Nova turn ends at the finish frame, not at the socket's close.** Upstream
sends `finishReason` and then holds the stream open; the loop waited for the
close, so every local turn streamed its reply and never persisted it or sent
`done`. `toAgentFrames` returns on `frameFinished` (`finish-frame.test.ts`).

**The phone is a client, and its session is a bearer** (`docs/mobile.md`).
`apps/mobile` has no route of its own. Better Auth runs `bearer()`, so the
token from `set-auth-token` rides `Authorization: Bearer` on REST, on artifact
bytes and on the voice upgrade — the guard's API-key check falls through to
`getSession` for it. **With voice on, every turn and card answer goes over the
socket**: the API aborts a turn whose SSE stream drops, and a locked phone drops
it. Bluetooth is a *call* route (`setCommunicationDevice`, capture on
`VOICE_COMMUNICATION`, playback on `USAGE_VOICE_COMMUNICATION`) in the local
module `apps/mobile/modules/audio-route`, behind a `microphone` foreground
service; endpointing stays the shared `Endpointer`. Voice needs a dev build or
the APK, never Expo Go.
**A review push is opt-in per topic, per phone**: `wantsReview` (`shared`)
filters the `device` row's `reviewTopics` in the worker before anything is
sent — a new topic is silent until ticked; account alerts ignore it.

**Nova speaks and hears only on the phone** (`docs/adr/0040`,
`docs/nova-voice.md`). No cloud, no lab container: the Android app's
`modules/audio-route` runs sherpa-onnx itself — Kokoro or Piper speak, a
streaming zipformer hears (English) — and owns the mic, because a second
recorder on `VOICE_COMMUNICATION` gets silence. The voice socket carries
**text only**: `heard` up, `say {text, language}` down (one `speakable`
sentence, language from its script), plus the turn's `NovaEvent`s. What stays
on the server is `VoiceSession`'s conversation logic — the shutdown phrase,
standby and the wake word (`wakeWordOf`, Latin and Devanagari, never `\b`),
"Yes?", follow-ups — and the `voice` lab setting keeps only `speak`,
`wakeWord`, `language`. **The web speaks and hears in the browser too**
(ADR 0043, 2026-10-31; `docs/nova-voice.md`, In the browser): sherpa-onnx's
WebAssembly build in workers (`apps/dashboard/public/voice/`, runtime fetched by
`scripts/fetch-sherpa-web.mjs`), models from Hugging Face pinned in
`packages/shared/src/web-voice.ts` and kept in Cache Storage, Piper or
Supertonic chosen by a timed sentence; what is heard goes in as a typed turn.
CPU only, and never the threaded VAD + offline build — it needs cross-origin
isolation the dashboard cannot have.
There is no fallback voice: Talk refuses to start until Settings → Voice has
downloaded the models (pinned by SHA-256), and the phone measures whether it
keeps up with Kokoro. Gemini TTS and Groq were Nova's voice and ears until the
free tier ran out (10 a day) — they are *nodes* only now (`tts.gemini`), and
`piper`/`stt` serve only `tts.piper`/`stt.local`. `scripts/fetch-sherpa.sh`
runs before every APK build.

**The phone has no tab bar, and a covered orb draws nothing**
(`docs/mobile.md`, Navigation; operator's design, 2026-10-16). Home is the orb
and a glass prompt pill; every other screen is a tile in `app/drawer.tsx` (a
transparent-modal route) and opens over home, so `NovaVisual` sends `pause`
while its screen is unfocused or covered — a new screen that hosts the orb
passes `paused` too. Glass is `colors.glass` (tokens plus an alpha), never a
blurred card.

**The orb and the brain are `@homelab/nova-visual`, and the phone runs the
same bundle** (`docs/mobile.md`). The three.js scenes are classes
(`OrbScene`, `BrainScene`) the dashboard hosts in React and the phone runs
in a WebView from the package's generated `embed-html` — never a second port
of the shaders. The page fetches nothing; the host posts theme tokens, the
graph, state, level and recalled ids, and gets taps back. Nothing tappable may
sit over the WebView on Android.

**The image nodes run in the worker, and vtracer is the only tracer**
(`docs/tools/imaging.md`). Background removal is transformers.js on
onnxruntime-node (RMBG-1.4 default — non-commercial licence, ISNet is the
Apache one), OCR is tesseract.js, both caching into `MODELS_CACHE_DIR` (a worker
volume; tesseract.js otherwise writes into the cwd). `esm-potrace-wasm` is
browser-only and throws under Node, so line art is vtracer's `bw` mode.
`image.generate` is Pollinations' anonymous endpoint through `ctx.http` — the
browser's Origin/Referer refusal does not apply to the worker. `tts.piper` and
`stt.local` reach Nova's own containers, so `piper` and `stt` are in
`HTTP_ALLOWED_HOSTS` on a deployment.

**A live turn is retired only when the stored copy holds it**
(`storedHoldsTurn` in `shared`). Clearing it after an invalidate was a
one-frame gap (React Query notifies a tick later), and after a failed or early
refetch a reply that vanished; both clients now swap to the stored copy in the
same render and `settle` retries until it holds.

**Nova fills what the lab knows, and asks only by selection.** An
`AgentDeps.prepare` step runs before the spend gate, so the confirm card
names what will really be used: `resolveInputs`
(`apps/api/src/nova/resolve-inputs.ts`) fills a sole account of a credential
field, an explicit schema `default` (never a `minimum`), and a one-value enum;
an id the model invented is treated as unset. What is left — two channels,
a required closed set — becomes **one `fields` card** with the real options,
built from the vault and the schema, never from the model; answers are
remembered for the turn, so proposing and then running asks once. For its own
"which one?" the model calls `choose_option`, never prose. **Nova says one
short sentence before each distinct action** — never before `check` or a
lookup, never the same sentence twice, never the tool's internal name: the
unrestricted version was the whole reply ("…with check.Checking…"), and none
at all left the operator unsure she was working; `check` takes `waitSeconds`
instead of being polled. **Work that outlives the turn is reported
unprompted**: `followUp` in `nova.service.ts` watches what the turn started
and runs one more turn when it settles — unattended, so it refuses every
spend and every card. In memory: an API restart forgets the watch, not the
work. **Its events are published** (`NovaService.subscribe`) to the page's
`GET /nova/conversations/:id/events` and to the voice socket, which speaks only
the audio — relaying the events as well would draw every word twice. The report
waits for a turn in flight, and a new turn waits for the report. It was
persisted and invisible for months: the finished live turn was never cleared
(`settle` in `use-nova.ts` does it now), and `Transcript` hides every stored
message after the last question while one exists.

**Nova can stop what she started, and stopping is never gated.** `stop_run`,
`stop_job`, `remember` and `forget` are `spends: false`; only `run_workflow`,
`run_tool` and `retry_run` ask. A confirmation in front of "stop" would mean
Nova cannot obey the most urgent thing anyone says while the run keeps going
behind the dialog. The turn's `AbortSignal` now reaches `toolbox.invoke` —
it was dropped at the adapter, so aborting a turn left its in-flight call
running unobserved.

**Gestures drive the whole app, from one camera** (`components/gestures/`).
One `GestureProvider` in the shell, off by default, remembered per browser, and
lit in the vitals rail whenever the camera is open — a camera that can be on
across every page must never be ambiguous about whether it is. **There is no
preview**: the `<video>` is MediaPipe's input and is hidden at one pixel (never
`display:none`, which lets the browser stop decoding it); the vocabulary lives
in Nova's `GestureNote` and the lamp is what says the camera is on.
**Every threshold in `gestures.ts` is a multiple of `handSpan`** — the
prototype's thumbs/palm/peace were raw image distances, so at arm's length a
thumbs up read as an (unbound) fist and nothing happened; point and clamp share
a thumb line and hold across it with hysteresis (`readGesture(hand, previous)`).
**`HandLandmarker` must be given its confidences** — the prototype ran the full
model at 0.65 and this ran on the library's 0.5 default, which is why it read
hands worse than the `index.html` it came from, and it is upstream of every
threshold in `gestures.ts`. **The hold is per gesture**: six frames for
`thumbsUp`/`thumbsDown`/`fist`, two for the rest, because the hold exists so a
gesture cannot fire on the way to itself and only those three have
consequences. Six for everything is what made it feel slower than the
prototype, which fired on one frame. `readSwipe` answers all four directions —
horizontal turns a page, vertical moves a roving focus over the page's own
`data-gesture-item` elements (`gesture-focus.tsx`), which is the scrolling.
**Thumbs-up is decided in one place** (`global-gestures.tsx`): a waiting gate
takes it, otherwise it opens the focused item — never left to which component
mounted last, because mount order is not something to bet a purchase on. Bindings are a
stack per gesture so an overlay can take one over and give it back. New
predicates live in `packages/shared/src/gestures.ts` with the rest, **because
the dashboard has nowhere to put a test** — and that file's tests earned it:
`isPoint` shadowed every clamp until a restored test caught it, since the two
differ only in the thumb.

**`askAntigravity` is the one place a *question* is put — and it sends no
tools** (`ask.ts:360`). A tool-calling turn goes through
`AntigravityGateway.chat()` instead, which is also the path the Antigravity
page streams on. The consequence bit on Nova's first real turn: the ladder that
walks `MODEL_FALLBACKS` on a 429 lives only in `ask.ts`, so `gateway.chat()`
fails hard where every other text node recovers — `gemini-flash` was exhausted
on nova while the same account served `claude-sonnet-4-6` instantly and every
quota bucket read 100%. Nova walks the ladder itself now. **And never log
through `antigravityErrorResponse`**: it maps any 500 to the words "Internal
server error", which is right for the wire and the reason a failed turn once
said nothing at all. It also reads `statusCode` off the error, which a Nest
`HttpException` does not carry — throwing one into it laundered a clean 429
into a 500. Classify an upstream response with `antigravityHttpFailure`.

**Antigravity is the exception to that rule, and it is now where every word
the lab writes comes from** (`docs/adr/0032`). Google Antigravity is plain HTTPS
with an OAuth token
against three fixed Google hosts — no browser session to host, so nothing
for a second server to own. `packages/antigravity` is the transport,
in-process; an account is a pooled `antigravity` credential (`poolSlots: 1`)
and its id *is* the account id. It uses `auth-core`'s own fetch, **the one
client in the lab that is not `ctx.http`**, safe because no caller supplies a
URL (`docs/http-safety.md`). The lab **never walks to another account** on a
failure; a 403 is entitlement, not expiry; a timeout is permanent because the
generation may have been spent. **A 429 with no `Retry-After` is the model, not the account** —
`recordCooldown` fires only when Google names a wait, because benching the
account for a made-up minute blocks the very models the ladder exists to
reach (measured on a new account at 100% quota: `gemini-flash` exhausted,
`claude-sonnet-4-6` fine). **A 429 is about the model before it is about the
account**: `gemini-flash` answered "Resource exhausted" for nine hours on nova
while the same account served `claude-sonnet-4-6` instantly and every quota
bucket read 100%, so `askAntigravity` walks `MODEL_FALLBACKS` on a rate limit
before blaming the account — not an account walk, since nothing is submitted
on a 429 and the ladder ends where it started. **Only once every model is
exhausted is it the account's problem, and then only for the
next attempt**: nothing was submitted and Google said how long, so the worker
writes the cooldown to the account's row (a tool's credential access is
read-only, so only the API process could before) — for Antigravity only,
since the gateway's one credential fronts many accounts and walks them
itself — `poolMembersFrom` drops a
cooling account from the pool, drops one the provider will not serve at all
(`enabled` / `accountIneligible` / `verificationRequired` — the readiness
probe writes `accountIneligible` when a quota read 403s, because an
unentitled account otherwise 403s every job it is handed) **and sorts one benched in the last half hour
behind every account that was not** — oldest-first alone re-picked an
exhausted account the instant each 60-second cooldown lapsed, which span nova
for nine hours with two healthy accounts idle — so the retry is admitted onto
another one;
no in-flight request is moved. Every account cooling parks the job instead of
spending attempts, and the watcher releases it. Accounts are added from the
Antigravity page's **Add account**; a connected one is pooled and serves every
node at once. The chat turn is the one execution that is
not a Job — it streams — so `AntigravityGateway` keeps a per-account queue
the scheduler's ledger cannot see. **`askAntigravity` in that package is the
one place a question is put** — the chat node, the idea node, `insights.learn`
and `trends.research` all call it, and it lives in the transport rather than
`tools/antigravity` because a tool may not depend on another tool. A non-ok
status is classified there, once: **429 carries Google's own `Retry-After` as
`RATE_LIMITED`** and 5xx is `UPSTREAM_DOWN`, which parks. Before that every
status was one blanket permanent error and a rate limit failed the run on
attempt 1, in under three seconds.

**A timeline is a document, and the editor's preview is its export**
(`docs/adr/0041`, `docs/editor.md`). `timelineSchema` (`shared`) on an
`EditProject` row, frames not seconds, media by artifact id, autosaved by a
compare-and-swap on `version`; every edit is a pure op in `packages/timeline`.
`TimelineComposition` (`tools/editor-render/remotion/`) is both the
dashboard's Remotion Player and `editor.render`'s export — the dashboard
imports it by subpath, and **`tools/editor-render` must pin the dashboard's
React version** so pnpm resolves one `remotion` instance; two break every
hook. Export is a Job: `whyNotFfmpeg` sends plain cut lists to one ffmpeg
filtergraph and everything else to Remotion. AI actions are Jobs that land
as `pending` items holding their job ids; files a project holds are `kept`.
The Ideas page's *Make a video* storyboards an idea (`ideas.storyboard`) into
scene placeholders and opens its project; the editor's Scenes tab generates them
one at a time and regenerates any (a clip keeps its recipe as `origin`; a failed
regeneration can restore the old clip). Export burns plain titles and captions
with libass (`ass.ts`) on the ffmpeg path — Chromium only for what libass
cannot draw — and Remotion's per-frame timeout is 180 s, because one slow seek
on nova hung a render at "40%" and failed it. Nova's
`make_edit` assembles a project from artifact ids and renders nothing (free);
`export_edit` is the one that asks.

**Capacity is a declared budget, not a live reading.** `RESOURCE_*` in `.env`,
reserved through one atomic Lua script. Reading free VRAM to decide races with
itself (`docs/adr/0006`).

**Contracts live in `packages/shared`.** The API validates with the same Zod
schemas the dashboard and worker compile against. A tool's own input schema is
validated at submit, again in the orchestrator for a node, and again in the worker.

**Forms and node panels are generated** from a tool's Zod schema. Add a field
with `.describe()` and it appears in the run form, the node inspector and the
validation. There is no hand-written form.

**The workflow engine never learns about individual tools**, and never touches a
database or a queue. Keep it pure — that is what makes its parallel and failure
semantics testable.

## Ports

Dashboard 3000 · API 3001 · Postgres **5434** · Redis **6380** · MinIO **9100**
(S3) and **9101** (console). The data ports are offset because 5432/5433 and
6379 are already taken on this machine; MinIO follows the same convention.
Only the dev stack publishes MinIO — in production it stays on the compose
network.

The speech tools' containers are **8890** (`stt`) and **8891** (`piper`) on a laptop,
published so `pnpm dev` reaches them; in production they stay on the compose
network as `http://stt:8000` and `http://piper:5000`. 8000 is avoided on a
desktop because the gateway already has it.

The api-wrapper gateway is **8000** — the `gateway` container on the compose
network in production (`http://gateway:8000`, never published), or
`127.0.0.1:8000` on a desktop (`pnpm gateway:up`, or `cd api-wrapper &&
./run.sh`).

## Pinned-version traps

- **`prisma`'s `latest` dist-tag is an 8.x RC.** Pin `7.10.0` exactly.
- **Never run the API through `tsx`/esbuild.** They drop decorator metadata and
  NestJS DI fails at boot. The dev script uses `tsc --watch` + `node --watch`.
- **Node 24 LTS** (`.nvmrc`). Prisma warns on Node 25.
- **Postgres 18** wants its volume at `/var/lib/postgresql`, not `.../data`.
- **Switching the Postgres image's C library on an existing volume corrupts
  text indexes.** `postgres:18-alpine` (musl) → `pgvector/pgvector:pg18` (glibc)
  kept the volume, and every index on mixed-case text was built for the other
  collation: on nova a third of `session` tokens were unfindable (sign-outs),
  and upserts that could not see their row inserted a second — a duplicate
  `published_post` for one YouTube id, a duplicate `tool` locally. Lowercase
  cuid keys sort the same under both and were fine. After any such switch,
  `REINDEX` every table (one at a time — a duplicate makes that table's refuse,
  and names the key) and dedupe what it reports. The check that found it: an
  index lookup against a sequential scan of the same ids.
- **`@xyflow/react` is pinned to a release at least a week old** — pnpm 11's
  release-age gate rejects anything newer unless it is in
  `minimumReleaseAgeExclude`.
- **`Intl.supportedValuesOf('timeZone')` omits aliases** (this build lists
  `Asia/Calcutta`, not `Asia/Kolkata`). Validate a zone with the
  `Intl.DateTimeFormat` constructor, not by list membership.
- **A Zod schema carrying `.meta({ id })` becomes a `$ref` into `$defs`.**
  Nothing downstream dereferences one — not the form renderer, not
  `hasOutputPath`, not the binding picker — so a shared helper with an id
  silently blanks every config panel using it. UI-hint helpers are factories and
  never set an id; `manifest.test.ts` asserts no manifest contains `$defs`.
- **A literal IP in a URL never performs a DNS lookup**, so a connect-time SSRF
  guard never sees it. Literals are checked at the URL level as well. This was a
  real hole, and `169.254.169.254` was reachable through it.
- **`playwright-core`, not `playwright`.** The full package downloads a ~450 MB
  browser bundle per platform; this drives the machine's own Chromium.
  `BROWSER_EXECUTABLE_PATH` overrides the search.
- **Every tool package adds a persistent `tsc --watch`** to `pnpm dev`. Turbo's
  `concurrency` in `turbo.json` must stay above the number of packages with a
  `dev` script, or `turbo run dev` refuses to start.
- **`minio/minio` is archived** (February 2026). The image is pinned to
  `RELEASE.2025-09-07T16-13-09Z` and there is nothing newer; do not chase a
  `latest` tag. Replacing it means changing `S3_*`, not application code.
- **A container's memory limit is not a swap limit, and its PID 1 must reap.**
  Docker lets a container swap as much again as `mem_limit`, and the gateway's
  PID 1 (`uv run`) never reaped: nine idle browsers and ~1,760 zombies put the
  box at load 293 in full swap for a day (2026-09-27). Every service carries
  `memswap_limit` = `mem_limit` and `init: true`; the gateway closes idle
  browsers (`core/idle.py`); the housekeeper restarts a labelled service that
  stays unhealthy or at its ceiling (`docker/housekeeper/heal.mjs`). A new
  long-running service gets all three lines. **Every Firefox the gateway
  starts waits for `LAUNCH_HEADROOM_MB` (1800)**, a session warm-up included
  (`core/firefox/warmup.py`). A warm-up outside the gate, beside two Flow
  renders at ~1.7 GB each, restarted the gateway three times in a night
  (2026-10-20).
- **`docker compose down -v` destroys every artifact.** Plain `down` does not.
- **An age filter cannot bound BuildKit's cache.** `builder prune --filter
  until=168h` let it reach 142 GB and then 135 GB of a 193 GB disk: daily
  deploys refill a week's worth in a week. `deploy.sh` uses
  `--max-used-space 30GB` (at 20 every deploy evicted piper's layers), and Settings → Storage → Reclaim prunes on demand
  through the `housekeeper` container — the only one holding the socket.
- **A 9:16 video under three minutes is a Short**, whatever its length —
  length is not what decides the shelf. Four 30-second portrait parts
  concatenated is a two-minute Short competing with the parts themselves.
- **The concat demuxer refuses clips that differ in size or rate**, and the
  filter needs each stream normalised (`setsar`, `fps`, `format`, `aformat`)
  before `concat=n=…`. Parts rendered on different days routinely differ.
- **YouTube's quota model changed in 2026.** `videos.insert` is 1 unit against
  its own 100-uploads-a-day bucket, not ~1600 of the general pool; `search.list`
  likewise has its own 100-a-day bucket and 403s with the pool untouched.
  **Search is the scarce resource, not upload.**
- **An email body is always sent as HTML.** Nova writes markdown and a
  `text/plain` part showed the asterisks; `bodyType: 'text'` (the default in
  every saved graph) is now rendered through `marked` into an inline-styled
  document (`tools/email-send/src/html-body.ts`) and sent with the original as
  the text alternative. `html` is sent as written.
- **`fluent-ffmpeg` is archived** and **`rss-parser` is three years stale with a
  dead repo.** Neither is used: ffmpeg is `ffmpeg-static` + `execa` with a pure,
  tested arg builder, and feeds are parsed with `fast-xml-parser`.
- **A library that fetches its own URL bypasses `ctx.http`** — and with it the
  SSRF guard, the size cap and cancellation. Feed, HTML and metadata libraries
  almost all do. Use parsers, never fetchers.
- **Kaggle has no inference API.** The only route to a GPU is push a notebook,
  poll `kernels/status`, download `kernels/output`. Auth is HTTP Basic with the
  `kaggle.json` username and key. There is **no cancel endpoint**, and Kaggle
  Secrets cannot be set through the API — only in the web UI.
- **Kaggle's REST API is not the CLI.** `kernels/push` takes `slug` and
  `newTitle`; `kernel-metadata.json`'s `id`/`title` names produce
  "Could not convert string to integer ... Path 'id'". `kernels/list` rejects
  `mine=true` — filter with `user=<handle>`. There is **no working
  `kernels/delete`** over REST, which is why the lab pushes versions of one
  stable kernel per kind rather than a kernel per run.
- **`kernels/status` and `kernels/output` answer for the kernel, not for a
  version.** Since the lab reuses one stable slug per kind, both keep reporting
  the *previous* run — `complete`, with its files — from the moment of the push
  until Kaggle actually schedules the new version. Polling naively downloads
  that earlier run's output and reports it as this run's: the image node
  returned the same picture for every prompt, in four seconds, from a notebook
  whose real work takes minutes. `executeNotebook` stamps a `homelab-run-id`
  marker into the notebook's first cell and refuses any output whose log does
  not carry it.
- **Kaggle blocks all outbound network until the account is phone verified**,
  while still accepting and recording `enableInternet: true`. The failure
  surfaces deep inside `huggingface_hub` as "Cannot send a request, as the
  client has been closed" or a DNS error, mentioning neither Kaggle nor
  verification.
- **A generated form must not seed an optional field.** `defaultFor` returned
  `minimum ?? 0` for every number, so an untouched `kaggle.video` form
  submitted `guidanceScale: 0`, `frames: 9`, `steps: 1`, `fps: 4` and a
  five-minute timeout — failing the capability gate before Kaggle was reached,
  for every model. The same applies to a field the current model *hides*: its
  leftover value is still in state and still sent. `initialValueFor` and
  `submittableValues` in `packages/shared/src/ui-hints.ts` hold both rules,
  beside `isFieldVisible`, because the dashboard has nowhere to put a test.
- **A `.default()` on a capability-gated field defeats the gate.** Zod applies
  it whether or not the operator touched the field, so the value is
  indistinguishable from a chosen one and the capability check rejects every
  run. Default such fields in `execute`, where the model is known.
- **A Kaggle notebook template must install what it imports.** The base image
  is a moving target; `diffusers` in particular lags releases by months. Each
  adapter declares `pipInstall`/`aptInstall` and `buildNotebook` renders them
  into a cell that runs before the body. Two nodes shipped without one and
  neither had ever executed.
- **A T4 is Turing, `sm_75`: no native bf16 and no flash-attention-2.** Most
  2026 model cards show `torch.bfloat16` and `attn_implementation="flash_attention_2"`,
  and both fail on Kaggle _after_ the weights have downloaded. Use `float16`
  and `sdpa`.
- **Both MiniMax models were offered here and are now withdrawn.** H3 (video,
  33B omni-modal) ran only as `DiffSynth-Studio/MiniMax-H3-NF4` — ~34 GB of
  weights that do not fit `/kaggle/working`, four models on a 16 GB card, 4-bit
  weights streaming over PCIe every step, and a licence excluding the US, UK, EU
  and South Korea. Music 3 wants 24 GB against a T4's 16. Neither ever completed
  a run; both are recorded in `UNSUPPORTED_VIDEO_MODELS` and in
  `docs/tools/kaggle.md` so they are not re-added. **Do not reintroduce either
  without a measured run.**
- **One stable slug per kind means a probe and a workflow overwrite each other.**
  Both push versions of `homelab-<kind>`, so whichever pushes second supersedes
  the first — the earlier run keeps executing but its output is never reported,
  because the run-marker guard correctly refuses to attribute it. This cost a
  real probe: a workflow's MusicGen run landed on the same slug and the probe
  never ran. Probe when the lab is idle.
- **Killing a probe does not stop the notebook.** Kaggle has no cancel endpoint,
  so a shell `timeout` shorter than the model's own budget ends the polling
  while the run keeps going, spends quota and writes output nobody is watching.
  Read it back with `kernels/status` and `kernels/output` instead of re-running.
- **`pnpm kaggle:probe` takes no pool slot.** It needs no Postgres or Redis,
  which is its purpose and also why the scheduler cannot see it — a probe and a
  running workflow contend for the same account, and the loser waits for its
  run marker until it times out. Check the Jobs page before probing.
- **`/kaggle/working` is 20 GB; `/kaggle/tmp` is ~60 GB and ephemeral.** A model
  whose weights exceed the former must point `HF_HOME` at the latter or it dies
  on download having never reached the GPU. A card's stated minimum is usually a
  *VRAM* floor and says nothing about disk.
- **A model card's pip line can matter more than its code.** A model whose
  support has not shipped in a release needs a git commit or a source install,
  and a published wheel can omit the very pipeline the snippet imports. Both
  fail *after* the weights download. Check the install instructions, not just
  the snippet.
- **`enable_sequential_cpu_offload` is not a smaller `enable_model_cpu_offload`.**
  It streams every submodule across PCIe on every step. CogVideoX at 49 frames
  went from "slow" to longer than the node's own 90-minute timeout, which is
  why `kaggle.video` could never finish. Use model offload plus
  `vae.enable_slicing()`/`enable_tiling()`.
- **diffusers 0.40 removed `pipe.enable_vae_slicing()`.** It lives on the VAE:
  `pipe.vae.enable_slicing()`, which works on every version.
- **A video model's `num_frames` must land on its own lattice** — CogVideoX
  `(n-1) % 8`, Wan `(n-1) % 4`, AnimateDiff-Lightning exactly 16. An illegal
  count raises inside the pipeline after the weights load, so `VIDEO_SHAPES`
  checks it at submit instead of spending the quota to find out.
- **A notebook body is Python inside a TS template literal, so a backtick in a
  comment truncates it silently** — `tsc` still compiles, and the notebook
  pushes, runs and does nothing. `adapters.test.ts` asserts every body starts
  with its imports and ends with its file announcement.
- **No TTS model in this repo is a `transformers` auto-class.** Kokoro is
  `kokoro.KPipeline` (+ apt `espeak-ng`), Chatterbox is
  `chatterbox.tts.ChatterboxTTS`, Qwen3-TTS is the separate `qwen-tts` package
  with `Qwen3TTSModel.generate_custom_voice` — and its repo ids carry a variant
  suffix (`-Base`/`-CustomVoice`/`-VoiceDesign`); the bare name 404s.
- **`NvidiaTeslaP100` cannot run Kaggle's default image.** Its PyTorch build
  (cu128) has no Pascal `sm_60` kernels, so `torch.cuda.is_available()` returns
  `True` and the first CUDA op dies with `cudaErrorNoKernelImageForDevice`. Use
  `NvidiaTeslaT4`. Google Cloud ends P100 support 2026-09-15.
- **A Kaggle account is a worker; a tool is not.** `concurrency: 1` on the
  Kaggle nodes capped the whole lab at one generation however many accounts it
  had — the cap keys on `toolId` — while still letting an image, a video and a
  speech run collide on the same account. `resources: { pool: 'kaggle' }` draws
  one slot from the credentials of that type with `poolSlots > 0`, and the
  ledger's Lua script picks the account in the same atomic step it writes the
  lease (`docs/adr/0018`).
- **Cloudflare Workers AI is not uniformly free**, and the adapter used to
  report every model as `free` on the theory that the neuron allowance is
  account-wide. Six models need Workers Paid, `@cf/zai-org/glm-5.3-flash`
  among them — the "-flash" suffix reads as the cheap variant and is not.
  Cloudflare *does* publish a catalogue at
  `GET /accounts/{id}/ai/models/search`, and **the model id is the response's
  `name`**; its `id` is a UUID, and reading that gives a dropdown full of ids
  no request will accept.
- **`-stream_loop` must come before `-i`.** After the input ffmpeg accepts it
  and does nothing with it, so the output is one copy of the source — which
  looks exactly like a working loop until someone plays it.
- **LTX-Video runs on a T4 in float16** despite its card specifying bfloat16,
  which Turing does not have: measured at 411 s for a 25-frame 768×512 clip.
  **Wan 2.2 TI2V 5B does not** — its card states a 24 GB minimum, and five
  billion parameters sounds like it should fit when the 121-frame 720p latent
  is what does not.
- **`pnpm dev` restarts the worker on every dependency rebuild.** `tsx watch`
  reloads when a workspace package's `dist` changes, the job's Redis lease
  lapses, and the orphan sweep reclaims it. An orphan is now *retried* rather
  than failed, so nothing is lost — but a Kaggle retry re-pushes the notebook
  and spends the quota again. Run a long generation against a worker started
  with plain `tsx`, or do not build while one is in flight.
- **`WHISPER__MODEL` and `WHISPER__TTL` are inert in `speaches 0.9.0-rc.3`.**
  `WhisperConfig` has no model field at all — verified against the running
  container, not the docs — so both compose files named a model that nothing
  ever downloaded, and `stt_model_ttl` stayed 300 whatever `WHISPER__TTL` said.
  The settings it reads are **`PRELOAD_MODELS`** (a JSON array) and
  **`STT_MODEL_TTL`**. Until this was fixed the only thing that put a model on
  disk was `pnpm tools:init`, whose own default URL was the *dev* published
  port, so a deployed lab answered every utterance "Model ... is not installed
  locally". Nova no longer uses it (ADR 0040); `stt.local` pulls a missing
  model itself.
- **Antigravity serves Gemini 3.8 Flash alone, and the lab asks nothing else**
  (operator, 2026-10-31). 3.1 Pro, 3.6 and 3.7 Flash retired 2026-10-12; Claude
  4.6 and GPT-OSS leave 2026-11-02. `SERVED_MODELS` in `packages/antigravity`
  is what reaches a dropdown, Nova or a node — the client library's registry
  still lists the others — `canonicalModel` asks any other stored id as 3.8
  Flash, and `MODEL_FALLBACKS` is empty, so a 429 benches the account until
  Google's reset. The ladder text below is history.
- **Ask Antigravity by catalogue id, never by alias.** The text nodes'
  default was the bare `gemini-flash`, which `auth-core` does not know and
  sends verbatim. On 2026-10-06 Google stopped serving it — `429
  RESOURCE_EXHAUSTED`, no `Retry-After`, on every account with the Gemini
  quota at 99% — while `antigravity-gemini-3.8-flash` answered at once; the
  ladder's `gemini-pro` was the same alias and Claude/GPT share one *weekly*
  bucket the lab had spent, so every Short, the audiobook and research failed
  through six auto-retries. The "nine hours of exhausted `gemini-flash`" of
  2026-09-20 was very likely this. `DEFAULT_TEXT_MODEL`, `canonicalModel`
  (an old alias in a conversation or graph still works) and
  `MODEL_FALLBACKS` live in `packages/antigravity`; `models.test.ts` fails
  when any of them leaves the catalogue. A **retired** model answers `200`
  with "… is no longer available. Please switch to …" as its whole reply
  (`antigravity-gemini-3.5-flash`); `isRetiredModelReply` walks the ladder on
  it rather than handing the apology to a node. A 429 with no `Retry-After`
  on every model is never "wait a minute": read the account's quota buckets
  (`gateway.quota`) and the raw 429 body before assuming capacity.
  **Use what is left, and wait when nothing is** (operator, 2026-10-07): the
  ladder spends Gemini, then Claude/GPT, on one account; once it is spent,
  `untilQuotaRefreshes` reads the buckets (`quotaRecoversAt`) and benches the
  account until Google's own reset. The made-up minute meant some account was
  always just off its cooldown, so the job never saw every account cooling
  and spent its attempts instead of parking. A spent quota parks for up to a
  week (`QUOTA_PARK_MAX_MS`) — the Claude/GPT bucket is weekly — where an
  outage still fails at six hours; the Antigravity watcher releases it.
- **A reader of Antigravity frames must unwrap `response`.** The stream wraps
  each payload as `{response: {candidates: [...]}}`. `frameText` and
  `frameFinished` looked through it and `framesToCompletion` did not — so a
  wrapped frame's `functionCall` parts were invisible and **Nova streamed prose
  and never called a tool**, while text and finish reasons read fine.
  `unwrapFrame` in `codec.ts` is the one place it happens now. The test suite
  covered the envelope for text only.
- **`HTTP_ALLOWED_HOSTS` is an exemption list for _private_ addresses**, not an
  allowlist for outbound traffic. A public host needs no entry; adding one is a
  no-op that suggests the guard works the other way round.
- **Pexels sends its key as a bare `Authorization` header, with no `Bearer`.**
  Unsplash uses `Client-ID`, and answers 403 for _both_ a bad key and a spent
  rate limit — only `x-ratelimit-remaining` tells them apart.
- **Unsplash requires a ping to `links.download_location` on every use.** It is
  a condition of the API terms and the usual reason access is revoked.
- **The gateway's `code` is the contract, not its status.** `docs/integration.md`
  in the gateway repo (§A7) gives every cause the same `code` on every route:
  `signed_out` (401 — needs a person), `invalid_api_key`, `busy` /
  `provider_unavailable` / `no_account` / `browser` (503 + `Retry-After`),
  `rate_limited` / `blocked` (429, ≥ 60 s), `timeout`, `upstream_error`. The
  lab classified by status once and got both directions wrong — `503 busy` was
  permanent, `401 signed_out` was "bad key". `packages/apiwrapper-providers/src/errors.ts`
  is the one place the table lives. A **404 on a known job id means the
  gateway restarted and lost the job** (they live in its memory) — transient,
  resubmitted once. Media routes retry only on `busy`-shaped codes: a `504` on
  an image may still have spent quota.
- **The gateway has no chat nodes any more** (2026-09-18). `apiwrapper.chat.gemini`,
  `.chatgpt`, `.qwen` and `.google-ai-mode` are deleted and text generation
  lives on Antigravity, which is not a driven browser and so does not break
  when a provider redesigns its web app. The gateway keeps everything it can do
  that Antigravity cannot: image, video, music, Flow, and the Gemini prompt
  rewrite that rescues a refused clip. Whatever those routes still support for
  conversations is no longer something the lab calls.
- **Whether a Google account can make music is per account, and the gateway
  rotates.** One of three accounts produced a track; the other two answered
  "Something went wrong … try again" — as a `422`, and as a `200` with an
  apology and no asset. The music and image nodes walk the roster
  (`withAccountFallback`) before reporting a failure. A refusal on every
  account is permanent; a "try again" on every account is transient. **The
  idea node no longer walks anything** — it asks Antigravity now, and the lab
  never moves an Antigravity request to a second account.
- **Flow's default model decides image-or-video from the wording, per
  submission.** The same prompt on the same account made an MP4 at 03:48 and a
  JPEG at 04:20 — and the wire hint (`Generate a video clip, not a still
  image:`) did not settle it. Name a Veo model: `Veo 3.1 - Fast` always
  renders a clip, eight seconds, 720p, and **refuses `duration`/`resolution`**
  — those controls belong to the default (Omni) model, and which model a
  composer is left on is per account. Flow's *image* route cannot name a model
  at all, so a thumbnail that must be a picture comes from Gemini's image
  route. The content workflows do both.
- **A driven web app sometimes pastes a second reply into the first.** The
  idea node got one JSON object whose `script` string was cut off by a second,
  complete object (`…turning{\n  "title": …`). The parser tries every place
  an object starts and keeps the one with the most fields. It is kept now that
  the node asks Antigravity instead: the same model behind a different door
  can drift the same way, and the parser costs nothing.
- **Qwen has no `/v1/accounts`** (one session) and AI Mode has none (the
  operator's Chrome); only Gemini, ChatGPT and Flow publish a roster. Flow's
  cold roster read drives a browser — 17 s idle, past 30 s behind a render — so
  a roster that could not be read is *unknown*, never "not ready", and a lane
  suggestion leaves it alone.
- **The gateway is a moving contract, and it breaks silently.** FastAPI
  discards a request field it does not recognise, so a node that speaks last
  year's shape goes on succeeding while doing something else: `download_quality`
  was required once, was removed, and every Flow clip afterwards came back at
  the project's own sticky settings while the node reported success. A copy of
  the gateway's OpenAPI document lives at
  `packages/apiwrapper-providers/gateway/openapi.json` and `contract.test.ts`
  asserts every route, field and enum against it. Refresh with
  `pnpm --filter @homelab/gateway-providers gateway:contract`; whatever fails
  is the list. **Read it before changing any gateway node.**
- **`GET /flow/v1/models` does not exist.** Flow's roster is a dropdown inside
  its own composer, so `model` is free text matched on a display-name prefix.
  The searchable-select that used to point there answered 404 on every open of
  the node inspector. What the gateway does publish is `GET /flow/v1/options` —
  the composer's toggle groups and which value each is currently set to.
- **`GET /flow/v1/options` drives a browser and takes minutes.** It opens the
  project, leaves agent mode and expands the settings drawer once per mode —
  measured past three minutes cold. So the Flow dropdowns never wait on it:
  they fill from `FLOW_FALLBACK` immediately and upgrade on a later open, one
  shared read serving all six. Two traps in it — the option resolver's default
  20-second abort signal cut the read off every time until it was given its
  own, and the gateway's *video* schema accepts all five frame shapes while the
  video composer offers two, so the fallback is deliberately narrower than the
  document.
- **Flow's composer is sticky per project, so `output_count` must be sent.**
  Left unset, an untouched project on `x2` produces — and charges for — two
  generations for every request. It is defaulted to 1 in `flowBody`, not with
  `.default()` on the field, because a Zod default is applied whether or not the
  operator chose it and would make a chosen value indistinguishable from an
  untouched one. `mode` is sent as `direct` for the same reason: agent mode
  waits for an approval click nothing here can give, so a run left on it hangs
  until the node's own timeout.
- **Flow does not drop the clip-length control for image-to-video.** An
  earlier note here claimed the opposite and `apiwrapper.flow.image-to-video`
  shipped with no `duration` field on that assumption. Wrong: a live read of
  the account's own `GET /flow/v1/options` with `video.source` set to
  `"Ingredients"` (the image-attached mode) still listed `duration` as a real,
  selectable control. Both Flow video nodes carry the same field set now.
- **A queued Flow video is not a slow one** (gateway, 2026-09-11). The gateway
  queues Flow video itself — one render per account, in batches of two with a
  45–120 s random pause between them and a ~10 minute rest after — so `POST
  /flow/v1/video` is always a `202` and a job behind a busy roster sits
  `queued` with `queue_position`, `estimated_start_at` and `waiting_for`. A
  deadline counted from the submit fails it while it is only in line, so the
  Flow video nodes give the queue 65
  minutes (`maxQueueMs`) and start the render budget at `running`. A job still
  queued when the gateway stops ends `failed` with "shut down before this job
  started" — it never ran, so it is transient and resubmitted. The lab no
  longer paces Flow video; `paceFlow` is for images, which are not budgeted.
  `GET /flow/v1/limits` shows each account's `state` (ready, pausing,
  resting, busy) and `usable`, and it is **the lab's Flow roster** — see below.
- **`GET /flow/v1/accounts` is a credit scrape, not a roster read.** It loads
  every account's project page in a browser, one after another, to read a
  balance, and a page that never shows the prompt box waits out the gateway's
  own timeout — measured past three minutes for three accounts with Flow idle
  and `/flow/health` reporting all three ready. Behind the Cloudflare tunnel
  that is a `524` at 120 s, every time, and the cartoon's health gate failed on
  it three attempts running. Readiness and the account walk read
  `/flow/v1/limits` (`readRoster`); the credit route is read only when the
  health node has a `minimumFlowCredits` to check. Its "Flow served its
  marketing page … session is missing or expired" log line is that scrape
  failing, not proof of a signed-out account. **And that scrape used to sign
  accounts out for real** (2026-09-19): it ran under `_with_renew`, so a
  prompt box that was slow to appear — nineteen page loads in a row on two
  cores — became a `renew()`, which *rotates the account's Google session*;
  handed a superseded token, Google ended the session. A credit read never
  renews now; renewal belongs to the generation path, where a dead session
  costs a render. If "Read credits" signs anything out again, look there.
- **A Gemini job returns more than one file.** A video job carries the clip
  *and* its `video_thumbnail` under one `result.assets`, and a music job with
  `download_type: "both"` returns four. Which comes first is a dict ordering
  inside a third-party library, so `pickAsset` names the kind it wants and
  refuses a `*_thumbnail` outright — storing a poster frame as the generated
  video looks exactly like a successful run.
- **Flow is a Firefox page, like ChatGPT and Qwen** (Nova Browser since 2026-10-31). An
  earlier note here said Flow was a Chrome extension; the extension was Google
  AI Mode's, and it is gone. The signed-in host is `flow.google.com`; Gemini is
  plain HTTP on the same Google cookies and runs no browser at all — which is
  why a Google sign-in into the source profile fixes Flow and Gemini together.
- **A route that *is* the file has no name to take an extension from.** A
  route returning PNG bytes at a URL ending in `/image` gives
  `storeGatewayAsset` no extension to fall back to — the
  artifact previewed, because the stored MIME type is what the content route
  serves, but every copy leaving the lab was a file nothing opened by
  double-clicking. The declared content type fills in when the URL says
  nothing; the URL still wins when it does, because providers mislabel
  constantly.
- **The gateway reports an asset as `/files/<name>`, without its wrapper
  prefix.** It is served at `/<wrapper>/files/<name>`; fetching the reported
  path verbatim is a 404 from the gateway root. `assetUrl` joins them.
- **A gateway on loopback needs `HTTP_ALLOWED_HOSTS="127.0.0.1"`.** Without it
  every gateway node fails at connect time on the SSRF guard, which is correct
  and gives no hint that an allowlist is the cause. It is the most likely reason
  a first run fails.
- **A source image reaches the gateway as base64, capped at 32 MB.** It cannot
  fetch from this lab: the artifact route is authenticated and the host is
  usually not reachable from the gateway's machine.
- **`z.union([z.literal(4), …])` serialises as `anyOf` with `const`s, and the
  form renderer's select reads `enum`** — so the dropdown comes out empty and
  nothing coerces the `<select>`'s `"4"` back to `4`. Use `z.literal([4, 6, 8,
  10])`, which emits a real numeric `enum`.
- **busboy truncates at its `fileSize` limit rather than erroring.** The upload
  route watches the `limit` event and destroys the stream; without that an
  oversized file is stored silently truncated.
- **Nothing on that gateway streams** — every route is one JSON body, and the
  long ones just take long.
- **`POST /gemini/v1/music` is synchronous and blocks for minutes.** It answers
  `200` with the track after up to `GEMINI_WATCHDOG_TIMEOUT` (900 s), then
  `504`. There is no job id and nothing to resume — a lost call is a lost
  generation, so the node's per-call timeout is ~16 minutes where every other
  gateway call gets one.
- **Only Gemini has real deep research, and it is the only provider the node
  offers.** `POST /gemini/v1/research` is async and its report is in `report`,
  not `text`; `title`/`eta` are filled from the research *plan*, long before
  the report. ChatGPT, Qwen and AI Mode had a one-pass `/v1/search` wearing the
  word "research" and are gone from it; that shape is `antigravity.chat` with
  web search on, which says what it is. **Antigravity is deliberately not a
  second option on that node**: a tool declares one resource pool for every run
  of it — `resourcesFor` in the worker's scheduler loop resolves the *lane* per
  input, never the pool — so a dropdown spanning the gateway and Antigravity
  would claim a gateway slot to do Antigravity's work and park on the wrong
  outage. A research job that times out is classified **permanent**: a retry
  restarts a quarter-hour report and spends the quota twice.
- **Only Gemini and ChatGPT have a models route.** Qwen, Google AI Mode and
  Flow do not — and Gemini's *request* schema takes only the three aliases
  `gemini-pro` / `gemini-flash` / `gemini-flash-lite`, so its dropdown is an
  enum and its `/v1/models` list is labels, not values.
- **`n`, `size`, `quality` — and `model` — are accepted by the image routes and
  ignored.** It is a composer being driven, not an API; ChatGPT's image route
  echoes `model` back and draws with whatever the account is on. None is
  exposed. The image node once had a ChatGPT model dropdown that opened a
  browser on every inspector open to list models nothing honoured.
- **A `200 {error}` body is a late failure only on a synchronous call.** A job
  body (`GET /<w>/v1/video/{id}`) carries `status: "failed"` *and* `error`, and
  that is the poller's verdict. `gatewayRequest` once threw on any `error`
  string, so every failed job read as an unreadable poll: the node waited out
  its whole deadline and never moved to another account. Ten tests in
  `jobs.test.ts` said so for a week.
- **Saying "adult" does not outweigh a child-coded cluster, and a cast is the
  style guide of every scene prompt.** Pip was rewritten from "a tiny
  doll-like girl" to "a tiny **adult** woman the height of a strawberry" — the
  word three times — and Flow still refused every scene under "harmful content
  related to minors", on two accounts, because the same text said bob with a
  straight fringe, two pearl hair clips, puffed short sleeves, a full
  knee-length skirt and Mary Jane shoes. A filter reads the cluster, not the
  claim. So the Shiny protagonist is a woman of fifty-five with named adult
  facial structure, and `catalogue.test.ts` refuses any cast containing those
  cues. The idea node carries `SAFETY_RULE` beside `ORIGINALITY_RULE` for the
  same reason, and "children" stays out of a cast's extras beside a young
  animal. **Smallness is not what the filter reads — youth is**: a miniature
  character is fine if plainly an adult.
- **A client's `last_error` is the account's whole status, so a sign-in must
  clear it.** Gemini's `note_source_changed` kicked off a background re-read
  and left `last_error` alone — it is cleared only when a refresh *succeeds* —
  so a row went on reporting "signed out" after a successful sign-in until
  some later refresh happened to clear it. Dropped synchronously in the hook
  now: the error describes the session that was just replaced.
- **Removing an Antigravity account takes its conversations.**
  `AntigravityConversation.credentialId` is a plain column, not a relation, so
  nothing cascades — the transcripts would have been left pinned to a
  credential that is gone and unable to continue. The Accounts dialog lists
  **every** account, ineligible ones included: an account Google has refused
  is exactly the one an operator came to remove, and filtering it out left no
  way to reach it.
- **Finish must close what is open, and teardown must signal the group.**
  `display.get` raises for an id that does not match the current session, and
  `finish_session` caught that and answered `200 finished: true` while
  Firefox, Xvfb and x11vnc kept running — "Finish does not close it", then a
  409 on every later open with the right id already discarded by the page.
  There is only one display, so a stale id now closes what is actually there.
  Teardown signals the process *group* (`start_new_session=True` makes one),
  since a launcher that forks rather than execs left the real browser holding
  the profile lock; and an Xvfb left by the gateway's own restart is adopted
  rather than turned into a 503 for every open after it.
- **One Firefox profile is one cookie jar, and Google puts several accounts
  in it.** Sign a second Google account into a source profile and every
  wrapper reading that jar follows whichever one Google calls default — the
  "I signed one in and it changed the others" report. The cached address made
  it invisible: `resolve_email` returned a `googleEmail` written at *import*
  for ever, no sign-in path ever rewrote it, and `google_email_from_cookies`
  took `found[0]` from a `ListAccounts` that lists them all. `finish_session`
  now reads the jar back (`google_accounts_from_cookies`, every address),
  rewrites the cache, and the dashboard warns when a profile holds more than
  one.
- **"Sign in" and "create a new profile" were the same request.**
  `display.open` creates whatever directory it is handed, so a typo, a down
  wrapper, or an id whose real directory lives under another root silently
  made an empty profile — and then restarted the gateway to load it.
  `OpenSession.create` says which is meant: false 404s on a missing profile,
  true 409s on one that exists.
- **The gateway's roster calls an expired profile `ready: true`.** Nineteen
  Gemini profiles on nova, fifteen with "cookies have expired" in `detail` —
  and eleven of those still flagged ready. The four-attempt account walk drew
  from that list, spent every attempt on dead profiles and reported "every
  Gemini account is signed out" while four live ones sat unused.
  `sessionExpired(detail)` in `gateway-providers/health.ts` overrides the
  flag; the detail is the truth. **And the gateway's `signed_out` is about the
  account it chose, not every account** — its unpinned default pick was one of
  the expired ones, and the lab parked the run as `SIGNED_OUT` before reading
  a roster. `withAccountFallback` now walks on it, and `submitOrResume` pins
  a live account and submits once more; only a roster with no live account
  left is the outage the code names.
- **A signed-out provider surfaces as a `5xx` with a Playwright trace, not a
  `503`.** The gateway answers `503` once its own health check has noticed, but
  a generation route reaches the page first and returns a wait for a selector
  that ended on `accounts.google.com/v3/signin/…`. Classified permanent —
  retrying spends two more minutes arriving at the same login form. Checking
  the profile settles it: `flow_profile/cookies.sqlite` with zero
  `SID`/`SAPISID` rows is a signed-out account, whatever the error says.
- **Image + prompt → image exists on two routes only** (2026-09-19):
  `POST /gemini/v1/image` and `POST /chatgpt/v1/images/generations` take an
  optional `image` (a `/files/<name>`, URL or base64). Gemini uploads it as a
  *named file* beside a terse natural request — the tool-naming phrasing makes
  it describe instead of draw once a picture is attached, the lesson its video
  route learned — and ChatGPT attaches it through the composer's
  `input[type="file"]`, waiting for Send to re-enable (it is disabled while a
  file uploads). Flow's image route and Qwen's still take a prompt alone —
  Flow's `Ingredients` is style reference, not editing — so the lab's Text to
  Image node hides its source-image field for them. Gemini's route also needs
  `gemini-pro` or it replies in text.
- **A browser sends `application/octet-stream` for plenty of files it does not
  recognise** (`.webp` among them). Recording it verbatim makes the file
  permanently unpreviewable, since the content route serves the stored type —
  `uploadMimeType` falls back to the extension.
- **Better Auth answers only at the path it believes is public, so `/api/auth`
  must not be rewritten.** It composes its router path from `baseURL`'s path
  plus `basePath`. Set `BETTER_AUTH_URL=https://host/api` and it serves at
  `/api/auth` no matter what `basePath` says — so an Express mount on `/auth`,
  fed by a proxy that strips `/api`, matches nothing and **every auth route
  404s, `get-session` included, with nothing in the log**. It reads as a broken
  login form. Production therefore keeps `basePath: '/api/auth'`, sets
  `BETTER_AUTH_URL` to the bare **origin**, and gives nginx one location that
  forwards `/api/auth/` *without* a trailing slash on `proxy_pass` (no
  rewrite), declared before the `/api/` block that does strip. The dashboard's
  `createAuthClient` takes the origin too, because its `basePath` already
  carries the `/api`.
- **`proxy_buffering off` on the SSE route, or the Jobs page silently stops
  updating.** With buffering on nginx holds each server-sent event until its
  buffer fills. Nothing errors. It is the single most common way the deployment
  looks broken while being up, so `location /api/jobs/stream` is declared
  separately from `/api/`.
- **`BETTER_AUTH_URL` is not where the API answers.** Better Auth composes its
  router path from that URL's *path* plus its own `basePath`, so production
  pins it to the bare origin — but the API is mounted behind `/api`, so
  anything building a URL the outside must reach needs `API_PUBLIC_URL`
  instead. The OAuth callback was built from the wrong one, so the lab handed
  Google `https://host/credentials/oauth/callback`, a 404, and no grant could
  ever complete. `new URL('/x', 'https://host/api')` discards the `/api`, which
  is what makes this easy to write twice. `deploy.sh doctor` now proves the
  callback resolves and that the reported value carries the prefix.
- **`GuildMembers` is a privileged intent, and Discord approval never needed
  it.** Like `MessageContent`, it fails `login()` outright unless ticked in the
  Developer Portal — taking down both the client that posts the review and the
  Gateway that reads the button, so the symptom is an approval that does
  nothing and the cause is a portal setting. The clicker's roles arrive in the
  interaction payload. `interaction.member` is a `GuildMember` for a cached
  guild and the **raw payload** otherwise, and the two spell roles differently
  (a collection versus an array of ids); reading only `roles.cache` refused
  authorised reviewers on every click before `GUILD_CREATE` was processed.
- **A multi-file input needs `fileReferenceList`, not `z.array(fileReferenceSchema())`.**
  The bare schema renders as a generic array field: no asset library, no upload
  button, and no way to reorder — which mattered most where order is the value,
  since `replaceAudio` takes the video first and the audio second and swapping
  them produces a silent video rather than an error. `ui()` **merges** with a
  hint the schema already carries, looking through `.optional()` and friends to
  find it: wrapping an annotated helper to add a `showWhen` is ordinary, and a
  replacing `ui` silently turned that file picker back into the generic array
  field it was there to fix.
- **A placeholder in `.env.example` reads as "configured".**
  `BETTER_AUTH_SECRET="change-me-…"` is a published value, and a check that
  only asks whether a variable is *set* will happily keep it. `deploy.sh` treats
  the shipped placeholders as absent.
- **`^#?\s*KEY=` matches a documentation example.** `.env.example` documents
  several variables with an indented example inside a comment block; a loose
  pattern rewrote the comment for `CREDENTIAL_MASTER_KEYS` into a live
  assignment and left the real, empty one below it. The vault key came out
  blank and the worker refuses to boot without one. The pattern is `^#? ?KEY=`.
- **`RESOURCE_VRAM_MB=0` is correct on a GPU-less host, not a placeholder.**
  The scheduler then refuses GPU work outright instead of admitting a job the
  machine cannot run. Kaggle nodes are unaffected — their GPU is Kaggle's.
- **Two firewalls stand in front of an Oracle VM, and missing either looks
  identical.** The VCN security list, and the instance's own iptables whose
  INPUT chain ends in REJECT — so a rule appended with `-A` never matches, and
  `-I` is required. Not `ufw`, which on Oracle images routinely drops the SSH
  session it was enabled from.
- **A Cloudflare-proxied A record breaks two things this lab does.** On the
  free plan an upload is capped at 100 MB, well under `ARTIFACT_MAX_BYTES`, and
  a response idle for 100 s becomes a 524 — which is what an idle job stream
  is. The record must be DNS-only. `www.cloudflare.com/ips-v4` answers 403 to
  urllib's default user agent and redirects, so fetch that list with curl.
- **`kernels/status`-style ordering applies to run deletion too.** A run's jobs
  must be found *before* the run is deleted: `WorkflowRun` cascades to
  `NodeRun`, but `Job.nodeRunId` is `SetNull`, so afterwards there is nothing
  left to find them by and they survive unattributable.
- **`docker/Dockerfile.node`'s deps stage listed ten of forty packages** and had
  been stale for months, so `--frozen-lockfile` could not match and the
  production image did not build. It is one `COPY --parents … */*/package.json`
  now, which cannot go stale.
- **Instagram cannot post privately, TikTok cannot post publicly (yet), and
  Facebook can draft.** Instagram's API publishes to the grid or not at all,
  so the only gate is the review upstream. An unaudited TikTok app is
  restricted to `SELF_ONLY` whatever the account allows, and the privacy
  choice must come from `creator_info` — the node's dropdown reads it. A
  Google app left in **Testing** loses its refresh token after 7 days.
- **Instagram Login has no upload.** `upload_type=resumable` and
  `rupload.facebook.com` exist only for apps on Facebook Login;
  `graph.instagram.com` accepts the parameter, ignores it, and answers "The
  parameter video_url is required". So the Reel is *fetched* from a signed,
  expiring link the API serves without a session (`GET
  /artifacts/:id/shared`, minted by `ctx.shareArtifact`, HMAC under
  `INTERNAL_API_TOKEN`). It needs `API_PUBLIC_URL` to be the lab's real
  address — on a laptop the node fails at once saying so.
- **A TikTok chunk may not be larger than the file.** A 7 MB short announced
  as one 10 MB chunk is "The chunk size is invalid"; a single chunk is exactly
  the file, whatever the 5–64 MB rule says.
- **Meta has two Graph hosts and three token lifetimes.** An Instagram Login
  token speaks to `graph.instagram.com`, a Page token to `graph.facebook.com`,
  and video bytes go to `rupload.facebook.com` with `Authorization: OAuth`,
  not `Bearer`. Instagram's 60-day token renews only by presenting itself and
  only while valid (renewed a week early); a Page token read with a long-lived
  user token never expires (never renewed). Meta retired Reels reach in June
  2026 — `reach` is null for Facebook, never 0.
- **A social tool returns `published` / `posts`; the worker records them
  after the job completes** (ADR 0024). Never inside the completion write: the
  post is already public, and failing the job would retry the publish. Stats
  refreshes are ordinary Jobs the scheduler leader writes, not a second path.
- **A layout is computed from edges, not declared.** `layoutGraph` in
  `workflow-engine` places Nova's and imported graphs' nodes and drives the
  editor's Tidy button; nothing hand-writes positions.
- **The worker is not a user and has no API key.** It posts a Discord decision
  to `decide-external` with `INTERNAL_API_TOKEN`, accepted only on routes
  marked `@Internal()`. It used to send `HOMELAB_API_KEY` — a random token
  `deploy.sh` minted and never registered — so every Discord click was a 401
  acknowledged to Discord first and visible only in the worker log. Anything
  the worker must ask the API to do goes through an `@Internal()` route.
- **YouTube can lock uploads from an unaudited API project to private**
  (Google's 2020 policy), and the insert response only echoes the request,
  so `youtube.publish` reads the video back and reports `effectivePrivacy`.
  **This lab's project was not locked** — verified 2026-09-13, a `public`
  upload read back public. Its private videos were the templates' old
  `privacy: private` default; the workflows installed from them ask for `public` because the
  review is the gate. Custom thumbnails are a separate gate: the channel
  must be phone-verified (youtube.com/verify), and until it is, every
  thumbnail is refused as a warning, not a failure.
- **Meta's `API access blocked` is app enforcement, not a missing scope.** It
  arrives as code 200 — the same code a missing permission gets — once Meta
  has restricted the app for a policy violation, and reconnecting changes
  nothing. `classifyMetaError` matches the message before the code. What
  triggered it: the same generated clip to four platforms in one second,
  three times in an hour. Templates now hold Instagram, Facebook and TikTok
  back (`startDelayMinutes` on the node → `Job.scheduledFor`) and give each
  platform its own caption. `docs/guide/platform-compliance.md`.
- **Publishing is paced per account, at admission** (ADR 0026). No account
  posts twice within *minutes between posts* (10) or more than *posts per
  day* (2) in 24 h, across every run — **Settings → Publishing**, a
  `lab_setting` row the worker re-reads every 30 s, never `.env`. A held publisher stays
  `QUEUED` with `scheduledFor` moved to its slot. `startDelayMinutes` only
  spaces one run's publishers, and five approvals in a row were five posts in
  a minute. History is `PublishedPost` plus in-flight publish jobs, never
  Redis. The Page post and a Reel share the Facebook account's two. Those
  numbers are the default; `publishing.accounts[<credentialId>]` overrides
  one account (`pacingFor`), and `labGapMinutes` spaces posts across every
  account. The ban-risk warning measures each account against its own
  platform's numbers in `PLATFORM_POSTING_LIMITS` (sourced, dated) — update
  that table, not the UI, when a platform changes its caps.
- **A completed run keeps only what reached its review or publisher**
  (ADR 0027). The API's `IntermediateSweeper` deletes every other file a
  gated run made — scene clips, last frames, unmixed tracks — ten minutes
  after it completes; a failed run keeps its files a week for *Retry failed
  nodes*, a node test's a day. A run with no gate keeps everything. Deletion
  is `ArtifactsService.removeMany`, which now takes the poster with it.
- **A post the platform no longer has is `REMOVED`, and leaves Performance.**
  `youtube.stats` reports a video `videos.list` omitted (a deleted video is
  a 200 with the item missing) rather than dropping it; a removed post is
  never read again and is filtered out of the list, top posts and totals.
  The row stays — it is the tombstone that stops a backfill re-creating it.
- **Performance has two deletes: from the real account, or from the lab's
  history.** The first is `youtube.delete` / `facebook.delete`, which are
  `social.role: 'delete'` Jobs, and the post becomes `REMOVED`. Instagram media
  deletion is Facebook Login only (this lab is on Instagram Login) and TikTok
  has no delete, so that button is disabled there. The second sets `HIDDEN`, a
  frozen row no stats read touches, because the post is still up and a
  `recent` read would otherwise bring it back. Neither deletes the row: it is
  the tombstone.
- **A Facebook Reel is not a Page post.** `facebook.publish` fills the Reels
  tab; the Page's Posts stay "No posts available" until `facebook.post`
  (`/feed`, `/photos`) runs. A post id is `{page}_{post}`, has none of a
  video's fields, and `facebook.stats` reads it with `POST_FIELDS`.
- **A post the platform removed or blocked is recorded, not skipped.**
  `PublishedPost.status` (`LIVE | LOCKED | REMOVED | BLOCKED`) comes from the
  stats readers' `extra.status`; an omitted post looks exactly like one nobody
  asked for, and a row of nulls would erase the views it had.
- **Gemini's Interactions route puts the audio under `steps[].content[]`**
  (`type: "audio"`, `data`, `mime_type`) — never `output_audio`, which is the
  shape `tts.gemini` was first written against from the docs and Google never
  sent. Every successful reply read as "answered without audio", permanent,
  blaming the model, and the fallback route never ran because the first one
  *had* answered (2026-09-17, reproduced against the live API from inside the
  worker). The fixture that "proved" the parser fed it the fiction. **Test a
  parser against a captured response, not against the documentation**; the
  no-audio error now names the shape it got so the next drift is one glance.
- **Gemini's speech routes return raw PCM** — 24 kHz, 16-bit, mono, base64,
  no container — so `tts.gemini` writes the RIFF header itself (`pcmToWav`)
  and is WAV-only. The documented route is `/v1beta/interactions`; the 2.5
  previews launched on `generateContent` + `responseModalities: ["AUDIO"]`.
  The node tries the first and falls to the second only on a refusal that
  names the route. `gemini-2.5-pro-preview-tts` is paid; both Flash TTS
  models are free — the seed is dated and an unlisted model is `unknown`.
- **The `kokoro` compose hostname is a private address.** `HTTP_ALLOWED_HOSTS`
  must carry it or every `tts.kokoro` run fails on the SSRF guard;
  `deploy.sh` appends it (`env_append_list`, because `env_set` will not touch
  a value the operator set). Kokoro-FastAPI 0.9 lists voices as objects, and
  its refusals sit under `detail`, not `error`.
- **libass reads legacy SSA alignment on `force_style`**, not the ASS numpad:
  `Alignment=10` is dead centre and numpad `5` lands top-left. Verified by
  rendering a frame. The slim image needs `fonts-noto-core` or Devanagari
  captions are boxes.
- **`ffmpeg mixAudio` ends where the longest input ends** by default, so a
  voice over a minutes-long bed is a minutes-long file; `mixDuration: first`
  ends it with the voice. `fitToAudio` then loops the film to that.
- **Google's Antigravity OAuth client fixes its redirect at
  `http://localhost:51121/oauth-callback`.** Not configurable, and only a
  browser on the API's machine can reach it — so a deployed lab cannot catch
  the redirect and must take the redirected URL back by hand. Both routes
  match a login by `state` (`ANTIGRAVITY_LOCAL_CALLBACK`). **The third route
  is the one a deployed lab wants**: `via: 'gateway'` opens the consent page
  in the *gateway's* stock Firefox over noVNC and binds 51121 beside it
  (`gateway/src/core/oauth_capture.py`, `POST /admin/sessions/oauth`). The
  capture never exchanges — the `state` and the PKCE verifier belong to the
  lab, and a code is single-use — it hands the raw URL back and
  `statusAsync` completes through the same `completeFromCallbackUrl`. Picking a
  profile already signed in to Google makes consent one click.
- **`auth-core`'s quota read throws a plain `Error` whose message is a
  `'; '`-joined list of `retrieveUserQuotaSummary <status> at <endpoint>`.**
  No typed error, no status property. `parseQuotaStatuses` anchors on that
  format; a loose `/\b403\b/` — which the standalone server used — also
  matches a status echoed in a response body or a project id, and declared a
  working account ineligible. The server's own test fixture was a shape the
  library never emits.
- **Nest's `@Sse` is GET by default.** A chat turn carries a body and mutates
  the conversation; pass `{ [METHOD_METADATA]: RequestMethod.POST }` or the
  route is one a browser prefetches and a proxy caches.
- **A tool's `optionsSource` that names no registered set 404s on every open
  of the node inspector**, silently — the dropdown is just empty. That was
  `flow-video-model`. `option-sets.test.ts` now walks every registered
  manifest and asserts each source resolves.
- **Remotion downloads its own Chrome Headless Shell on first render** unless
  `browserExecutable` is passed. `video.scene` hands it the lab's Chromium
  from `packages/browser`; the composition ships as TSX under
  `tools/scene-video/remotion/` because `bundle()` compiles it at render time.
  Pinned to `4.0.523`: anything newer trips pnpm's release-age gate.
- Dependencies are pinned exactly, no `^`. pnpm 11 gates new releases through
  `minimumReleaseAgeExclude` and build scripts through `allowBuilds`.

## Commands

```bash
pnpm infra:up          # postgres + redis + minio
pnpm tools:init        # env, resource budget, migrations, registry, health — idempotent
pnpm dev               # all three apps
pnpm turbo build typecheck lint test
pnpm db:migrate        # schema change (use the db-migrate skill)
pnpm storage:migrate   # move artifact bytes between backends — idempotent, verified
pnpm kaggle:probe <image|video|tts|music> <model-id>  # one real Kaggle run, no stack
pnpm --filter @homelab/gateway-providers gateway:contract  # refresh the gateway's OpenAPI copy
docker compose -f docker/compose.dev.yml -p homelab-dev up -d kokoro  # the local TTS server (infra:up does it too)
pnpm --filter @homelab/gateway-providers gateway:record    # record every gateway route to fixtures/ (spends quota)
pnpm verify:gateway    # one real Job per gateway node through the running worker
pnpm verify:social <artifactId>  # one real publish per connected platform (YouTube private, TikTok only-you, Facebook draft, Instagram LIVE)
pnpm social:backfill   # record posts published before the Performance page existed

./scripts/deploy.sh bootstrap   # first deploy to an Ubuntu host (docs/deployment.md)
./scripts/deploy.sh doctor      # check every invariant the deployment relies on
./scripts/gateway-tunnel.sh     # publish a desktop AI gateway through a tunnel — optional now (ADR 0033)
./scripts/sync-integrations.sh  # copy credentials from one lab to another
pnpm settings:pull --yes        # copy nova's whole Settings page into the local lab
pnpm mobile                     # the phone app's Metro (apps/mobile) — mobile:android, mobile:apk build it

pnpm gateway:up        # the AI gateway container on a laptop (127.0.0.1:8000)
cd api-wrapper && uv run pytest          # the gateway's own tests
cd api-wrapper && ./serve.sh status      # a desktop gateway + tunnel: is it up, can the outside use it
```

Working on a deployed lab — connecting, shipping, debugging on the box — is
`docs/server-operations.md`. Work that is written but not yet proved against a
real account is `docs/deferred.md`; check it before re-debugging YouTube OAuth
or Discord approvals from scratch.

`prisma migrate dev` is interactive and fails in a non-interactive shell. Generate
the SQL with `prisma migrate diff --from-config-datasource --to-schema
prisma/schema.prisma --script`, strip the dotenv banner it prints to stdout, then
`prisma migrate deploy`.

## Skills

`stack-versions` before touching a dependency · `add-tool` to add a tool ·
`homelab-ops` to run or debug the lab · `db-migrate` for schema changes.
