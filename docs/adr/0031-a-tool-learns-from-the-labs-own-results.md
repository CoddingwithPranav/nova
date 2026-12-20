# ADR 0031 — A tool learns from the lab's own results through `ctx.performance`

**Status:** accepted · 2026-09-15

## Context

By its fourth episode the Sabzi Squad series had two live YouTube videos with
four views and none, on a channel a day old, while the dance shorts it
replaced had done 1,215 and 416 on the old channel. The operator asked for
the pipeline to *learn* — to read how each episode did and make the next one
from that, and to research what is trending before writing it.

The lab already records everything a learning loop needs: `published_post`
and `post_metric_snapshot` (ADR 0024), and the `idea.generate` node's output
on every run. What it lacked was a way for a **tool** to read them. A tool
must not import `@homelab/db` (CLAUDE.md), and for good reason — every
tool that could open the database would be a tool that could write it. The
`performance-digest` template worked around this by calling the four stats
tools live, which spends API quota to re-read numbers the lab already has and
tells nothing about *which idea* produced which post.

## Decision

**`ctx.performance`** — a read-only member of `ToolContext`, implemented in
the worker like `ctx.memory` (ADR 0029), backed by the tables above.
`posts(query)` returns each live post with its latest numbers, its views at
1/24/72 hours (the nearest snapshot at or after each mark, never a guess),
and the idea that made it — `title`, `hook`, `theme`, `episode`, `series`
and **`experiment`** — read from the `idea.generate` NodeRun of the post's
`workflowRunId`. Only LIVE and LOCKED posts: a removed post's frozen numbers
would teach the wrong lesson.

**`experiment`** is a new idea output: the one thing this episode tries
differently, in a sentence, so the next episode can be told whether it
worked. It is written into the series memory entry too. One experiment per
episode, because two changes at once cannot be read.

**`insights.learn`** (`tools/insights`) is the node that reads it. Pure
scoring first (`score.ts`): every post at least `minAgeHours` old is judged
on its 24-hour views against **the channel's own median on that platform** —
a winner at 1.5×, a loser at 0.5× — with like rate, comment rate, watched
share and posting hour beside it, and the last experiment's verdict. Gemini
then writes the lessons (keep, stop, the next experiment, best hour, title
and hook rules) as JSON; if it does not answer, the lessons come from the
numbers alone. The node **never fails the episode**: with nothing old enough
to judge, its brief says "Not enough data yet" and still names an
experiment. The lessons are appended to `ctx.memory` under
`learnings:<series>`, which is what Performance → Growth reads.

**`idea.generate`** takes `learnings` and `trends` and, with them, standing
growth rules: the first second shows the most striking moment, the last scene
loops to the first, the title stands alone — **no "Part N" in the title**;
the part number opens the YouTube description instead. A viewer who has not
seen parts 1–2 is the whole audience of a new channel.

**`trends.research`** and **`music.trending`** (`tools/research`) read real
signals — YouTube's `mostPopular` chart (one quota unit, the general pool,
not `search.list`'s scarce bucket), Google Trends' daily RSS, Serper for
viral formats, Apple's most-played chart with iTunes/Deezer previews — with
pure parsers tested from fixtures. Gemini keeps only what fits the niche.
Previews are stored as audio artifacts **for listening only**; they are
copyrighted and nothing mixes one into a video.

## Consequences

- Everything relative to the channel's own median. A four-view channel and a
  four-million-view one both have posts that did twice as well as usual,
  and that is the only signal a next episode can act on. Nothing here
  promises a number.
- The first run learns nothing and says so; the second judges the first once
  it is a day old. The loop is only as fast as posts age.
- `performance-digest` stays as the operator's weekly read; it is not the
  loop.
- Performance → Growth (`GET /social/growth`) is where "is it working?" is
  answered: each episode's 24-hour views against the median, what it tried,
  the verdict, the lessons in force and their history, the latest trends,
  followers over time.
