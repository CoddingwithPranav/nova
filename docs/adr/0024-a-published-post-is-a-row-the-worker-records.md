# 24. A published post is a row the worker records from a publisher's output

Status: accepted

## Context

The lab could publish to YouTube and kept nothing about it: the video id lived
in `Job.output` and nowhere else. There was no way to list what had been
published, chart how it did, compare one week with the last, or hand the next
idea node anything about what worked. Adding Instagram, Facebook and TikTok
made that four times worse.

A tool cannot write the row itself. Tools never touch the database — that is
what keeps them substitutable and keeps the guards on `ToolContext` honest.

## Decision

Two tables, `PublishedPost` and `PostMetricSnapshot`. A tool declares its part
with `social: { platform, role }` on its definition. A `publish` tool returns
`published` (`publishedPostSchema`) in its output; a `stats` tool returns
`posts` (`postStatsSchema[]`). Registration refuses a social tool whose output
schema lacks the field.

The worker records what a completed social job reported — **after** the job
is marked complete, never inside that write. By then the video is public; a
failure to record it must not fail the job, because a failed publisher is
retried and a retry publishes twice. A recording failure is a WARN event on
the job and `pnpm social:backfill` rebuilds the rows from `Job.output`.

Stats are refreshed by the scheduler's leader writing ordinary QUEUED Jobs —
one `<platform>.stats` Job per account for the posts whose `nextStatsAt` has
passed — so admission, the account's pool slot, retries and the event trail all
apply, and there is no second execution path. The cadence lives on the post
and slows as it ages.

A metric a platform does not report is `null`, never `0`: TikTok has no reach
and YouTube no saves, and a zero would chart as a post nobody saved.

## Consequences

- The Performance page and the overview's audience band read only these
  tables. Nothing in the dashboard asks a platform directly.
- `manifest.social` replaces the hardcoded `node.toolId === 'youtube.publish'`
  the orchestrator used to mark a run's deliverables.
- A stats node's `summary` output is text ranked by views, written to be bound
  into an idea node — the loop from "how did it do" to "what next".
