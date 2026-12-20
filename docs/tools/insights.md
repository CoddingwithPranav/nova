# Insights

## Learn From Results

`insights.learn` — what worked, what did not, and the one thing to try next,
read from the lab's own published posts (ADR 0031, [growth-loop.md](../growth-loop.md)).

**Inputs.** `series` (only posts from runs of this series; empty is every
post), `platforms`, `lookbackDays` (30), `minAgeHours` (24 — a post younger
than this has not had its chance), `timeZone` for the best-hour report,
`model` and the gateway `credentialId`.

**How it judges.** `ctx.performance.posts` gives each live post its views at
24 hours (the nearest snapshot at or after), its latest numbers and the idea
that made it. `score.ts` — pure, tested — computes per post the multiple of
**the channel's own median on that platform**, views per hour, like rate,
comment rate, watched share (average watch ÷ length) and the posting hour;
a winner is ≥ 1.5× the median, a loser ≤ 0.5×. It also finds the newest
post with an `experiment` and reports its verdict.

**The lessons.** With two or more judged posts, Gemini turns the scoreboard
into `{ keep[], stop[], experiment, bestHourLocal, titleRule, hookRule }`.
If the gateway does not answer, or the reply cannot be read, the lessons
come from the numbers alone (`source: rules`). The node never fails the
episode; with nothing old enough it says *Not enough data yet* and still
names an experiment.

**Outputs.** `brief` (≤ 1,500 characters — bind into `idea.generate`'s
`learnings`), `lessons`, `scoreboard[]` best first, `experiment`, `judged`,
`tooYoung`, `source`.

**Memory.** Appended to `ctx.memory` under `learnings:<series-slug>`
(`all` with no series). Performance → Growth reads that scope for the
lessons in force and their history.
