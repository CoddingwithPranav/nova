# Idea studio

**Ideas** in the sidebar is the one place ideas live: what is researched, what
came back, and turning one into a video. (Settings → Ideas and the Overview
card are gone — they were copies of this.)

## Topics

**Topics** (top right) opens the list of research topics. A topic is any
subject — "New AI tools small businesses can use", "Cozy cooking with odd
ingredients" — not a channel. Per topic:

- **What to research** — the question Antigravity is asked, with web search on.
- **How often** — every day, every 3 days, every week, or only when you ask.
- **Hour** and **Ideas** — when it runs (in the section's time zone) and how
  many ideas it asks for; blank uses the defaults at the top.
- **Brief** (optional) — a standing style every idea follows.

The worker's sweep queues one due topic a minute (`topicDue` in `shared`,
gated on the last *attempt*, so a failing topic is tried once per cadence, not
every tick). **Research now** runs a topic whatever its schedule. Deleting a
topic keeps its ideas under *archived*, and its dismissed titles still never
return. Topics are stored in the `ideas` lab setting (as `niches`, a name that
stays), so settings backups carry them.

## Ideas

Chips filter by topic and show when each runs next. **Save / Dismiss**,
**Add my own**, search, and the New / Saved / Dismissed filters work as before.

## Make it in the editor

**Make a video** opens *Make it in the editor*: pick the video tool (and, if
wanted, a voice, a music tool and a caption design) once — remembered in this
browser. Then every scene, every voice line and one music bed are queued as
their own Jobs and laid out as **separate placeholders** (`buildIdeaProject`):
scenes on Video, lines on a *Voice* track at their scene's start, the bed on a
*Music* track at 35 %. Each lands as its own clip when its job finishes — a
scene trimmed to its planned slot — and each voice line captions itself in the
chosen design from its known words. Everything stays editable and regenerable;
nothing is merged until Export.

The lab ships with **no topics**: start by adding your own.

## Make a video (step by step)

**Make a video** — on every idea in the list, and in its detail panel:

1. plans the scenes if the idea has no storyboard yet (`ideas.storyboard`:
   a prompt, camera move, length, caption and voice line per scene);
2. opens the idea's project in the editor — the one already started, if there
   is one; **New version** makes another.

In the editor's **Scenes** tab: pick the video tool and its settings once, then
**Next scene** (step by step) or **All**. Edit a scene's prompt or camera and
**Regenerate** it until it is right; a regeneration that fails offers **Keep
old**. **Voice** turns the storyboard's voice lines into voiceover on each
scene. Then captions, music and export as with any project (docs/editor.md).

The storyboard itself can also be planned and edited by hand on the idea
before making the video.

Still reading matter: nothing here starts on its own — every render is a press.

## New idea

**New idea** (header) saves an idea of your own: a topic, a title, a prompt,
and up to twelve pictures, clips or sounds — from Files or uploaded (drop them
on the dialog). The prompt is the idea's `videoPrompt`, which the storyboard
reads. The media live in the row's `payload.media`; the API reads each file's
kind and name itself, refuses one that is not a ready picture, clip or sound,
and marks them `kept` so no retention sweep takes them. Cards show the first
picture or clip as the idea's thumbnail; the detail panel shows them all.

## Example ideas

Tick **Use as an example for this topic's research** on a New idea — or
**Add example idea** under a topic in *Topics*, which opens it ticked — and
the idea shows in the topic like any other, with an *Example* badge, while its
title and prompt reach the next research run as `examples`
(`ideaExamples` in `packages/db`, newest five, inside the tool's 3000-character
field): "match their kind, tone and format, never repeat them". Media stay with
the idea — research reads text. Only an idea you added can be an example (a
researched one would only narrow what the model suggests); the detail panel
toggles it (`POST /ideas/:id/example`).

## Clearing

**Clear ideas** (header), and each topic pill's **⋯** — *Clear its ideas*,
*Delete topic and its ideas* (an archived topic: *Delete it and its ideas*) —
all behind a typed `DELETE`: `POST /ideas/clear { confirm, nicheKey? }`,
`POST /ideas/topics/:key/delete { confirm }`. Every status goes, examples
included. Topics stay unless deleted; the Topics drawer's delete asks whether
to delete the topic's ideas too. Clearing removes the tombstones that stop
research repeating a title. Editor projects made from an idea keep their
timeline; attached files stay in Files.

