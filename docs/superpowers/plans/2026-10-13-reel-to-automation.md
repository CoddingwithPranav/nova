# Reel-to-Automation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn a pasted/shared reel into one generated, reviewed video with a
single approve/reject decision — approve publishes it and spins up a fully
autonomous 3×/week automation on the same channels; reject discards
everything.

**Architecture:** `importFromReel`'s existing ad-hoc workflow
(download → frames/audio → transcript → `ideas.reel-inspire`) grows a second
half that generates the actual video using the same story/showcase node
chain topics already use, ending in a channel-aware review node
(`reel-review`) instead of the plain terminal review. A worker-side
completion listener (sibling to the existing `ingestReelInspireOutput`)
watches that node's decision: `APPROVED` queues the publish jobs and calls a
new `@Internal()` API route that creates a recurring topic + three weekly
schedules bound to the chosen channels; `REJECTED` discards the idea, run and
artifacts outright. No new workflow-engine primitives — every piece reuses
an existing mechanism (`when`-gated edges, `@Internal()` routes, bare Job
creation, `WorkflowSchedule` rows).

**Tech Stack:** TypeScript, NestJS (apps/api), the worker's own job loop
(apps/worker), Zod schemas in packages/shared, Prisma (packages/db, no schema
changes needed), React/Next.js (apps/dashboard), Expo (apps/mobile), Vitest.

**Spec:** `docs/superpowers/specs/2026-10-13-reel-to-automation-design.md`

## Global Constraints

- Scope changes to the packages actually touched when building/testing —
  never run an unfiltered `pnpm turbo build/test/typecheck` (project rule,
  `docs/superpowers/plans` conventions and `CLAUDE.md`).
- A tool's input schema may only use `credential()` for a secret, never a
  binding; never put a secret in output.
- Every outbound request from a tool goes through `ctx.http`; a tool must
  not depend on `db`/`queue`/`storage` — only on `tool-sdk`, `shared`, and
  provider packages.
- `z.union([z.literal(...)])` for a fixed small numeric/string set emits a
  real `enum`; prefer it over `z.enum` of mixed types when the form renderer
  needs a real dropdown.
- A `.default()` on a field a capability/format gate reads defeats the gate
  — default in `execute`, not on the schema, when the value must be
  distinguishable from "untouched."
- Weekly cadence is **not** a single `WorkflowSchedule` kind: `WEEKLY` fires
  once on one `weekday`. Three weekly runs means three `WorkflowSchedule`
  rows on the same `workflowId`.
- The worker has no API key; anything it must ask the API to do goes through
  a route marked `@Internal()` (`apps/api/src/auth/internal-token.ts`),
  called with `Authorization: Bearer ${INTERNAL_API_TOKEN}`.

## Review Focus

- **A reel the chosen topic key doesn't exist for** — `importFromReel`
  already throws `NotFoundException` on an unknown `nicheKey`; the new video
  half must not bypass that check on a retry.
- **A reel whose duration ffmpeg couldn't measure** (`extractAudio`'s
  `durationSeconds` absent on a silent or corrupt clip) — the scene-count
  rounding must fall back to the model's own `suggestedSceneCount` rather
  than crash on `null`.
- **A reel classified `contentType` the model left blank or invalid** — must
  default to `'story'` rather than let an empty string reach
  `TOPIC_TEMPLATE_BY_FORMAT` and throw.
- **An operator who approves with no channel selected** — `comment` parsed
  as `{channels:{}}`; must publish to nothing and still create the
  automation with `withPublishers` correctly producing no publish nodes
  (the existing `if (!targets.youtubeChannel && !targets.facebookPage) return graph;`
  guard already does this — verify the new call path hits it, don't
  re-implement it).
- **A malformed or missing `comment` on approval** (an old client, a
  hand-typed decision) — the worker listener must treat unparsable JSON as
  "no channels chosen," never crash the completion handler and strand the
  run.

---

### Task 1: Source reel duration from ffmpeg's own measurement, not `media.import-url`

