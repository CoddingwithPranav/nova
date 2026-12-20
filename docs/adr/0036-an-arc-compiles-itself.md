# 36. An arc compiles itself

Status: accepted
Date: 2026-09-19

## Context

A series told in four-part stories wants a fifth video: the four parts back to
back, for whoever finds part 3 first and wants the whole thing. The parts are
published by four different runs on four different days, so the run that would
cut them together has three of the four files nowhere in its own graph.

A tool reads the lab's own results only through `ctx.performance` (ADR 0031) —
every live post with its numbers and the idea that made it. That is exactly the
history needed, and it did not carry the one thing the compilation needs: which
file each post was made from.

The obvious alternative, a second workflow on a schedule, was rejected. It
would need its own copy of the series name, its own arc length and its own
answer to "has the last part gone out yet", all kept in step with the template
by hand — and a schedule that fires on a day when an arc is not finished has
nothing to do and no way to say so.

## Decision

The compilation is a **branch of the same workflow**, routed on a decision.

`series.collect` runs after the publisher, reads `ctx.performance.posts()` for
the series, keeps the posts whose episode falls in this episode's arc, and
answers `decision: 'COMPILE' | 'WAIT'` — COMPILE only when this episode is the
arc's last *and* every part has a post whose video is still in storage. The two
edges out of it carry `when: ['COMPILE']`, so on every other run the branch is
SKIPPED and the run completes (ADR 0019).

`PostPerformance` grows `videoArtifactId` and `thumbnailArtifactId`, filled
from `PublishedPost`. Still read-only: the collector opens them through
`ctx.readArtifact` like any other file reference and writes nothing.

The film is **16:9**, not portrait. YouTube files any vertical video under
three minutes on the Shorts shelf whatever its length, so four 30-second
portrait Shorts concatenated is a two-minute Short competing with its own
parts. `ffmpeg padToLandscape` centres each part, height-fitted, on a blurred
and enlarged copy of itself — the concat *filter* rather than the demuxer,
with every stream normalised first, because parts rendered on different days
need not share a frame size or a rate.

No review. Every part was reviewed before it was published; the compilation
adds no new footage, and a second approval on the same material is a gate that
only ever says yes.

## Consequences

**Only the deciding node's edges may be conditional.** `validateGraph` refuses
`when` on an edge whose source produces no `decision`, which is why the edge
from `compile` to `arcPublish` is unconditional — it dies with its source,
since a SKIPPED node's edges are never live.

**A part that is gone stops the film, and says so.** A post hidden from the
lab's history, or a file the Bin took, makes the collector answer WAIT naming
the part rather than quietly cutting three parts together as if that were the
story.

**An arc must publish faster than the archive tier takes its parts.** A
published post's files are archived to Drive after `archiveAfterDays` (seven),
and a tool cannot read an archived row — so an arc spread over more than a week
cannot be cut together until that setting is raised above the arc's span. The
collector tells the two cases apart and names the setting, rather than
reporting the file as gone.

**The arc video is paced like any other post.** It is a second
`youtube.publish` on the same account in one run, so `pacePublishers` holds it
behind the part under `labGapMinutes` and counts it against the day's cap
(ADR 0026). The default cap of two fits a part and its compilation.

**The arc's title comes from the episode that opened it.** The idea node's
`arcTitle` is asked for on part 1 and repeated from memory on the rest, so all
four parts agree on what the story is called and the compilation has a name
that is not "Series, story 3".
