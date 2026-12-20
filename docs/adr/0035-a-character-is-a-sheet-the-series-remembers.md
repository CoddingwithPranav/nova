# 35. A character is a sheet the series remembers

Status: accepted
Date: 2026-09-19

## Context

The Sabzi Squad's cast is a paragraph. `SABZI_CAST` names five vegetables,
their colours, their shapes and their voices, and the idea node is told to
repeat it verbatim as the style guide so a paraphrase cannot drift
(`docs/adr/0029`). It works for what it can reach: Aloo is a golden-brown
potato on Monday and on Friday.

What it cannot reach is the face. Flow draws a *new* potato from those words
every episode — the eyes a little further apart, the moustache a little
different, the proportions not quite the same — because a text description
underdetermines a character by an enormous margin. Within one episode the
last-frame chain hides this: scene 2 opens on exactly the picture scene 1
ended on, so the four clips are one film. Across episodes there is nothing
carrying the picture forward at all. A viewer who watches two episodes back
to back sees two different potatoes with the same name, which is the one
thing a recurring cast cannot afford.

What holds a character constant in a generator is a *picture*, not a
paragraph — the thing Higgsfield and its peers sell as a character reference.
Three routes in this lab can take one: `POST /gemini/v1/image` and
`POST /chatgpt/v1/images/generations` accept a source image to edit, and the
image-to-video routes accept a first frame. Flow's own character library was
removed from the gateway on 2026-09-09, and its `Ingredients` slot is a style
reference that animates nothing — so there is no "reference plus separate
prompt" path through Flow at all.

## Decision

A series draws its cast **once**, as a reference sheet, and remembers where
the file is.

`apiwrapper.character` takes the series name and the cast text and returns a
sheet. On the first run it asks Gemini's image route for a model sheet — every
character in a front and a three-quarter view plus three expressions, on a
neutral ground, no scene and no text — and appends `{artifactId, cast,
version}` to `ctx.memory` under `character:<series>`. On every later run it
reads that row back and returns the same file **without a generation**, unless
the cast text changed, the operator ticked *Redraw the sheet*, or the file is
no longer in storage.

The sheet then anchors the opening frame, not every frame:

```
character ─→ frame0 (Gemini image edit: the sheet + scenes.0.frame)
                │
                └─→ scene1 (Flow image-to-video) ─→ frame1 (ffmpeg lastFrame) ─→ scene2 ─→ …
```

The idea node grows a `scenes[].frame` output for this — an *image* prompt for
the still a scene opens on, pose and framing and light, no motion words — and
its `cast` input is bound from the character node's `cast` output, so the text
that was drawn and the text the story is written against cannot diverge.

**A sheet can be built from a picture rather than a description.** The same
node takes an optional source image — picked from the asset library, which
previews every picture the lab holds, or uploaded — and then asks Gemini to
*keep that character exactly* and turn it into the views and expressions. This
is the honest shape of the feature: a description underdetermines a face, and
an operator who already has the face should not have to describe their way
back to it. The reference's artifact id is remembered beside the cast text, so
a different picture redraws for the same reason different text does.

## Consequences

**The later scenes still chain.** Re-editing every scene from the sheet was
the obvious alternative and is wrong twice: it would break the continuous-film
cut the chain gives (scene 2 would open on a *new* composition rather than the
picture scene 1 ended on), and Gemini's route takes one image, so a scene
needing both the sheet and the previous frame cannot have both. The sheet
fixes the character at the top of the episode and the chain carries that exact
picture through it.

**The sheet is `kept`.** Nothing downstream of it reaches a review, so the
intermediate sweeper (ADR 0027) would delete it ten minutes after the first
episode completed and every later episode would draw a new one — which is the
whole failure this ADR exists to stop. `storeGatewayAsset` writes
`metadata.kept`, the one flag `expiresAtOf` honours.

**`apiwrapper.image` now honours a redesign.** With an image node as the frame
generator, ADR 0030's recovery walks the refused clip's `image` binding back to
it and asks for a redesign — which the node read and ignored until now. It
reads `redesignRequested(ctx.checkpoint.previous)` and, **when a reference is
attached**, uses a different hint: `REFERENCE_REDESIGN_HINT` asks to keep the
reference character exactly and change the setting, props, pose and framing.
The ordinary `REDESIGN_HINT` says "redesign every character", which would throw
away the consistency the sheet exists for — and is still right for a text-to-
video scene, where the character *is* what was refused.

**The sheet is never reset by a scene's refusal.** `frameSourceOf` stops at the
first node on the `api-wrapper` pool, and that is `frame0`, which is itself a
generator. The walk never reaches the character node behind it.

**A memory row can hold an artifact id.** `node_memory.value` is JSONB with no
schema and no relation to `Artifact`, so nothing stops the file being deleted
under the row — which is why the node reads the artifact back before trusting
it and draws a new version when it is gone, rather than binding a dead id into
the next episode.