**Files:**
- Modify: `apps/api/src/ideas/ideas.service.ts` (`importFromReel`, the
  `inspire` node's `inputs.durationSeconds`, currently
  `from('import', 'durationSeconds')` at the line matching
  `ideas-import-reel.test.ts:51`'s assertion)
- Modify: `apps/api/src/ideas/ideas-import-reel.test.ts`

**Interfaces:**
- Consumes: the `audio` node's existing output shape
  `{ file: FileRef, format: string, durationSeconds: number }` (confirmed
  live against a real reel: `ffmpeg extractAudio` returned
  `durationSeconds: 25.06` while `media.import-url` returned
  `durationSeconds: null` for the same clip).
- Produces: `inspire` node's `durationSeconds` input now reads
  `from('audio', 'durationSeconds')`.

- [ ] **Step 1: Write the failing test**

Add to `ideas-import-reel.test.ts`, replacing the existing assertion on
`durationSeconds` (currently asserts a binding from `'import'`):

```ts
expect(inspire.inputs['durationSeconds']).toEqual({ kind: 'binding', fromNode: 'audio', path: 'durationSeconds' });
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `pnpm --filter @homelab/api test -- ideas-import-reel`
Expected: FAIL — current code still binds from `'import'`.

- [ ] **Step 3: Fix the binding**

In `importFromReel`'s graph, change the `inspire` node's
`durationSeconds` input from `from('import', 'durationSeconds')` to
`from('audio', 'durationSeconds')`.

- [ ] **Step 4: Run it to confirm it passes**

Run: `pnpm --filter @homelab/api test -- ideas-import-reel`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/ideas/ideas.service.ts apps/api/src/ideas/ideas-import-reel.test.ts
git commit -m "Ideas: read a reel's duration from ffmpeg, not media.import-url"
```

---

### Task 2: Classify a reel as `story` or `showcase` in `ideas.reel-inspire`

**Files:**
- Modify: `tools/reels/src/reel-inspire.ts`
- Modify: `tools/reels/src/reel-inspire.test.ts`

**Interfaces:**
- Produces: `ReelInspiration.contentType: 'story' | 'showcase'` and
  `ReelInspiration.graphicStyle: string` (captions/overlay style — e.g.
  "bold centered captions on every beat" or "no on-screen text"), added
  beside the existing `suggestedSceneCount`/`speakerMode`/`captionsWanted`
  fields. `contentType` is consumed by Task 4/5/6; `graphicStyle` has no
  consumer yet — it is captured now because the analysis call already
  reads the clip for this, and stored on the idea's `payload` for a future
  caption-styling task, never invented without the model being asked for
  it. The spec's `paceBeats` field is deliberately **not** added: nothing
  consumes a structured beat list — `suggestedSceneCount` plus the
  duration fix in Task 1 already drive scene count, and `styleBrief`/
  `whyItWorks` already carry pacing qualitatively. Adding it would be a
  field with no reader.

- [ ] **Step 1: Write the failing test** (in `reel-inspire.test.ts`, following
  the existing `parseRaw` test pattern in that file)

```ts
describe('contentType', () => {
  it('reads story for a continuing-cast reply', () => {
    const reply = JSON.stringify({
      title: 't', hook: 'h', videoPrompt: 'v', confidence: 'high',
      contentType: 'story',
    });
    expect(parseRaw(reply)?.contentType).toBe('story');
  });

  it('defaults to story when the model leaves it blank or invalid', () => {
    const reply = JSON.stringify({ title: 't', hook: 'h', videoPrompt: 'v', confidence: 'high' });
    expect(parseRaw(reply)?.contentType).toBe('story');
    const bad = JSON.stringify({ title: 't', hook: 'h', videoPrompt: 'v', confidence: 'high', contentType: 'nonsense' });
    expect(parseRaw(bad)?.contentType).toBe('story');
  });

  it('reads showcase for a different-subject-per-scene reply', () => {
    const reply = JSON.stringify({
      title: 't', hook: 'h', videoPrompt: 'v', confidence: 'high',
      contentType: 'showcase',
    });
    expect(parseRaw(reply)?.contentType).toBe('showcase');
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `pnpm --filter @homelab/tool-reels test -- reel-inspire`
Expected: FAIL — `contentType` is `undefined`, not on `RawIdea` at all yet.

- [ ] **Step 3: Implement**

In `reel-inspire.ts`:
- Add `contentType: 'story' | 'showcase';` to the `RawIdea` interface
  (near `speakerMode`/`captionsWanted`).
- Add a helper beside `speakerModeOf`:

```ts
function contentTypeOf(value: unknown): 'story' | 'showcase' {
  const kind = text(value).toLowerCase();
  return kind === 'showcase' ? 'showcase' : 'story';
}
```

- In `parseRaw`, add `contentType: contentTypeOf(json['contentType']),` to
  the returned object.
- Add `contentType: z.enum(['story', 'showcase']),` and
  `graphicStyle: z.string(),` to `outputSchema` (beside `speakerMode`), and
  `contentType: raw.contentType, graphicStyle: raw.graphicStyle,` to the
  `toolResult(...)` object built in `inspire()`. Mirror `graphicStyle`
  into `RawIdea`, `parseRaw` (`graphicStyle: text(json['graphicStyle']).slice(0, 200)`),
  and `JSON_SCHEMA`'s `properties`, the same way `musicStyle` is handled.
- In `inspirePrompt`, extend the structure-reading instruction (the
  paragraph starting `'Look at the attached grid, reading it left to right'`)
  to also ask whether the clip reads as **one continuing subject/cast**
  (→ `story`) or **a different subject each beat** (→ `showcase` — a
  cooking/variety/different-object-per-cut clip), and add
  `"contentType": "story"|"showcase"` to the JSON answer shape described at
  the end of the prompt and to `JSON_SCHEMA`'s `properties`.

- [ ] **Step 4: Run to confirm it passes**

Run: `pnpm --filter @homelab/tool-reels test -- reel-inspire`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
pnpm --filter @homelab/tool-reels typecheck
git add tools/reels/src/reel-inspire.ts tools/reels/src/reel-inspire.test.ts
git commit -m "ideas.reel-inspire: classify a reel as story or showcase"
```

---

### Task 3: Bind a real gateway credential for the optional whole-video Gemini read

**Files:**
- Modify: `apps/api/src/ideas/ideas.service.ts` (`importFromReel`)
- Modify: `apps/api/src/ideas/ideas-import-reel.test.ts`

**Interfaces:**
- Consumes: `this.prisma.client.credential.findMany({ where: { type: 'api-wrapper' } })`
  — the same `Credential` row shape `accountsByType` (line ~577) already
  reads.
- Produces: `inspire` node's `gatewayCredentialId` input becomes a literal
  value (an id string) instead of `value('')`, when at least one
  `api-wrapper` credential exists; stays `value('')` when none does (the
  tool already treats that as "skip the whole-video read," per
  `geminiVideoReadOf`'s `if (!videoArtifactId || !input.gatewayCredentialId) return null;`).

- [ ] **Step 1: Write the failing test**

Add to `ideas-import-reel.test.ts`'s `setup()`, a `prisma` mock returning one
`api-wrapper` credential, and a new test:

```ts
function setup(niches: Array<{ key: string }>, credentials: Array<{ id: string; type: string }> = []) {
  // ...existing settings/workflows setup...
  const prisma = { client: { credential: { findMany: vi.fn(async () => credentials) } } };
  const service = new IdeasService(prisma as never, {} as never, settings as never, {} as never, workflows as never, {} as never, {} as never);
  return { service, workflows, settings };
}

it('binds a connected gateway account for the optional whole-video read', async () => {
  const { service } = setup([{ key: 'shiny' }], [{ id: 'cred-1', type: 'api-wrapper' }]);
  const result = await service.importFromReel('shiny', 'https://instagram.com/reel/abc', 'op');
  // ...fetch workflows.create.mock.calls[0] graph, same as the existing test...
  const inspire = graph.nodes.find((n) => n.id === 'inspire')!;
  expect(inspire.inputs['gatewayCredentialId']).toEqual({ kind: 'literal', value: 'cred-1' });
});

it('leaves it unbound when no gateway account is connected', async () => {
  const { service } = setup([{ key: 'shiny' }], []);
  const result = await service.importFromReel('shiny', 'https://instagram.com/reel/abc', 'op');
  const inspire = graph.nodes.find((n) => n.id === 'inspire')!;
  expect(inspire.inputs['gatewayCredentialId']).toEqual({ kind: 'literal', value: '' });
});
```

(Match the exact graph-extraction lines already used in the existing
passing test in this file — don't duplicate that boilerplate, factor it into
a small local helper if it's repeated three times.)

- [ ] **Step 2: Run to confirm it fails**

Run: `pnpm --filter @homelab/api test -- ideas-import-reel`
Expected: FAIL — `importFromReel` doesn't read `credential` yet, and the
constructor-injected `prisma` mock isn't read.

- [ ] **Step 3: Implement**

In `importFromReel`, before building the graph, add:

```ts
const gatewayCredential = await this.prisma.client.credential.findFirst({ where: { type: 'api-wrapper' }, select: { id: true } });
```

and change the `inspire` node's `gatewayCredentialId` input to
`value(gatewayCredential?.id ?? '')`.

- [ ] **Step 4: Run to confirm it passes**

Run: `pnpm --filter @homelab/api test -- ideas-import-reel`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/ideas/ideas.service.ts apps/api/src/ideas/ideas-import-reel.test.ts
git commit -m "Ideas: bind a real gateway account for the reel's whole-video read"
```

---

### Task 4: Factor the per-format shot chain out of `topicGraph`, parameterized by idea source

**Files:**
- Modify: `packages/templates/src/catalogue.ts`
- Modify (or create): `packages/templates/src/catalogue.test.ts`

**Interfaces:**
- Produces:
  `export function shotChainNodes(format: IdeaNiche['format'], ideaNodeId: string): { nodes: TemplateNode[]; edges: Array<{ source: string; target: string }> }`
  — the `package`/`character`/`frame0`/`sceneN`/`stitch` nodes and their
  edges, with every binding that currently reads
  `from(TOPIC_VIDEO_NEXT_NODE, '<field>')` rewritten to
  `from(ideaNodeId, '<field>')`.
- Consumed by: `topicGraph` (passing `TOPIC_VIDEO_NEXT_NODE` as
  `ideaNodeId`, so its existing behaviour and existing tests are unchanged)
  and by Task 5's `reelVideoGraph`.

This is a refactor, not a behaviour change for `topicGraph` — existing tests
for `topic-video-to-phone`/`topic-showcase-to-phone` must still pass
unmodified.

- [ ] **Step 1: Read the current file completely**

Read `packages/templates/src/catalogue.ts` lines 1–260 in full (the module
constants `packageNode`, `topicNodes`, `clip`, `scenePrompt`, `SCENE_NUMBERS`,
`numbered`, through `topicVideoToPhone` and `topicShowcaseToPhone`) before
touching anything — the exact binding list on `packageNode` and the exact
scene-chain construction in `topicVideoToPhone` must be preserved verbatim,
just re-parameterized.

- [ ] **Step 2: Write the characterizing test first**

Before refactoring, add (or confirm there already exists) a test asserting
`template('topic-video-to-phone').graph` has the exact node id list
`['gateway', 'next', 'package', 'character', 'frame0', 'scene1', 'frame1', 'scene2', 'frame2', 'scene3', 'frame3', 'scene4', 'stitch', 'review']`
and that `package`'s `title` input is
`{ kind: 'binding', fromNode: 'next', path: 'title' }`. Run it now and
confirm it **passes** against the current, unrefactored code — this is the
safety net for the refactor.

- [ ] **Step 3: Extract `shotChainNodes`**

Replace the hardcoded `TOPIC_VIDEO_NEXT_NODE` references inside
`packageNode`'s `inputs` and inside `topicVideoToPhone`/`topicShowcaseToPhone`'s
node/edge construction with a parameter. Concretely: turn `packageNode`,
the `character`/`frame0`/`sceneN` node list, and `topicNodes.stitch` into a
function:

```ts
export function shotChainNodes(format: IdeaNiche['format'], ideaNodeId: string): { nodes: TemplateNode[]; edges: Array<{ source: string; target: string }> } {
  const idea = (field: string) => from(ideaNodeId, field);
  const packageNode: TemplateNode = {
    id: 'package',
    toolId: IDEAS_PACKAGE_TOOL_ID,
    label: 'Scenes and post',
    inputs: {
      title: idea('title'),
      videoPrompt: idea('videoPrompt'),
      hook: idea('hook'),
      story: idea('story'),
      topicLabel: idea('topicLabel'),
      format: idea('format'),
      originality: idea('originality'),
      language: idea('language'),
      direction: idea('direction'),
      stills: idea('stills'),
      narrator: idea('narrator'),
      visual: idea('visual'),
      particles: idea('particles'),
      sceneSeconds: value(TOPIC_SCENE_SECONDS),
      sceneCount: value(TOPIC_SCENES),
    },
  };
  if (format === 'story') {
    return {
      nodes: [
        packageNode,
        { id: 'character', toolId: 'apiwrapper.character', label: 'Character sheet', inputs: { series: idea('topicKey'), name: idea('topicLabel'), cast: from('package', 'cast') } },
        { id: 'frame0', toolId: 'apiwrapper.image', label: 'Opening frame, from the sheet', inputs: { provider: value('gemini'), image: from('character', 'sheet'), prompt: from('package', 'firstFrame') } },
        { id: 'scene1', toolId: 'apiwrapper.flow.image-to-video', label: 'Scene 1, from the opening frame', inputs: { image: from('frame0', 'image'), prompt: scenePrompt(1), ...clip } },
        ...SCENE_NUMBERS.slice(1).flatMap((n): TemplateNode[] => [
          { id: `frame${n - 1}`, toolId: 'ffmpeg', label: `Last frame of scene ${n - 1}`, inputs: { operation: value('lastFrame'), files: list(from(`scene${n - 1}`, 'video')), filename: value(`scene${n - 1}-last-frame`), format: value('jpg') } },
          { id: `scene${n}`, toolId: 'apiwrapper.flow.image-to-video', label: `Scene ${n}, from its last frame`, inputs: { image: from(`frame${n - 1}`, 'file'), prompt: scenePrompt(n), ...clip } },
        ]),
        { id: 'stitch', toolId: 'ffmpeg', label: 'Stitch the scenes', inputs: { operation: value('concat'), files: list(...SCENE_NUMBERS.map((n) => from(`scene${n}`, 'video'))), trimHeadSeconds: value(TOPIC_TRIM_HEAD_SECONDS), trimTailSeconds: value(TOPIC_TRIM_TAIL_SECONDS), filename: value('topic-video'), format: value('mp4') } },
      ],
      edges: [
        { source: 'package', target: 'character' },
        { source: 'character', target: 'frame0' },
        { source: 'frame0', target: 'scene1' },
        ...SCENE_NUMBERS.slice(1).flatMap((n) => [{ source: `scene${n - 1}`, target: `frame${n - 1}` }, { source: `frame${n - 1}`, target: `scene${n}` }]),
        ...SCENE_NUMBERS.map((n) => ({ source: `scene${n}`, target: 'stitch' })),
      ],
    };
  }
  // showcase
  return {
    nodes: [
      packageNode,
      ...SCENE_NUMBERS.map((n) => ({ id: `scene${n}`, toolId: 'apiwrapper.flow.text-to-video', label: n === 1 ? 'Scene 1' : `Scene ${n}, another variation`, inputs: { prompt: scenePrompt(n), ...clip } })),
      { id: 'stitch', toolId: 'ffmpeg', label: 'Stitch the scenes', inputs: { operation: value('concat'), files: list(...SCENE_NUMBERS.map((n) => from(`scene${n}`, 'video'))), trimHeadSeconds: value(TOPIC_TRIM_HEAD_SECONDS), trimTailSeconds: value(TOPIC_TRIM_TAIL_SECONDS), filename: value('topic-video'), format: value('mp4') } },
    ],
    edges: [
      ...SCENE_NUMBERS.map((n) => ({ source: 'package', target: `scene${n}` })),
      ...SCENE_NUMBERS.map((n) => ({ source: `scene${n}`, target: 'stitch' })),
    ],
  };
}
```

Then rewrite `topicVideoToPhone`/`topicShowcaseToPhone` (or, better, the
shared body `topicGraph` builds from) to call
`shotChainNodes(format, TOPIC_VIDEO_NEXT_NODE)` and splice its `nodes`/`edges`
in alongside `topicNodes.gateway`, `topicNodes.next`, and `topicNodes.review`
— reproducing exactly what the two template definitions build today.

- [ ] **Step 4: Run the characterizing test**

Run: `pnpm --filter @homelab/templates test -- catalogue`
Expected: PASS, unchanged — proves the refactor didn't move anything for
the existing templates.

- [ ] **Step 5: Export `shotChainNodes` and `clip`/`scenePrompt`/`SCENE_NUMBERS` if not already module-exported, from `packages/templates/src/index.ts`**

- [ ] **Step 6: Typecheck and commit**

```bash
pnpm --filter @homelab/templates typecheck
pnpm --filter @homelab/templates test
git add packages/templates/src/catalogue.ts packages/templates/src/catalogue.test.ts packages/templates/src/index.ts
git commit -m "templates: factor the shot chain out of topicGraph, by idea source node"
```

---

### Task 5: Extend `importFromReel`'s graph to generate the video and end on a channel-aware review

**Files:**
- Modify: `apps/api/src/ideas/ideas.service.ts` (`importFromReel`)
- Modify: `apps/api/src/ideas/ideas-import-reel.test.ts`

**Interfaces:**
- Consumes: `shotChainNodes` from Task 4 (`@homelab/templates`); `inspire`
  node's new `contentType` output (Task 2).
- Produces: the workflow graph now has nodes
  `import, frames, audio, transcript, inspire, <shotChainNodes(format, 'inspire') nodes>, reel-review`;
  `reel-review` is an `approval.request` node, terminal (no outgoing edge —
  `delivered: true` per ADR 0016/0019, same as every other topic review).

- [ ] **Step 1: Write the failing test**

Add to `ideas-import-reel.test.ts`:

```ts
it('generates the video and ends on a channel-aware review, never a plain terminal review', async () => {
  const { service } = setup([{ key: 'shiny' }]);
  await service.importFromReel('shiny', 'https://instagram.com/reel/abc', 'op');
  const graph = /* same extraction as the existing test */;
  const ids = graph.nodes.map((n) => n.id);
  expect(ids).toContain('package');
  expect(ids).toContain('stitch');
  const review = graph.nodes.find((n) => n.id === 'reel-review')!;
  expect(review.toolId).toBe('approval.request');
  expect(review.inputs['context']).toEqual({ kind: 'literal', value: { kind: 'reel-approval', sourceUrl: 'https://instagram.com/reel/abc' } });
  expect(graph.edges.some((e) => e.target === 'reel-review' && e.source === 'stitch')).toBe(true);
  // No node has an outgoing edge from reel-review.
  expect(graph.edges.some((e) => e.source === 'reel-review')).toBe(false);
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `pnpm --filter @homelab/api test -- ideas-import-reel`
Expected: FAIL — the graph still ends at `inspire`.

- [ ] **Step 3: Implement**

In `importFromReel`, after building the existing five-node analysis chain,
append:

```ts
const shots = shotChainNodes(/* resolved format */ 'story', 'inspire');
```

Resolve format defensively — the `inspire` job hasn't run yet when the
graph is built, so `format` **cannot** be read from its output at
graph-build time; `shotChainNodes` must be called once the graph already
knows `package`'s `format` input binds `from('inspire', 'contentType')`
(Task 4's `idea('format')` already does this — the *template* doesn't need
to know the format ahead of time for binding purposes, only
`apiwrapper.character`/`frame0`/`scene*` node *shape* differs between story
and showcase). Since the shape (story's character-sheet chain vs showcase's
independent scenes) genuinely differs per format and the format isn't known
until `inspire` runs, **default to the `story` shape** for `importFromReel`
(same default `contentTypeOf` already applies) — a showcase-classified reel
still produces a valid video, just without the character-sheet continuity a
showcase wouldn't use anyway downstream in Task 6's automation (which reads
`contentType` again at automation-creation time, where it finally is
known, to pick the *automation's* template). Document this default
explicitly in a comment at the call site.

Add the nodes/edges:

```ts
nodes: laidOut([
  /* existing 5 nodes */,
  { id: 'gateway', toolId: 'apiwrapper.health', label: 'Is Flow ready?', inputs: { require: value(['flow']) } },
  ...shots.nodes,
  {
    id: 'reel-review',
    toolId: 'approval.request',
    label: 'Review the generated video',
    inputs: {
      provider: value('mobile'),
      category: value('Reel import'),
      title: from('inspire', 'title'),
      instructions: value('Watch it. Approve to publish it now and turn this into an automation; Reject to discard everything.'),
      uploadKit: from('package', 'kit'),
      context: value({ kind: 'reel-approval', sourceUrl: url }),
      timeoutHours: value(0),
    },
  },
]),
edges: [
  /* existing 7 edges */,
  { source: 'inspire', target: 'gateway' },
  { source: 'gateway', target: 'package' },
  ...shots.edges.map((e) => ({ id: `s-${e.source}-${e.target}`, ...e })),
  { source: 'stitch', target: 'reel-review' },
].map((e, i) => ({ id: e.id ?? `e${i + 1}`, ...e })),
```

- [ ] **Step 4: Run to confirm it passes**

Run: `pnpm --filter @homelab/api test -- ideas-import-reel`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
pnpm --filter @homelab/api typecheck
git add apps/api/src/ideas/ideas.service.ts apps/api/src/ideas/ideas-import-reel.test.ts
git commit -m "Ideas: importFromReel now generates the video and ends on a channel-aware review"
```

---

### Task 6: `IdeasService.automateFromReel` / `discardReelIdea`, and the `@Internal()` routes

**Files:**
- Modify: `apps/api/src/ideas/ideas.service.ts`
- Modify: `apps/api/src/ideas/ideas.controller.ts`
- Create: `apps/api/src/ideas/ideas-reel-decision.test.ts`

**Interfaces:**
- Produces:
  `async automateFromReel(ideaId: string, channels: { youtubeChannel?: string; facebookPage?: string }, actor: string | null): Promise<{ workflowId: string; scheduleIds: string[] }>`
  and
  `async discardReelIdea(ideaId: string): Promise<void>`.
- Consumes: `ContentIdea` (by id, `jobId` field already on the model — no
  migration needed), `this.publishRouteFor`, `topicGraph`, `withSoleAccounts`,
  `this.workflows.create`, `this.schedules.create` (all already present on
  the class from Task-unrelated existing code).
- Routes: `POST internal/ideas/reel/:ideaId/approve` body
  `{ channels: { youtubeChannel?: string; facebookPage?: string } }`;
  `POST internal/ideas/reel/:ideaId/reject` no body. Both `@Internal()`.

- [ ] **Step 1: Write the failing test**

```ts
// apps/api/src/ideas/ideas-reel-decision.test.ts
import { describe, expect, it, vi } from 'vitest';
import { IdeasService } from './ideas.service.js';

function setup(idea: { id: string; nicheKey: string; payload: Record<string, unknown> } | null) {
  const prisma = {
    client: {
      contentIdea: { findUnique: vi.fn(async () => idea), delete: vi.fn(async () => undefined) },
      credential: { findMany: vi.fn(async () => []) },
    },
  };
  const settings = { get: vi.fn(async () => ({ ideas: { timeZone: 'Asia/Kolkata', niches: [] } })), update: vi.fn(async () => undefined) };
  const workflows = { create: vi.fn(async (input: unknown) => ({ id: 'wf-auto', ...(input as object) })) };
  const schedules = { create: vi.fn(async (_wfId: string, input: unknown) => ({ id: `sch-${(input as { weekday: number }).weekday}`, ...(input as object) })) };
  const service = new IdeasService(prisma as never, {} as never, settings as never, {} as never, workflows as never, schedules as never, {} as never);
  return { service, workflows, schedules, settings };
}

describe('automateFromReel', () => {
  it('creates a topic and three weekly schedules on the chosen channels', async () => {
    const { service, workflows, schedules, settings } = setup({
      id: 'idea-1', nicheKey: 'reel-test',
      payload: { styleBrief: 'festive · upbeat', contentType: 'story', sourceUrl: 'https://instagram.com/reel/abc' },
    });
    const result = await service.automateFromReel('idea-1', { youtubeChannel: 'yt-cred' }, 'op');
    expect(workflows.create).toHaveBeenCalledTimes(1);
    expect(schedules.create).toHaveBeenCalledTimes(3);
    const weekdays = schedules.create.mock.calls.map(([, input]) => (input as { weekday: number }).weekday);
    expect(new Set(weekdays).size).toBe(3);
    expect(result.scheduleIds).toHaveLength(3);
    expect(settings.update).toHaveBeenCalled();
  });

  it('refuses an unknown idea rather than silently creating a topic', async () => {
    const { service } = setup(null);
    await expect(service.automateFromReel('missing', {}, 'op')).rejects.toThrow('missing');
  });
});

describe('discardReelIdea', () => {
  it('deletes the idea outright, no tombstone', async () => {
    const { service } = setup({ id: 'idea-1', nicheKey: 'reel-test', payload: {} });
    await service.discardReelIdea('idea-1');
    // asserted via the prisma mock's delete having been called — wire the
    // mock in `setup` to expose it for this assertion.
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `pnpm --filter @homelab/api test -- ideas-reel-decision`
Expected: FAIL — neither method exists yet.

- [ ] **Step 3: Implement `automateFromReel`**

```ts
async automateFromReel(
  ideaId: string,
  channels: { youtubeChannel?: string; facebookPage?: string },
  actor: string | null,
): Promise<{ workflowId: string; scheduleIds: string[] }> {
  const idea = await this.prisma.client.contentIdea.findUnique({ where: { id: ideaId } });
  if (!idea) throw new NotFoundException(`No idea "${ideaId}"`);

  const payload = idea.payload as { styleBrief?: string; contentType?: 'story' | 'showcase'; sourceUrl?: string };
  const format = payload.contentType === 'showcase' ? 'showcase' : 'story';
  const key = `reel-${idea.id}`;
  // No `sourceReelUrl` field on IdeaNiche — rather than a schema change for
  // one attribution string, it rides in `niche` itself, which Performance
  // and the Ideas page already render as the topic's own description.
  const niche = [payload.styleBrief, payload.sourceUrl ? `Inspired by ${payload.sourceUrl}` : null].filter(Boolean).join(' — ');

  const { graph: built } = topicGraph(format, key, { youtubeChannel: channels.youtubeChannel, facebookPage: channels.facebookPage }, await this.publishRouteFor(channels));
  const graph = withSoleAccounts(built, await this.accountsByType());
  const workflow = await this.workflows.create(
    { name: `Reel automation — ${idea.nicheKey} · ${idea.id.slice(0, 8)}`, description: payload.styleBrief ?? '', graph },
    actor ?? undefined,
  );

  const section = (await this.settings.get()).ideas;
  const scheduleIds = await Promise.all(
    [1, 3, 5].map((weekday) =>
      this.schedules
        .create(workflow.id, {
          name: `3x/week · ${idea.nicheKey}`,
          nodeId: null,
          kind: 'WEEKLY',
          weekday,
          hour: 8,
          minute: 0,
          timezone: section.timeZone,
          priority: 5,
          catchUp: false,
          enabled: true,
        })
        .then((s) => s.id),
    ),
  );

  await this.settings.update(
    {
      ideas: {
        ...section,
        niches: [
          ...section.niches,
          {
            key,
            label: idea.nicheKey,
            niche,
            format,
            cadence: 'daily',
            language: 'English',
            region: 'IN',
            enabled: true,
            originality: 'original',
            automationWorkflowId: workflow.id,
          },
        ],
      },
    },
    actor,
  );

  return { workflowId: workflow.id, scheduleIds };
}

async discardReelIdea(ideaId: string): Promise<void> {
  const idea = await this.prisma.client.contentIdea.findUnique({ where: { id: ideaId } });
  if (!idea) return;
  await this.prisma.client.contentIdea.delete({ where: { id: ideaId } });
}
```

Confirm `ideaNicheSchema`'s required fields (Task's spec references
`packages/shared/src/lab-settings.ts:ideaNicheSchema`) are all satisfied by
the object literal above before running — re-read that schema at
implementation time and fill in any field this plan omitted (e.g. `count`
if the section-level object requires it per-niche, verify against the live
schema rather than this plan's memory of it).

- [ ] **Step 4: Add the `@Internal()` routes**

```ts
// ideas.controller.ts
import { Internal } from '../auth/internal-token.js';

@Internal()
@Post('internal/ideas/reel/:ideaId/approve')
approveReel(@ZodParam('ideaId', idSchema) ideaId: string, @ZodBody(approveReelSchema) body: ApproveReel) {
  return this.ideas.automateFromReel(ideaId, body.channels, null);
}

@Internal()
@Post('internal/ideas/reel/:ideaId/reject')
rejectReel(@ZodParam('ideaId', idSchema) ideaId: string) {
  return this.ideas.discardReelIdea(ideaId);
}
```

Define `approveReelSchema = z.object({ channels: z.object({ youtubeChannel: z.string().optional(), facebookPage: z.string().optional() }) })`
and `ApproveReel = z.infer<typeof approveReelSchema>` alongside this
controller's other request schemas.

- [ ] **Step 5: Run to confirm it passes**

Run: `pnpm --filter @homelab/api test -- ideas-reel-decision`
Expected: PASS.

- [ ] **Step 6: Typecheck and commit**

```bash
pnpm --filter @homelab/api typecheck
git add apps/api/src/ideas/ideas.service.ts apps/api/src/ideas/ideas.controller.ts apps/api/src/ideas/ideas-reel-decision.test.ts
git commit -m "Ideas: approving a reel's review automates it; rejecting discards it"
```

---

### Task 7: Worker listener — publish on approve, discard on reject

> **Superseded during implementation (recorded in the SDD ledger).** `reel-review`
> is a terminal sink gate, delivered immediately at creation, before any human
> decision — the worker never observes the real decision at all; it only ever
> reaches `ApprovalsService.resume()`'s delivered branch, in the API process.
> The design below (a worker job-completion listener calling `@Internal()`
> HTTP routes) was never built. What was actually built: the trigger moved
> in-process into `resume()`'s delivered branch, calling `IdeasService`
> directly (injected into `ApprovalsService`); Task 6's two `@Internal()`
> routes were removed as dead code. See `apps/api/src/approvals/approvals.service.ts`
> (`applyReelDecision`) for the real implementation. The task text below is
> kept for history, not as a description of what exists.

**Files:**
- Modify: `apps/worker/src/ideas-ingest.ts` (or create a sibling
  `apps/worker/src/reel-decision.ts` if `ideas-ingest.ts` is already large —
  check its current line count first and split only if it's grown unwieldy,
  per the project's own file-size convention)

**Interfaces:**
- Consumes: a completed `Job` whose `toolId === 'approval.request'` and
  whose `NodeRun.nodeId === 'reel-review'` (the distinct id Task 5 gave
  this node — this is the discriminator; it is never reused by any other
  template, so no other review in the lab is mistaken for one of these).
  Reads `job.output.decision.verdict` and `job.output.decision.comment`
  (JSON-encoded `{ channels: {...} }`, written by the dashboard/mobile
  approval card in Task 8/9).
- Produces: on `APPROVED`, one `POST /internal/ideas/reel/:ideaId/approve`
  call per the existing `fetch`/`INTERNAL_API_TOKEN` pattern
  (`apps/worker/src/main.ts:101-113`); on `REJECTED`, the `/reject` call.
  The idea id is resolved by finding the `inspire` node's `Job.id` on the
  same `WorkflowRun` and reading `ContentIdea.jobId` — no new field needed
  (`ContentIdea.jobId` already exists, `packages/db/prisma/schema.prisma:1141`).

- [ ] **Step 1: Write the failing test**

Follow `ideas-ingest.test.ts`'s existing mocking pattern (read it first for
the exact shape the job-completion hook is invoked with — it is this
file's sibling and the closest real precedent). Characterize:

```ts
it('calls the internal approve route with the channels from the decision comment, on APPROVED', async () => {
  // Arrange a completed approval.request Job for node "reel-review" whose
  // output.decision = { verdict: 'APPROVED', comment: JSON.stringify({ channels: { youtubeChannel: 'yt-1' } }) },
  // and a ContentIdea row with jobId matching the run's "inspire" node's Job id.
  // Act: run the handler this task adds.
  // Assert: fetch was called once, with
  //   url ending in `/internal/ideas/reel/<ideaId>/approve`,
  //   body === JSON.stringify({ channels: { youtubeChannel: 'yt-1' } }).
});

it('calls reject on REJECTED, regardless of comment contents', async () => { /* ... */ });

it('treats unparsable comment JSON as no channels chosen, never throws', async () => {
  // output.decision.comment = 'not json'
  // Assert: fetch called with body === JSON.stringify({ channels: {} }).
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `pnpm --filter @homelab/worker test -- ideas-ingest` (or the new file's
own test command)
Expected: FAIL — the handler doesn't exist.

- [ ] **Step 3: Implement**

```ts
function channelsFromComment(comment: string | undefined): { youtubeChannel?: string; facebookPage?: string } {
  if (!comment) return {};
  try {
    const parsed = JSON.parse(comment) as { channels?: { youtubeChannel?: string; facebookPage?: string } };
    return parsed.channels ?? {};
  } catch {
    return {};
  }
}

export async function handleReelReviewDecision(
  db: PrismaClientLike,
  nodeRun: { nodeId: string; workflowRunId: string },
  output: { decision?: { verdict?: string; comment?: string } },
): Promise<void> {
  if (nodeRun.nodeId !== 'reel-review') return;
  const verdict = output.decision?.verdict;
  if (verdict !== 'APPROVED' && verdict !== 'REJECTED') return;

  const inspireRun = await db.nodeRun.findFirst({ where: { workflowRunId: nodeRun.workflowRunId, nodeId: 'inspire' }, select: { jobId: true } });
  if (!inspireRun?.jobId) return;
  const idea = await db.contentIdea.findFirst({ where: { jobId: inspireRun.jobId }, select: { id: true } });
  if (!idea) return;

  const base = process.env['API_URL'] ?? 'http://localhost:3001';
  const key = process.env['INTERNAL_API_TOKEN']?.trim() || process.env['HOMELAB_API_KEY']?.trim() || '';
  const path = verdict === 'APPROVED' ? 'approve' : 'reject';
  await fetch(`${base}/internal/ideas/reel/${idea.id}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(verdict === 'APPROVED' ? { channels: channelsFromComment(output.decision?.comment) } : {}),
  });
}
```

Wire `handleReelReviewDecision` into the same job-completion event path
`ingestReelInspireOutput` is already wired into (read that wiring —
likely a `toolId`-keyed dispatch in the worker's completion handler — and
add this as a second entry keyed by `toolId === 'approval.request'`
rather than duplicating the event subscription).

- [ ] **Step 4: Run to confirm it passes**

Run the same test command as Step 2.
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
pnpm --filter @homelab/worker typecheck
git add apps/worker/src/ideas-ingest.ts
git commit -m "Worker: a reel review's decision automates or discards it"
```

---

### Task 8: Dashboard — the reel-review approval card

**Files:**
- Modify: the dashboard's generic approval-request rendering component
  (read `apps/dashboard/src/components/approvals/` first — there is
  already a card that renders `context`/`uploadKit` and submits a decision;
  find it before writing a second one)
- Create: `apps/dashboard/src/components/approvals/reel-review-card.tsx`

**Interfaces:**
- Consumes: the approval request's `context` field, now sometimes
  `{ kind: 'reel-approval', sourceUrl: string }` (Task 5); the existing
  "connected channels" listing already used by the topic editor's
  YouTube/Facebook channel dropdown (find and reuse that query/hook — do
  not add a second channel-listing endpoint).
- Produces: on Approve, calls the existing decide-approval endpoint with
  `{ decision: 'APPROVED', comment: JSON.stringify({ channels: { youtubeChannel, facebookPage } }) }`;
  on Reject, `{ decision: 'REJECTED' }`.

- [ ] **Step 1: Read the existing approval card component fully** before
  writing anything — this task adds a conditional branch to it (`context.kind === 'reel-approval'`
  renders the channel multi-select beside Approve/Reject), it does not
  replace it.

- [ ] **Step 2: Write a component test** (follow this component's existing
  test file's pattern, if one exists, for how a decision submit is
  asserted) asserting that with `context.kind === 'reel-approval'`,
  checking a channel checkbox then clicking Approve submits a decision
  whose `comment` parses back to the chosen channels.

- [ ] **Step 3: Implement** the conditional render + the two checkboxes
  (sourced from the reused channel-listing hook, filtered to
  `youtube-studio`/`facebook-studio` types) + the comment-JSON
  construction on submit.

- [ ] **Step 4: Run the test, confirm it passes.**

- [ ] **Step 5: `pnpm --filter @homelab/dashboard typecheck`, then manually
  verify in a browser** (per the project's own standing rule: a UI change
  is only proven by running it) — start the dashboard dev server against
  the already-running local API from this session's live test, open the
  Approvals page, and confirm the card renders for the `reel-review`
  request created during that test.

- [ ] **Step 6: Commit**

```bash
git add apps/dashboard/src/components/approvals/
git commit -m "Dashboard: a reel review's approval card picks channels before approving"
```

---

### Task 9: Mobile — the same card on the Review tab

**Files:**
- Modify: `apps/mobile/src/app/` — the phone's existing Review tab
  approval-card component (find it first; mirror Task 8's branch).

**Interfaces:** identical to Task 8, React Native instead of React DOM.

- [ ] **Step 1: Read the existing mobile approval card component fully.**
- [ ] **Step 2: Add the same `context.kind === 'reel-approval'` branch**,
  reusing whatever channel-listing hook/query the mobile Settings → Gateway
  channel picker already uses.
- [ ] **Step 3: Typecheck**: `pnpm --filter @homelab/mobile typecheck`.
- [ ] **Step 4: Manual verification note** — this cannot be verified without
  a device/emulator in this session; say so explicitly rather than
  claiming it works, per the project's own standing rule on UI claims.
- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/
git commit -m "Mobile: a reel review's approval card picks channels before approving"
```

---

### Task 10 (bounded, independent): Performance visible on the dashboard home screen

**Files:**
- Modify: `apps/dashboard/src/app/page.tsx` (the conditional Audience/
  Performance section, currently gated on
  `connected.size > 0 && performance.data` roughly 6 sections down)
- Modify: `apps/dashboard/src/components/sidebar.tsx` (`NAV` array,
  `Performance` currently 11th of 14 items)

- [ ] **Step 1:** Read `page.tsx`'s current section order in full.
- [ ] **Step 2:** Move the Performance/Audience block to immediately after
  the KPI tiles (second section, not sixth), and drop the
  `connected.size > 0` gate in favour of always rendering a card — showing
  an empty/"connect a channel" state when there's nothing to show yet,
  rather than disappearing entirely.
- [ ] **Step 3:** Move the `Performance` entry in `sidebar.tsx`'s `NAV` to
  immediately after `Overview`.
- [ ] **Step 4:** `pnpm --filter @homelab/dashboard typecheck`, then verify
  in a browser that Performance is visible without scrolling on the home
  page and second in the sidebar.
- [ ] **Step 5: Commit**

```bash
git add apps/dashboard/src/app/page.tsx apps/dashboard/src/components/sidebar.tsx
git commit -m "Dashboard: Performance is now visible on the home screen, not buried"
```

---

### Task 11 (bounded, independent): Fix the TikTok Ads composer's disclaimer-modal click-intercept

**Files:**
- Modify: `gateway/src/wrappers/tiktok_ads/*.py` (the composer page-action
  code the earlier job log's Playwright trace names — the `.tiptap.ProseMirror`
  locator click, intercepted by `.ai-disclaimer-Jww7Gx.KsModal`)

- [ ] **Step 1:** Read the composer's page-action code in full; find where
  it currently clicks into the prompt editor without first checking for the
  AI-disclaimer modal.
- [ ] **Step 2:** Add a dismiss step (locate the disclaimer modal's
  accept/dismiss control and click it, if present, before clicking the
  prompt editor) — same pattern the gateway uses elsewhere for "dismiss an
  interstitial before the real action" (search `core/page_actions.py` for
  an existing helper of this shape and reuse it rather than writing a new
  one).
- [ ] **Step 3:** `cd gateway && uv run pytest` for this wrapper's tests.
- [ ] **Step 4:** Real verification: `pnpm gateway:up`, then submit an
  `apiwrapper.tiktok-ads.video` job for real and confirm the composer click
  no longer times out (per the project's own rule: a driven-browser fix is
  only proven on a real run, not a unit test).
- [ ] **Step 5: Commit**

```bash
git add gateway/src/wrappers/tiktok_ads/
git commit -m "Gateway: dismiss the AI-disclaimer modal before the TikTok Ads composer click"
```

## Verification (whole plan)

- `pnpm turbo build typecheck lint test --filter=@homelab/api --filter=@homelab/worker --filter=@homelab/templates --filter=@homelab/tool-reels --filter=@homelab/dashboard --filter=@homelab/mobile` —
  scoped to touched packages only, never the unfiltered command.
- Repeat this session's live test: share the same reel
  (`https://www.instagram.com/reels/DeYoQoSBVAo/?hl=en`) through
  `POST /ideas/import-reel`, confirm the run now produces an actual
  generated video and a `reel-review` approval request with a channel
  picker.
- Approve it with one channel selected: confirm a publish Job was created
  for that channel and a new topic + 3 `WEEKLY` schedules exist pointing at
  the new automation workflow, with no review node in its graph.
- Share a second reel and reject it: confirm the `ContentIdea` row, its
  run, and its artifacts are gone, and nothing was scheduled.
- `pnpm remote deploy` then a real session on nova before calling any of
  this done — this plan's own live-testing session already proved unit
  tests alone would have missed the Antigravity streaming bug fixed
  alongside this plan; the same is true of anything touching the gateway
  (Task 11) or a driven browser.
