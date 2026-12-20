# 30. A refused source frame regenerates its scene once

Status: accepted

## Context

Scene 4 of a Sabzi Squad episode was refused by Flow seven times, on seven
accounts, for "interests of third-party content providers". ADR 0028's prompt
rewrite ran twice and changed nothing, because the words were not the
trigger. The scene is animated from the *last frame of scene 3* — a frame
Flow itself had rendered from a style guide that said "family-animation-film
style" — and that frame had come out resembling a Disney character. Every
attempt carried the same picture.

Two things follow. A generator refusing an image-to-video request is refusing
the frame, so rewriting the prompt is wasted time. And the frame is the
lab's own output: the fix is upstream, not in the operator's hands.

## Decision

**Prevention first.** Every gateway media prompt goes out with an originality
hint (`ORIGINALITY_HINT`, `tools/apiwrapper/src/common.ts`): *"Original
designs only — no existing animated character, studio style, mascot, brand or
real person."* The idea node's prompt says the same to the model that writes
the style guide and every scene, and the Sabzi cast no longer names a
studio's look. The hint is prepended on the wire only; the stored prompt is
what the graph supplied.

**No prompt rewrite with an image attached.** The image-to-video nodes call
`withRefusalRewrite` with `maxRewrites: 0`: a refusal is `CONTENT_REFUSED` at
once, no Gemini call, no resubmission.

**The orchestrator regenerates the frame's source, once.** On each advance,
before planning, `recoverRefusedFrame` looks for a node that failed with
`CONTENT_REFUSED` and takes a bound `image`. `frameSourceOf`
(`workflow-engine`) follows that binding back through file-shaped inputs —
the frame extraction — to the nearest generator (a tool on the `api-wrapper`
pool). The chain, and whatever was skipped as its collateral, is reset to
PENDING the way *Retry failed nodes* does; the generator's Job gets
`checkpoint.nodeState.redesign = true` (its submission bookkeeping dropped,
so it renders rather than resumes the refused render), and the video nodes
read that flag and prepend `REDESIGN_HINT`. The refused node is marked
`metadata.frameRegenerated` so this happens once; a second refusal fails the
run, and the Discord alert says the frame was regenerated and still refused.

## Consequences

- Cost is bounded at one extra render per refused node per run. Refusals
  themselves are free ("You have not been charged").
- A text-to-video refusal keeps ADR 0028's rewrites: there is no frame.
- The recovery is generic: any graph where an image-to-video node is fed by a
  frame extraction of an upstream generator gets it, with no template change.
- Nothing in the lab can *look* at a frame before spending on it: the
  gateway's chat routes take no images. The `ai.gemini` node (an AI Studio
  key) has vision and could gate a chain by hand; it is not wired in.

## Amendment, 2026-09-20 — the reason decides the recovery, and there is a second rung

The premise above — "an image-to-video refusal is the frame's fault" — is true
of the refusal it was written for and false of the other kind, and the live
failure was the other kind.

Run `cmu9p3ols003r08m8m7a8jg59`: `scene1` refused with *"This prompt might
violate our policies about generating harmful content related to minors."*
Everything above ran. `recoverRefusedFrame` fired, `frame0` redrew, and the new
frame was refused on a second account 2m36s later. An operator's *Retry failed
nodes* then resubmitted a byte-identical request and was refused a third time.
Three defects, all of them from treating the two reasons as one:

1. **`REFERENCE_REDESIGN_HINT` says "keep the reference character exactly as
   shown".** For a minors refusal the character *is* what was refused, so the
   recovery was instructed to preserve the only thing that had to change.
2. **The wording was never touched.** `maxRewrites: 0` meant all three attempts
   sent the same prompt, and the prompt was what the filter read: the cast text
   is the style guide of every scene prompt, so one child-coded phrase in it
   refuses a whole channel.
3. **A manual retry could not re-enter the ladder.** `metadata.frameRegenerated`
   bounds it to once and `retryFailed` did not clear `metadata`.

So: **`refusalReason(text)`** (`gateway-providers/errors.ts`) reads the verdict
off the stored `NodeRun.error` — no new plumbing — and answers `safety` or
`originality`. The ladder has two rungs, guarded by two metadata keys:

- **Rung 1, a new frame.** As before for `originality`. For `safety` the
  generator also gets `nodeState.unsafe`, so `withOriginality` prepends
  `SAFETY_REDESIGN_HINT` — change the character, and here is the cue list —
  instead of the hint that preserves it; and `characterSourceOf` walks one hop
  past the generator to the `apiwrapper.character` sheet and redraws that too,
  because a face the filter refuses is refused in every later episode. The
  sheet's `version` goes up and the new drawing is the series' sheet from then
  on (ADR 0035 needs no change: a redraw is a redraw).
- **Rung 2, new wording.** The refused node alone is reset with
  `nodeState.rewriteAfterFrame`, the only thing that raises `maxRewrites` above
  0 for a node with an image. `rewriteInstruction` branches on the reason: the
  safety instruction names the cues to remove rather than asking for studio
  names that were never there.
- **Rung 3** is the failure, and the message says both rungs were tried, so the
  next edit is the cast rather than another retry.

`retryFailed` clears `metadata` with the failure, so the button starts the
ladder over instead of re-paying for a foregone verdict.

Still three Flow renders at most per refused node, as before — the refusals
themselves are free. And the upstream half of the fix is not in the ladder at
all: the idea node carries a `SAFETY_RULE` beside its `ORIGINALITY_RULE` now,
and `catalogue.test.ts` refuses any cast containing the cues that caused this.
