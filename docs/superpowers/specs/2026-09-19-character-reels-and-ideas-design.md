# Three YouTube automations with a consistent character, arcs for Sabzi, and a daily "Trending ideas" panel

## Context

Two new Reel accounts are being started — a **shiny miniature-fantasy + food** channel and an **anthropomorphic puppy daily-life** channel (the ChatGPT brief pasted in the conversation gives each a master prompt and a video-prompt template) — and the existing **Sabzi Squad** series needs fresher stories. All three should be YouTube-only for now, write every word through Antigravity, render on Flow's default **Omni** model, and keep the character *identical* from scene to scene and from episode to episode (what Higgsfield's character reference does). Separately, the overview page should show a daily list of fresh, web-researched ideas per niche that the operator can save or dismiss.

Decisions taken with the user:
- **All three series run in arcs of 4 parts** — parts 1-4 one mini-story, part 5 opens a new situation with the same cast and world; recaps still carry over.
- **After part 4, the four shorts are combined into one ~2-minute 16:9 video** (each portrait short centred on a blurred, enlarged copy of itself) and published **without a review** to the *same* channel as the series. No review: every part was already approved.
- Each short: **three 10-second Omni clips** (30 s), 720p, 9:16, chained by last frame; **Gemini text-to-music** bed under Omni's own sound.
- Character: **reference sheet + Gemini image edit** for the opening frame, then Flow.
- Ideas panel: **save only** (a browsable list; workflows do not read it yet).
- **Three separate YouTube channels**, research per niche, YouTube-only publishing.

## What exists and is reused

| Need | Reuse |
|---|---|
| Template spine (gateway check → idea → scenes chained by last frame → stitch → thumb → review → publish) | `storyTemplate()` `packages/templates/src/catalogue.ts:744`, `learningNodes()` :923, `reviewAndPublish()` :317, `publishers()` :354, `publishEdges()` :413 |
| Idea generation, series memory, JSON parser | `tools/idea/src/index.ts`, `promptFor`/`seriesLines`/`growthLines` in `tools/idea/src/idea.ts:156-312`, `extractJson` :525 |
| Web-searched research via Antigravity | `askAntigravity(ctx, { prompt, system, webSearch: true })` `packages/antigravity/src/ask.ts:191`; `tools/research/src/trends.ts` as the shape to copy |
| Image edit with a source picture | `apiwrapper.image` `tools/gateway/src/image.ts` (`provider: 'gemini'`, `image` field, `artifactAsDataUri`, `withAccountFallback`) |
| Flow Omni clips | `apiwrapper.flow.image-to-video` `tools/gateway/src/video.ts:559`; `flowFields()` :80 (`model`, `duration`, `resolution`) |
| Last frame / concat / extract / mix / replace audio | `ffmpeg` operations in `tools/media/src/args.ts` |
| Routing a branch on a tool's output | `WorkflowEdge.when` `packages/shared/src/workflow.ts:114`, `execution.ts:45`; SKIPPED dead branches (ADR 0019) |
| The lab's own published posts, read-only | `ctx.performance.posts()` `packages/tool-sdk/src/tool.ts:148-200`, `apps/worker/src/performance-reader.ts` |
| Refused-frame recovery | `recoverRefusedFrame` `apps/worker/src/orchestrator.ts:206`, `frameSourceOf` `packages/workflow-engine/src/execution.ts:263`, `redesignRequested`/`REDESIGN_HINT` `tools/gateway/src/common.ts:263-284` |
| Daily job pattern + post-completion ingest | `scheduleRevenue` `apps/worker/src/stats-refresher.ts:79`, `revenue-ingest.ts`, hook at `apps/worker/src/processor.ts:506` |
| Overview panel + row actions | `apps/dashboard/src/components/overview/trending-music.tsx`, approvals buttons `apps/dashboard/src/app/approvals/page.tsx:90-200` |
| Small CRUD module | `apps/api/src/settings/*`, `apps/api/src/artifacts/artifacts.controller.ts:93` (keep), `ZodBody`/`ZodQuery` pipes |