## Topic packs

*Topics → Import a topic pack* adds a built-in set of topics, each with one
**example idea** — the prompt it was made from — that research follows and
varies (`packages/shared/src/topic-packs.ts`, `GET /ideas/packs`,
`POST /ideas/packs/:id/import { confirm: 'IMPORT' }`). Importing again adds
nothing. A pack sets each topic's cadence, idea count and **format**.

## Channels

The one pack is **My YouTube channels** (2026-09-28, replacing the luxury-ASMR
pack): one topic per channel — LittleFeast, GeleeMagic, CrystalCut,
TinyMunchies, WildVista, Demo Kitchen, SnackGroove, AnimeDrift, OddlyReal, PawPop,
WildyPop, LittHam, BuildBig, FoodFlow, VeggieTale — researched **daily**, 3
ideas a pass, each topic's example being the operator's own prompt cleaned for
Flow (a "young girl" is a woman seen from behind, a creature "shaped like a
baby" is a chubby egg creature, AnimeDrift's named anime characters are
original ones, "Pixar-style" is described in words).

**Replace everything** beside a pack (`POST /ideas/packs/:id/replace
{ confirm: 'REPLACE' }`, typed in the dashboard) cancels every live run,
deletes **every workflow** (schedules and run history with it; jobs and files
stay), every topic and every idea, then imports the pack, automates each topic
(staggered hourly from 06:00) and researches them all at once. It is how the
channels replaced everything, locally and on nova.

### Formats

Every topic video is **four 10-second scenes, about 38 s, cut tight**
(`TOPIC_SCENES`, `TOPIC_SCENE_SECONDS` in `packages/shared/src/topic-video.ts`).
The operator's review of the first week (2026-10-02) asked for three things:
four different subjects in a 30 s Short, no gap between clips, and stories that
make sense. A topic's **format** (`ideaNicheSchema.format`, Topics drawer →
*Daily video*) decides how the four scenes are made, and which template
*Automate it* installs (`TOPIC_TEMPLATE_BY_FORMAT`):

- **story** → `topic-video-to-phone`. `ideas.package` first fixes the
  continuity:
  - `cast`: every character and key object with a fixed look, plus the art
    style. A topic's recurring **cast** (LittHam, VeggieTale) is used word for
    word.
  - `location`: the place, with its lens and colour grade.
  - `firstFrame`: the opening still.

  It then writes four beats: hook, build, turn, and a payoff that resolves on
  screen and echoes the opening. A **story check**, a second Antigravity
  call, asks whether a viewer would follow it and care: a goal, cause and
  effect, a resolved ending, sound-off sense, one speaker per scene, and the
  same looks throughout. It rewrites the scenes once when they fail.
  `apiwrapper.character` draws the cast as a sheet, remembered under the
  topic, and `apiwrapper.image` (Gemini) draws the opening frame from it.
  Scene 1 is animated from that frame, and each later scene from the previous
  scene's last frame. Every scene ends with the cast and place restated
  verbatim (`withContinuity`).
- **showcase** → `topic-showcase-to-phone`. Four different subjects of the
  formula, each rendered from text side by side. `ideas.package` names the
  subjects and refuses a repeat.
- **set** → `topic-set-to-phone` (Demo Kitchen). The fixed set — the same jar and
  plate — is drawn once, and each scene is animated from that still, so only
  the animal changes.

**The join.** The stitch trims each clip's held first quarter-second and
ease-out, and cuts each clip's sound to its *picture's* length. A clip whose
audio outran its video used to freeze on its last frame, and that was the
"gap between clips" (`concatWindows`, `tools/media/src/args.ts`).

