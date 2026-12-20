# Reel-to-Automation: replicate a reel's idea/style, review once, run autonomously

## Context

The operator wants to paste/share a reel (any language, any genre — anime,
romance, horror, cooking, story) and get back a new, original video that
replicates its *idea, theme, hook, pacing, music/graphic style, duration, and
speaking-character presence* — without looking stitched together like a
typical AI-slop short. After reviewing the first generated video once, they
want a single approve/reject decision: approve turns it into a fully
autonomous 3x/week automation (publishing straight to YouTube/Facebook,
no further review), reject discards everything. This is explicitly about
quality over mass output — the operator has paused the existing daily
automation pipeline to focus on this.

Two smaller, unrelated fixes ride along: Performance is buried on the
dashboard home screen and should be prominent, and TikTok Ads' video
composer tool is failing on a UI automation bug.

### What already exists (found during exploration)

- `tools/reels/src/import-url.ts` (`media.import-url`) downloads a pasted
  Instagram Reel URL via yt-dlp. `tools/reels/src/reel-inspire.ts`
  (`ideas.reel-inspire`) takes a frame-grid + optional audio/transcript and
  asks Antigravity for an **original** idea (title/hook/story/emotion/food/
  payoff/loop/videoPrompt, styleBrief, musicStyle, whyItWorks, speakerMode,
  suggestedSceneCount, captionsWanted). Wired end-to-end on web
  (`import-reel-dialog.tsx`) and mobile (`import-reel.tsx`, with share-sheet
  support via `pendingShareStore.ts`), landing in `apps/api/src/ideas/
  ideas.service.ts:importFromReel`, ingested as a `ContentIdea` (origin
  `reel-inspired`) by `apps/worker/src/ideas-ingest.ts`.
- A real whole-video Gemini read exists end-to-end
  (`tools/gateway/src/gemini.ts` → gateway `POST /gemini/v1/analyze` →
  `gateway/src/wrappers/gemini/main.py`) but is **never invoked** — the
  import graph hardcodes `gatewayCredentialId: value('')`
  (`ideas.service.ts:267`, confirmed by `ideas-import-reel.test.ts`).
- The 4-scene story pipeline (`packages/templates/src/catalogue.ts:148-220`,
  `topic-video-to-phone`) already does: idea → `ideas.package` (cast/place/
  beats) → character sheet → opening frame → scene-by-scene Flow
  image-to-video chained by last-frame continuity → ffmpeg stitch →
  `approval.request`. `topic-showcase-to-phone` (lines 228-260) is the
  no-continuity, four-different-subjects sibling format.
- `automate()` (`ideas.service.ts:419-452`) already builds a topic's graph,
  creates a `Workflow`, and creates a schedule (daily today) — this is the
  pattern the new automation reuses at a different cadence.
- Review is an engine state, not a blocking tool (ADR 0016/0019); a review
  with no outgoing edge completes the run immediately as `delivered: true`
  (`docs/approvals.md`). A topic that names a channel/Page posts straight
  through after the cut instead (`withPublishers`, 2026-10-07) — the
  mechanism the autonomous episodes reuse.
- Channels are credentials connected by signing into Settings → Gateway and
  picking **existing** YouTube channels / Facebook Pages
  (`docs/browser-publishing.md`). `POST :credentialId/channels/create`
  (`gateway.controller.ts:107`, `gateway.service.ts:307` `createChannel()`)
  is wired end-to-end to gateway routes `/youtube/v1/channels/create` and
  `/facebook/v1/pages/create` — but those gateway routes are stubs
  (501/502 today); nobody has mapped YouTube Studio's / Meta Business
  Suite's actual channel/Page creation screens with Playwright yet.
- `PublishedPost` / `PostMetricSnapshot` / `AccountMetricSnapshot`
  (`packages/db/prisma/schema.prisma`) already track every post's analytics
  regardless of origin; `ContentIdea.payload` (Json) is the natural place to
  stash the source reel reference.
- Dashboard home (`apps/dashboard/src/app/page.tsx`) only shows an Audience/
  Performance teaser when `connected.size > 0 && performance.data`, ~6
  sections down; `Performance` is 11th of 14 items in
  `components/sidebar.tsx`'s `NAV`.