## Design

### 1. Character sheet node — `apiwrapper.character` (new, in `tools/gateway/src/character.ts`)

Lives in the gateway tool package because it draws through the Gemini image route and a tool may not depend on another tool. `resources: { pool: 'api-wrapper', lane: 'gemini' }`, `node.icon: 'UserRound'`.

Inputs: `series` (memory key, ≤80), `cast` (textarea — the locked, verbatim description of every character and the art style; the template ships it), `redesign` (boolean, default false — force a new sheet version), `credentialId`.

Execute:
1. `ctx.memory.recent('character:<slug(series)>', 1)` → `{ artifactId, cast, version }`. If present, `cast` unchanged and `!redesign`, and `ctx.storage.open(artifactId)` succeeds → return it (no gateway call). A changed `cast` or a missing file draws a new version.
2. Otherwise `POST /gemini/v1/image` (`model: 'gemini-pro'`, `withAccountFallback`) with `withOriginality('Character reference sheet on a plain neutral background: <cast>. Show each character in a full-body front view and a three-quarter view plus three facial expressions, evenly lit, no scene, no props, no text.')`. Store with `storeGatewayAsset(..., { metadata: { kept: true, keptAt, character: series } })` so the `IntermediateSweeper` never bins it (`intermediates.ts:53` honours `kept`). Append `{ artifactId, cast, version }` to memory.