**Picture** (`visual`). **Every channel is on Flow, with Flow's own sound**
(the operator, 2026-10-04: "all previous channels should be as they were,
with Flow sound, not narration"). No pack channel sets `visual`. Particles are
for the daily song and the lofi mix. The switch exists only for a topic
someone deliberately puts on particles: `withParticles` then draws a Gemini
still per scene and animates it locally with ffmpeg `particles`, and
`topicSwitches` adds a music bed and a narrator, because a still has no sound.
A row saved before the switch has no `visual`, and reads as Flow.

**Per-topic switches:**
- `videoModel`: **Omni 1.1 Flash for every channel** (operator's call,
  2026-10-03: "always use the Omni model for video, no other by default").
  No pack channel names a model, and every Flow video node sends Omni by
  name when it is left empty (`flowBody`). A Veo model, named by hand, is
  never sent duration or resolution.
- `originality: 'fan-art'`: AnimeDrift may name existing characters, at the
  price of refusals. The franchise-name screen, the "original only" rule and
  `ORIGINALITY_HINT` are lifted for it; every safety rule stays.
- `musicBed`: WildyPop and SnackGroove get a generated instrumental
  (`apiwrapper.music`), laid under the stitched video by `withMusicBed`.
- `stills`: **CrystalCut**. Each scene is animated from a still that Flow
  draws first at 9:16 (`withStills`), from the scene writer's `stillPrompts`.
  From text, a "frosted glass orange" came out an ordinary orange. A picture
  of a fruit made of clear crystal glass stays glass when it is cut.
- `narrator` (a Kokoro voice id): **VeggieTale**, `hm_omega`. Flow's own
  Hindi speech was poor, and four separate lines in 30 s told no story. So
  nobody speaks on screen: every scene ends "Nobody speaks; no dialogue". The
  scene writer adds one `narration` line per scene, of at most 15 words.
  `withNarration` then:
  - has Kokoro say each line;
  - places line N at the start of scene N with ffmpeg `voiceover`, over the
    scenes' own sound at 25 %;
  - burns the lines in as captions (`narrationSrt`).

  Measured: a 15-word Hindi line takes 5.5–6.3 s, inside a 7.6 s scene.

**Bringing installed channels up to date.** *Update from pack*
(`POST /ideas/packs/:id/refresh { confirm: 'REFRESH' }`) does three things:
- It rewrites each topic's brief, format, model, cast, soundtrack, stills,
  narrator, picture and particle look. The operator's hour, cadence and count stay.
- It updates the example ideas and dismisses retired ones.
- It saves each automation's template as a **new version of the same
  workflow**, so schedules and history stay.

### Safety

Flow refuses conservatively and reads a *cluster* of cues, so every prompt is
made unambiguous rather than word-swapped (`packages/shared/src/content-safety.ts`):

- `CONTENT_SAFETY_RULES` goes to research and to `ideas.package`: adults only
  (hands preferred), small creatures are animals never "babies", nothing
  suggestive or body-focused, nothing at a person's mouth, no harm, original
  characters only, camera on the craft. A fan-art topic gets
  `contentSafetyRules('fan-art')`, which swaps only the originality line.
- `screenPrompt` lints a prompt for the cues the operator's Flow guide and the
  lab's own refusals name. The worker files a researched idea that fails it as
  **Dismissed**, the cues on `payload.screened` (a tombstone — the title does
  not come back); `ideas.package` asks again when its scene 2 fails it.
  "baby pandas" passes, "shaped like a baby" does not; "blood moon" passes.
- `SAFETY_HINT` ends every gateway media prompt on the wire (`withSafety`,
  `tools/gateway/src/common.ts`), beside `ORIGINALITY_HINT` at the front.

The refusal ladder (ADR 0030) is still the recovery when a render is refused.

## Automation

A topic's ⋯ menu → **Automate it** installs its format's template (above)
as the topic's own workflow ("<Topic> — daily video") with its **Next idea**
node set to the topic and a daily schedule (staggered 06:00, 07:00… by topic;
`POST /ideas/topics/:key/automate`, `…/automate/stop`); the topic remembers it
(`automationWorkflowId`) and shows ⚡. Each run:

1. `apiwrapper.health` — Flow is signed in.
2. `ideas.next` — the topic's oldest unused idea that is not an example becomes
   **Used** (`ctx.ideas.claimNext`: a compare-and-swap on the status, so two runs
   never share one; a retry of the same job gets the same idea back). None left
   fails the run, naming the topic.
3. `ideas.package` (Antigravity): all four scenes (above), and the title,
   description, caption and hashtags as a YouTube + Facebook upload kit.
4. Flow, on the topic's model (Omni 1.1 Flash unless it names one), 10 s, 720p,
   9:16: four scenes by the format, stitched tight (~38 s), with the topic's
   soundtrack when it has one.
5. `approval.request` on the **phone**, `category` = the topic: the Review tab
   groups by it; the card plays the video with **Share video** (Android's share
   sheet — YouTube, Facebook) and the kit's fields to copy. *Posted* / *Skip*.
   Nothing is published by the lab.

A used idea is still a held title, so research never suggests it again. Keep a
topic's research at least one idea a day — the channels ask for 3 every day, and a screened idea does not count. "Research now" leaves a topic already being researched alone.

## From a reel

*Import a reel* (`IdeasService.importFromReel`) downloads it, has
`ideas.reel-inspire` read it, and renders an original video inspired by it;
approving the review turns that into a standing automation
(`automateFromReel`). What the read keeps from the source (2026-10-17):

- **The video itself.** It goes to Antigravity as inline video
  (`video_url`, under 18 MB) alongside the frame grid and the sound, because
  the movement is the joke in a funny clip, and stills cannot carry it. A
  model that refuses the video gets the frames and audio alone.
- **`motionBeats`**: what bodies and objects do and when (a freeze, a
  double-take, a stumble), staged by the new cast. **`genre`**: funny,
  satisfying, scary, cute or meaningful; the new video must deliver it.
  **`point`**: the payoff in one sentence. A reel with no point fails the
  story check.

The video is kept physical by `withReelWorld` (`packages/templates`), on
both the import and the automation it becomes:

- **A location map**: `apiwrapper.character` with `kind: place`, remembered
  under `place:<series>`, never the cast's key. It draws a wide view of the
  place plus a top-down plan with every object in its spot. The opening
  frame is drawn from the cast sheet *and* the map (`apiwrapper.image`'s
  `references`, Gemini's route takes up to three).
- **Counted objects**: `location` lists every object with how many there
  are, every scene ends with "exactly once — never a second copy", and every
  scene says where the camera stands. Nothing appears unless carried in on
  screen.
- **30–40 s, its own length**: four beats, each 6–10 s, chosen by the
  writer (`beats` → `beatSeconds`) and kept by the stitch (`keepSeconds`).
  Before this, every reel ran 4 × (10 − 0.4) = 38.4 s.

## Change a channel's idea

A channel whose idea is not working takes a reel's idea instead, from the
phone's channel screen: *New idea from a reel* (`channel/new-idea`, `POST
/ideas/topics/:key/reimagine`). It is the reel import above, for the
channel's topic, with three differences:

- **The old brief does not steer the video.** The import keeps the
  channel's language and visual and drops its direction, stills and
  narrator. The reel's idea is filed under a holding key until the review is
  decided, so the topic's own next run cannot take it with the old settings.
- **The review offers no channel pick.** The channels are the topic's. Its
  context carries `replaceTopic`, and the phone shows its own card
  (`ReelIdeaChangeCard`).
- **Approve re-points rather than creates** (`repointTopicFromReel`). The
  reviewed video posts to the topic's channels. The topic takes the reel's
  niche, direction, format and cast, and its automation is re-versioned in
  place (`syncAutomation`): same workflow id, same schedules. Reject keeps the
  idea the channel has and discards only the reel's run.

The old idea is **archived, never deleted**:

- its brief goes on the topic's `previous` list (five at most), shown under
  *Earlier ideas*;
- its unused ideas are Dismissed, and stay as tombstones;
- the reel's own idea becomes the topic's example, which research follows
  and the queue never takes;
- its cast sheet stays in `node_memory`. The topic's `series` moves to the
  key the reel's run drew under, and `topicGraph` pins every
  `apiwrapper.character` node to it, so the next video uses the cast and
  place the operator approved.

Research is asked at once, because the emptied queue gives the next run
nothing. A run already in flight finishes on the version it started.
Once it is approved, *Update the channel's picture and name* opens Edit
channel with a suggestion already drafting (`docs/channels.md`, Editing a
channel).
