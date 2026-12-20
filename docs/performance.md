# Performance

**Performance** in the sidebar, and the "This week, across platforms" band on
the overview, show what the lab has published and how it is doing: views,
likes, comments, shares, saves, reach and watch time per post, per account, per
platform, over 7, 28, 90 or 365 days.

## Where the numbers come from

- A publisher's completed job is recorded as a `PublishedPost` (ADR 0024).
- The worker's scheduler makes each post due for a read on a cadence that slows
  with age — hourly for two days, six-hourly for two weeks, daily for three
  months, weekly after — and writes one `<platform>.stats` Job per account for
  the due ones. Each reading is a `PostMetricSnapshot`.
- **Refresh numbers** on the page makes every post due now; the Jobs page shows
  the reads and the page updates as they finish.
- `SOCIAL_STATS_ENABLED=false` stops the automatic reads.

"Views gained" over a period is the difference between snapshots, per post,
summed — so an old post that found a second life counts, and a post whose
numbers never moved does not. A metric a platform does not report is shown as
"—", never 0.

Posts made outside the lab appear once a stats node runs with operation
`recent` (the digest template does this weekly). `pnpm social:backfill`
records posts published before this page existed, from their jobs' output.

## Growth

The growth chart (overview and Performance) draws one line per platform for
views, likes or comments gained per day — or run up over the period — and
followers as a level. Followers are recorded each time a stats job for the
account completes (`AccountMetricSnapshot`); the line starts at the first
reading and says so. Before that, the tile shows the count the connect
recorded.

## Colours

Each platform wears its own brand colour, and only here: YouTube `#FF0000`,
Instagram `#E1306C` (the gradient on tiles), Facebook `#0866FF`, TikTok
`#25F4EE`. In the fixed order YouTube, Facebook, Instagram, TikTok every
adjacent pair clears the colour-vision separation check on the dark surface.
Execution state keeps its own colours; the two never share a surface.

## Clearing the page

**Clear data** (header) empties Performance in one step, behind a typed
`DELETE`: every post still on the page becomes `HIDDEN` — the same tombstone a
single "remove from the lab's history" leaves, so a backfill cannot re-create
it — and every reading is deleted (`PostMetricSnapshot`,
`AccountMetricSnapshot`: views, followers, earnings). Nothing is deleted on any
platform, and posts published afterwards appear as usual. `ctx.performance`
reads only `LIVE`/`LOCKED` posts, so the idea and insights nodes start from
nothing too — and an arc part-way through (ADR 0036) can no longer find its
earlier parts to compile. `POST /social/clear` with `{ "confirm": "DELETE" }`.