Output: `sheet` (file ref), `artifactId`, `cast` (string — bind into the idea node's `cast`), `version`, `reused` (boolean).

Refusal interplay: the node is on the `api-wrapper` pool, so `frameSourceOf` would treat it as a generator — but nothing binds `image` to it *except* the first frame's image node, which is itself a generator and stops the walk. The sheet is never reset by a scene refusal. Tests: memory hit → no HTTP; changed cast → redraw; missing artifact → redraw; `kept` metadata set.

### 2. `apiwrapper.image` honours `redesign` (fix, `tools/gateway/src/image.ts`)

With an image node as the frame generator, ADR 0030's reset lands on it and is currently ignored. Read `redesignRequested(ctx.checkpoint.previous)` and pass `{ redesign }` to `withOriginality`. When a source image is attached the hint must not say "redesign every character": add `REFERENCE_REDESIGN_HINT` in `common.ts` — "The previous still drawn from this reference was refused. Keep the reference character exactly, change the setting, props, pose and framing away from anything recognisable." `withOriginality(prompt, { redesign, hasReference })` picks it. Record `redesigned: true` in the artifact metadata as the video nodes do. Test in `image.test.ts`.

### 3. Idea node additions (`tools/idea/src/index.ts`, `idea.ts`)

- **`seriesMode: 'arcs'`** + `arcLength` (int 2-6, default 4, `showWhen seriesMode = arcs`). `seriesLines` gets the arc position: `position = ((episode-1) % arcLength) + 1`. Position 1: "open a NEW arc: a situation, setting and problem none of the remembered episodes used; the cast, world and running jokes stay; a light callback is welcome; end on a hook". Middle: "continue this arc from where the last part ended". Last: "land the arc's payoff and close it cleanly — no cliffhanger; the four parts will also be watched back to back as one film". Recap request adds "and whether the arc is now closed". Title rule stays: no "Part N" in the title; captions say "Part N of <arc>". Output adds `arc` (int, 1-based), `arcPosition` (int) and `arcTitle` (a name for the whole arc, asked of the model at position 1 and repeated from memory after — the compilation's title).
- **`direction`** (textarea ≤6000, optional): a long creative brief the model follows — visual formula, structure, camera, sound. Inserted after the theme line. The two new templates carry the brief's master prompts here, trimmed to what the *video* model needs (the "FOR EACH IDEA PROVIDE" list is replaced by our JSON contract).
- **`speech: 'silent'`**: no dialogue, no narration, no on-screen text; each scene prompt ends with its sound design (ASMR-style sounds the video model should render). `script` becomes the beat-by-beat action in prose.
- **`scenes[].frame`** (new output, always asked in `story` format): an *image* prompt for the exact opening still of that scene — composition, pose, lighting, the character as in the style guide; no motion words. Used by the first frame node; harmless to existing templates.
- **Structure for 3 scenes**: when `sceneCount === 3` the scene rule says scene 1 = hook in the first second + the discovery/problem, scene 2 = the attempt and escalation, scene 3 = payoff + a closing pose that matches the opening frame so the short loops.
- Memory row gains `arc`, `arcPosition`, `arcTitle` beside `episode`, `title`, `recap`, `experiment`.

Tests in `idea.test.ts`: arc position lines for episodes 1,2,3,4; `direction` present; `silent` forbids dialogue and asks for sound; `frame` parsed per scene; existing fixtures unchanged.

### 4. Template spine changes (`packages/templates/src/catalogue.ts`)

Extend `StoryTemplateOptions`:
- `character?: { series: string; cast: string }` → adds node `character` (`apiwrapper.character`) after `gateway`; idea `cast: from('character','cast')`; **scene 1 becomes** `frame0` (`apiwrapper.image`, `provider: 'gemini'`, `image: from('character','sheet')`, `prompt: from('story','scenes.0.frame')`) → `scene1` (`apiwrapper.flow.image-to-video`, `image: from('frame0','image')`). Later scenes stay chained through `ffmpeg lastFrame` — the sheet anchors the opening frame, the chain carries the exact picture forward so the cut is seamless. (Re-editing every scene from the sheet would break the continuous-film cut and Gemini's route takes one image; this is the deliberate trade.)
- `flow.resolution?: '360p' | '720p'` passed when the model is not Veo. New const `OMNI_MODEL = 'Omni 1.1 Flash'` — named, not left empty, so a composer stuck on Veo still renders Omni; `withVideoHint` already adds "Animate this image into a video".
- `audio: 'mixed'`: keep Omni's own sound *and* a music bed — `clipAudio` (`ffmpeg extractAudio` of `stitch`) → `bed` (`apiwrapper.music`, `prompt: from('story','musicPrompt')`, `pro: false`) → `mix` (`ffmpeg mixAudio`, `files: list(clipAudio, bed)`, `volumes: '1, 0.3'`, `mixDuration: 'first'`) → `video` (`ffmpeg replaceAudio`, `list(stitch.file, mix.file)`). Film = `video.file`.
- `platforms?: SocialPlatform[]` on `reviewAndPublish`/`publishers`/`publishEdges` — default all four (nothing existing changes); the three templates here pass `['youtube']`, and `recommendedCredentials` drops the social ones for them.
- `idea.seriesMode` type gains `'arcs'`, `idea.arcLength`, `idea.direction`, `speech: 'silent'`.
- `compilation?: { arcLength: number }` → adds the branch in §4b.
- afterInstall lines explain the character sheet (where it lives, how to redraw it: tick Redesign once or change the Cast text), the arc rule, and the compilation.

### 4b. The 4-part compilation — a `when`-routed branch of the same workflow

The parts are published by four different runs, so the compilation needs the lab's own history. A tool reads that only through `ctx.performance` (ADR 0031), which today exposes each post's idea (`series`, `episode`) but not its file — so:

**`PostPerformance` gains `videoArtifactId` and `thumbnailArtifactId`** (`packages/tool-sdk/src/tool.ts:148`, filled in `apps/worker/src/performance-reader.ts` from `PublishedPost`; read-only, ADR 0031 amended in place).

**New tool `series.collect`** (`tools/series/src/collect.ts`, new package `@homelab/tool-series`, no pool, `idempotent: true`): inputs `series`, `arcLength` (default 4), `episode` (bind `from('story','episode')`), `platform` (default `youtube`), `credentialId` optional (the channel — restrict to posts on that account). Execute: `arc = ceil(episode / arcLength)`; `ctx.performance.posts({ series, platforms: [platform], limit: 100 })`; keep posts whose `idea.episode` is in this arc, status LIVE (the reader already filters REMOVED/HIDDEN), one per episode (newest). Output: `decision: 'COMPILE' | 'WAIT'` (COMPILE only when all `arcLength` parts are found and `episode` is the arc's last), `files: fileRef[]` in part order (the ffmpeg `files` list binds to it — same shape `fileReferenceList` accepts), `thumbnail: fileRef | null` (part 1's), `title` (`"<arcTitle> — <Series>, the full story"` using `arcTitle` bound from the idea; fallback to the series name and arc number), `description` (the four part titles with their YouTube links, one per line, then "Made with AI."), `tags`, `found`, `missing: number[]`. Never throws for a missing part — `WAIT` is the answer.

Why a decision output and not a second workflow: `WorkflowEdge.when` (`packages/shared/src/workflow.ts:114`) routes on *any* source's `decision` field and `validateGraph` checks the values against the tool's `outputSchema`, so `decision: z.enum(['COMPILE','WAIT'])` makes the branch checkable at save time; a node whose inbound edge is dead is SKIPPED and the run still completes (ADR 0019). One template, one install, no schedule to keep in step.

**Branch nodes**, all downstream of `publish` (edge `publish → collect`, so the fourth part is already recorded as a `PublishedPost` — the worker writes it after the publish job completes, ADR 0024): `collect` → `compile` (`ffmpeg`, `operation: 'padToLandscape'`, `files: from('collect','files')`, `filename: 'arc-<n>'`) → `arcPublish` (`youtube.publish`, `video: from('compile','file')`, `thumbnail: from('collect','thumbnail')`, `title/description/tags` from `collect`, `privacy: 'public'`, `syntheticMedia: true`, same `google-youtube` credential the part publisher uses — the operator picks one channel at install and both publishers share it). Edges: `collect → compile` and `compile → arcPublish` carry `when: ['COMPILE']`. No review node.

**New ffmpeg operation `padToLandscape`** (`tools/media/src/args.ts`, 1-50 inputs): concat demuxer over the inputs, then a filter graph per the standard blurred-background recipe — `split` → background `scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,boxblur=20:10` + foreground `scale=-2:1080` → `overlay=(W-w)/2:0`; audio concatenated as-is. Output 1920×1080 mp4, `-crf` from `crf`. A pure arg-builder test in `args.test.ts` asserts the filter string and input order, as the other operations do.

Pacing: the arc video is a second `youtube.publish` on the same account in one run; `pacePublishers` holds it under `labGapMinutes`/`maxPerDay` like any other, and the canvas shows the countdown. The daily cap (default 2) fits a part plus its compilation.

### 5. The three templates

Shared shape: `flow: { model: OMNI_MODEL, sceneCount: 3, sceneSeconds: 10, resolution: '720p' }`, `idea: { seriesMode: 'arcs', arcLength: 4, ... }`, `character`, `compilation: { arcLength: 4 }`, `learning: { niche, region, language }` (web-searched trends + the channel's own lessons in front of every episode), `platforms: ['youtube']`.

1. **`shiny-miniature-reel`** — "Shiny miniature reel, in four-part stories". Cast const `SHINY_CAST`: one original tiny girl (name it e.g. "Pip"), exact face/hair/proportions/base outfit, pearl-and-crystal accessories that may change, plus the visual style paragraph from the brief (macro, bokeh, warm cinematic light, no studio names). `direction: SHINY_DIRECTION` (the brief's core style + content mix + structure + camera + sound; "no dialogue, no text, original character"). `theme`: a first situation. `tone: 'curious'`, `audience`: general Reels viewers, `speech: 'silent'`, `audio: 'mixed'`, `series: 'Shiny Miniature'`, niche in English.
2. **`puppy-life-reel`** — "Puppy's day, in four-part stories". `PUPPY_CAST` (golden-brown puppy, fixed markings, tiny human proportions, no outfit that changes the silhouette; supporting animals allowed as extras), `PUPPY_DIRECTION` (story engines, first-second hooks, emotion rotation, food integration, village/farm settings, no dialogue). `tone: 'funny'`, `speech: 'silent'`, `audio: 'mixed'`, `series: 'Puppy Life'`.
3. **Sabzi** — edit `sabziSquadShort` and `sabziSquadLearning` in place: `SABZI_FLOW = { model: OMNI_MODEL, sceneCount: 3, sceneSeconds: 10, resolution: '720p' }`, `character: { series: 'Sabzi Squad', cast: SABZI_CAST }`, `seriesMode: 'arcs'`, `arcLength: 4`, `compilation`, `platforms: ['youtube']`; audio stays `'clips'` (the characters speak). Update the `SABZI_FLOW` comment and afterInstall. The plain and learning variants share the series, as today.

Register in `TEMPLATES`; bump `toHaveLength(17)` → 19 in `catalogue.test.ts`; add the new ids to the content-template lists so the YouTube-only shape is asserted (one part publisher with `when: ['APPROVED']`, one arc publisher behind `when: ['COMPILE']`, no Instagram/Facebook/TikTok nodes). The edge-clearing test runs on them for free. `docs/templates.md` table.

### 6. Trending ideas — daily research, stored, on the overview

**Tool `ideas.research`** (`tools/research/src/ideas.ts`, registered beside `trends.research`): inputs `niche` (textarea), `direction` (textarea, optional), `count` (3-20, default 10), `region`, `language`, `avoid` (optional), `model`, `credentialId`. `askAntigravity` with `webSearch: true` and a `system` prompt ("viral short-form creative director… research what is working this week for this niche, then invent original concepts; never copy a specific creator's video"). Output `ideas: [{ title, hook, story, emotion, food?, payoff, loop, videoPrompt }]`, `sourcesRead: string[]`, `researchedAt`. Parse with `extractJson`; reject fewer than 3. Pool `antigravity`, `idempotent: true`, timeout 10 min. Test against a captured reply fixture.

**Schema** (`db-migrate` skill): 
```prisma
model ContentIdea { id String @id @default(cuid()); nicheKey String; title String; hook String; story String; payload Json; status IdeaStatus @default(NEW); jobId String?; createdAt DateTime @default(now()); updatedAt DateTime @updatedAt
  @@index([nicheKey, status, createdAt(sort: Desc)]) @@map("content_idea") }
enum IdeaStatus { NEW SAVED DISMISSED }
```

**Settings** (`packages/shared/src/lab-settings.ts`): new section `ideas: { enabled: boolean, hourLocal: 0-23 (default 6), timeZone, niches: [{ key, label, niche, direction?, language?, region? }] }`. The three templates' afterInstall tell the operator to add their niche; the API seeds three default niches (shiny, puppy, sabzi) on first read so the panel has content on day one. Settings → Ideas UI: list of niches with add/edit/remove (model on `components/settings/publishing.tsx`).

**Worker**: `apps/worker/src/ideas-refresher.ts` — `scheduleIdeaResearch()` called from `stats.tick()`'s neighbour in `scheduler-loop.ts`: for each enabled niche, if no `ideas.research` Job with `input.nicheKey = key` was *created* in the last 24 h (last attempt, not success — the CLAUDE.md lesson) and local time ≥ `hourLocal`, create a QUEUED Job (priority 8) with `input: { nicheKey, niche, direction, count: 10, ... }` and publish `job.status`. `ideas-ingest.ts`: after completion in `processor.ts` (beside `isRevenueReport`), insert one `ContentIdea` per idea, skipping a title already present for that niche (case-insensitive) — never inside the completion write.

**API** `apps/api/src/ideas/` (module, controller, service; Zod in `packages/shared/src/ideas.ts`): `GET /ideas?niche&status&limit` (default `NEW|SAVED`, newest first, grouped counts), `POST /ideas/:id/status { status }`, `POST /ideas/research { nicheKey? }` → creates the Job(s) now (the "Research now" button), returns job ids. `@Internal()` not needed; the worker writes Prisma directly like revenue.

**Dashboard**: `api.ideas.*` in `lib/api.ts`; `TrendingIdeasCard` in `components/overview/trending-ideas.tsx` placed above `TrendingMusicCard`: niche tabs, rows with title · hook · emotion chip, expand for story/payoff/loop and a copy-prompt button, **Save** (star) / **Dismiss** (x) mutations invalidating `['ideas']`, a "Saved" filter, "read <relative> · job" header link and a "Research now" action. Hidden when there are no niches. Live update: add `ideas` to `keysToInvalidate` for `job.status` of `ideas.research`.

### 7. Docs

`docs/adr/0035-a-character-is-a-sheet-the-series-remembers.md` (why a sheet + Gemini edit, why chain not per-scene edit, why kept metadata, the redesign-hint change), `docs/adr/0036-an-arc-compiles-itself.md` (a `when`-routed branch on `series.collect`'s decision, why `ctx.performance` grew two artifact ids, why 16:9 with blurred panels, no review), `docs/tools/gateway.md` (character node), `docs/tools/series.md` (collect), `docs/tools/media.md` (`padToLandscape`), `docs/tools/research.md` (ideas.research), `docs/templates.md`, `docs/growth-loop.md` (ideas panel), `docs/README.md` index. CLAUDE.md: one rule paragraph each for the character sheet and the compilation branch, and a pinned-trap line that a 9:16 video under three minutes is a Short whatever its length.

## Implementation order

1. Spec file `docs/superpowers/specs/2026-09-19-character-reels-and-ideas-design.md` (this design), commit.
2. Idea node (§3) — TDD on `idea.test.ts`.
3. `apiwrapper.image` redesign (§2) → `apiwrapper.character` (§1), tests, register in `tools/gateway/src/index.ts` + `tool-registry`; `option-sets`/`manifest` tests still green.
4. `PostPerformance` artifact ids → `series.collect` tool (§4b) with tests on a fixture of posts (complete arc → COMPILE in order; a missing part → WAIT; an earlier arc's parts ignored) → `padToLandscape` arg builder (TDD in `args.test.ts`).
5. Template spine + three templates (§4-5); `catalogue.test.ts` green (count, validateGraph, edges clear, `when` values match the tools' output enums).
6. `ideas.research` tool (§6), migration, settings, worker refresher + ingest, API module, dashboard card + settings UI.
7. Docs (§7). `pnpm turbo build typecheck lint test`.

## Verification

- Unit: `pnpm turbo test` — idea arcs/silent/frame, character memory hit/miss/redesign, image redesign hint, template count/validate/edge-clearing, ideas parser fixture, ingest dedupe.
- Local stack: install `shiny-miniature-reel`, **Test** the `character` node alone (ADR 0017): a sheet artifact appears with `kept`; test it again → `reused: true`, no gateway job. Test `frame0` from the sheet: same character, new pose.
- Run one full episode of each template against the gateway (Omni, 10 s, 720p): the three clips are *clips* not stills, ~30 s total, the character matches the sheet in all three, audio has Omni's sound under the music bed, the review card shows one YouTube publisher, and `collect` ends `WAIT` with the compile branch SKIPPED and the run COMPLETED. Approve → a **private** upload first (change `privacy` on the node for the proving run), then flip to public.
- Arcs: run one series to part 4 (private uploads) and read each idea's `arcPosition`/`arcTitle`/recap; on part 4 `collect` answers `COMPILE` with four files in order, `compile` produces a 1920×1080 file of ~120 s with blurred panels (play it), `arcPublish` goes to the *same* channel and is paced behind the part. Part 5 opens a new situation with the cast unchanged.
- Also assert `docs/adr/0031`'s read-only promise still holds: `series.collect` writes nothing.
- Force a refusal path: hand-edit a frame prompt to something Flow refuses on image-to-video → `frame0` is reset with `redesign`, redrawn from the sheet with the reference hint, sheet untouched.
- Ideas: set `ideas.hourLocal` to now, watch the worker create three `ideas.research` Jobs, rows appear on the overview; Save/Dismiss persist across reload; second tick within 24 h creates no job; "Research now" does.
- `pnpm remote deploy` to nova, migrate, then the same session there (the CLAUDE.md rule: a feature is proved on the deployment).