- `apiwrapper.tiktok-ads.video` (`tools/gateway/src/tiktok-ads.ts`,
  `gateway/src/wrappers/tiktok_ads`) fails: `Locator.click` times out on the
  TikTok Ads prompt editor (`.tiptap.ProseMirror`) because an
  `ai-disclaimer` `KsModal` intercepts pointer events and is never dismissed
  first. (The `gateway:8000` DNS errors seen in the same failed run were
  just the local gateway container not running — not part of the bug.)
  Unrelated to the new feature (publish targets here are YouTube/Facebook
  only).

## Decisions made with the operator

- **Channel creation**: build real automated YouTube-channel / Facebook-Page
  creation — but as **Phase 2**, after the core feature, since it needs its
  own Playwright-discovery pass against Studio/Business Suite's real
  creation UI before it can be coded reliably. Phase 1 ships against
  channels already connected manually via Settings → Gateway.
- **Weekly cap**: 3 posts/week is **per automation** (each reel-born
  automation runs its own 3x/week schedule, independent of others).
- **Existing daily pipeline**: already paused by the operator; out of
  scope — this plan only adds the new feature, nothing touches existing
  topics.
- **Duration matching**: round to the nearest 10-second multiple (reuses the
  existing fixed-10s-scene renderer; a 47s reel → 50s/5 scenes). Exact
  variable-length matching was explicitly declined — it would touch the
  lab-wide Omni/Flow 10s-scene rule every other automation depends on.
- **Episode continuity vs variety**: depends on the seed reel's genre.
  Horror/mystery/story-driven → keep cast/world, new plot per episode
  (`story` format). Cooking/variety/showcase-style → a different subject
  every episode (`showcase` format). The reel analysis step classifies
  which, reusing the existing format split rather than inventing a third.
- **Approval flow**: one approve/reject decision on the *first* generated
  video, with the channel picker on that same card.
  - **Approve** → publishes that first video to the selected channels AND
    creates the recurring automation (3x/week, format from classification),
    wired to publish directly on every future episode — no review gate
    after this point.
  - **Reject** → the idea, video, and all artifacts are discarded outright;
    no automation, no retry, nothing kept.
- **TikTok Ads bug** and **Performance home-screen visibility** are
  confirmed, unrelated, bounded fixes — handled as separate small tasks
  after this spec, not part of the architectural core.

## Design

### 1. Richer reel analysis (`ideas.reel-inspire` extensions)

- Wire the real whole-video Gemini read: replace the hardcoded
  `gatewayCredentialId: value('')` in `ideas.service.ts`'s `importFromReel`
  graph with a bound `apiwrapper` gateway credential (same pattern every
  other gateway node uses), so `apiwrapper.gemini.analyze` is actually
  invoked with the downloaded video and a prompt asking for a structured
  read: spoken content, pacing/beat timing, visual/graphic style
  (captions, overlays, cuts), music description, and whether a person is
  on-screen speaking.
- Extend `reel-inspire`'s output schema with: `paceBeats` (a short list of
  timed beats, used to drive scene count/ordering), `graphicStyle` (caption/
  overlay style description, feeds `topic`-level `visual`/caption settings),
  `contentType: 'story' | 'showcase'` (the format classification), and
  `durationSeconds` rounded to the nearest 10s multiple (drives
  `suggestedSceneCount`). `speakerMode` already exists and is reused
  as-is to decide whether the generated video has an on-screen speaking
  character.
- No change to the "original, never copied" discipline already enforced by
  `SAFETY_RULE`/`ORIGINALITY_RULE`/`catalogue.test.ts` — new fields are
  analysis detail, not new copying surface.

### 2. One-off generation, reusing the existing pipeline

The existing `importFromReel` → `ideas.package` → character sheet → scene
chain → stitch flow is unchanged for generating the *first* video — it
already does last-frame continuity and the character-sheet discipline that
keeps output from looking stitched together. The only change: scene count
now comes from the reel analysis's rounded duration instead of a fixed
default, and `contentType` picks `topic-video-to-phone`'s continuity chain
(`story`) vs `topic-showcase-to-phone`'s independent-scenes chain
(`showcase`).

### 3. The approval card: approve/reject + channel picker

Extend the review node bound to a reel-inspired run's output with:
- A channel multi-select populated from connected `youtube-studio` /
  `facebook-studio` credentials (existing `GET :credentialId/channels`-style
  listing, surfaced the way `withPublishers` templates already consume
  channel selection).
- Approve and Reject as the two decisions (`ApprovalRequest.decision`,
  ADR 0019 routing already supports arbitrary decisions with `when`-gated
  edges).

On **Approve**:
1. Publish the already-generated video to every selected channel (reusing
   `youtube.publish`/`facebook.publish`/`facebook.post` as appropriate —
   same nodes existing templates call).
2. Create a new topic record seeded from this idea's `styleBrief`/cast/
   `contentType`, with a 3x/week schedule (reusing `automate()`'s
   workflow-build + schedule-create path, generalized to accept a
   non-daily cadence instead of `defaultTopicHour`'s daily default).
3. Build that topic's workflow with `withPublishers` bound to the same
   selected channels, so every future run posts directly after the cut —
   no `approval.request` node in the generated graph at all for episodes
   2+.
4. Store `sourceReelUrl` and the seed `styleBrief` on the topic (new
   `LabSetting.ideas`-keyed field, following the existing per-topic data
   shape) so Performance can show "inspired by: <url>" and future episode
   ideation can reference it as a persistent style example (same mechanism
   as today's `ideaExamples`).

On **Reject**: delete the `ContentIdea` row, its generated artifacts, and
the run — no automation record is created, nothing is retried. (Reuses the
existing job/run deletion helpers that detach-then-delete artifacts,
`apps/api/src/common/job-deletion.ts`.)

### 4. Ongoing weekly episodes

- **`story`-format automations**: each of the 3 weekly runs claims a new
  idea via `ideas.claimNext`-equivalent, but ideation is seeded by the
  original reel's style/cast as a persistent reference rather than fresh
  topic research — same cast and world, new plot each time. Reuses the
  character-sheet-is-remembered mechanism (`character:<series>` in
  `ctx.memory`) so the cast never redraws itself episode to episode.
- **`showcase`-format automations**: each of the 3 weekly runs picks a
  genuinely different subject in the same niche (reuses
  `topic-showcase-to-phone`'s independent-scene chain and Antigravity
  research per topic, scoped to the seed reel's niche).
- Both reuse the existing per-topic daily-job-gates-on-last-attempt and
  claim-based concurrency safety already in place for topics generally —
  no new concurrency mechanism needed, only the cadence (weekly, 3 slots)
  instead of daily.

### 5. Analytics

No schema change to `PublishedPost`/`PostMetricSnapshot` — those already
track every post regardless of origin. The only addition is the
`sourceReelUrl`/style-brief metadata stored on the topic (step 3.4), surfaced
in the Performance UI next to posts that came from a reel-born automation.

## Deferred (own future spec, not built now)

- **Phase 2 — real channel/Page creation**: implement the gateway's
  `/youtube/v1/channels/create` and `/facebook/v1/pages/create` for real,
  which requires a Playwright-discovery pass against the actual Studio/
  Business Suite creation screens before any code is written. The endpoint
  plumbing already exists end-to-end and needs no lab-side changes — only
  the gateway-side browser automation.

## Separate bounded fixes (after this spec, not part of it)

- **TikTok Ads composer bug**: `gateway/src/wrappers/tiktok_ads` must
  dismiss the `ai-disclaimer` `KsModal` before clicking into
  `.tiptap.ProseMirror`, so the locator-click retries stop timing out.
- **Performance home-screen visibility**: promote the Performance summary
  on `apps/dashboard/src/app/page.tsx` out of its conditional, buried
  position into an always-visible, prominent card near the top of Overview;
  move `Performance` up in `components/sidebar.tsx`'s `NAV` order.

## Verification

- `pnpm turbo build typecheck lint test` scoped to touched packages only
  (`tools/reels`, `apps/api` ideas module, `packages/templates`,
  `apps/worker`, `apps/dashboard` ideas/approvals components, `packages/db`
  for any new field) — never the unfiltered monorepo command.
- Local gateway up (`pnpm gateway:up`), test the end-to-end reel import →
  analysis → generation → approval-card flow using the
  `account-c@example.com` Firefox profile the operator provided for
  local sign-in testing.
- Share a real reel (one story-driven e.g. horror/mystery, one
  showcase-driven e.g. cooking) and confirm: duration rounds to nearest 10s,
  `contentType` classification matches the genre, speaker presence matches
  the source, the approval card shows channel picker + approve/reject.
- Approve one: confirm it publishes to the selected channel(s) and that a
  new topic + 3x/week schedule is created with no review node in its
  generated graph. Reject one: confirm the idea, artifacts, and run are
  fully gone and nothing was scheduled.
- `pnpm remote deploy` then a real session on nova before calling this
  done, per the project's own standing rule — unit tests don't prove a
  driven-browser feature works.
