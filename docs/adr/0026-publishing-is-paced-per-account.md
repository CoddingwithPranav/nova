# 26. Publishing is paced per account, at admission

Status: accepted

## Context

On 2026-09-13 Meta restricted the lab's app. What the lab had done was
publish the same generated clip to four platforms in the same second, three
times in an hour, from accounts a few days old. The first fix was
`startDelayMinutes` on the publisher nodes (Instagram 45 min after the
review, Facebook 2 h, TikTok 3 h). That spaces the publishers of **one** run.
It cannot see a second run approved a minute later, so five approvals in a row
are still five posts to the same account inside a minute.

## Decision

The scheduler decides whether a publisher may run yet, per **account**,
across every run. Two limits, both in **Settings → Publishing**:

- *Minutes between posts* (default 10): no account posts twice within this.
- *Posts per day* (default 2): at most this many posts per account in any
  rolling 24 hours.

`0` turns either one off. They are a `lab_setting` row, not `.env`: the
worker re-reads it every sweep (30 s), so a change takes effect without a
restart. The first version read `PUBLISH_*` from the environment once, at
start, and a 30-minute default proved slower than the operator wanted.

**A publisher** is a tool with `social.role === 'publish'`. **Its account** is
`input.account`, the field every publish tool declares with `credential(…)`.

Before `planAdmission`, the leader looks at each due publisher's account
history:

- `PublishedPost.publishedAt` inside the window. This survives a cleared job
  history, which a job-based count would not.
- Publish jobs for that account that are in flight (`RESERVED`/`RUNNING`), or
  that completed but whose post is not recorded yet. ADR 0024 records the row
  *after* the job completes, so there is a moment when only the job shows it.

The pure rule, `nextPublishSlot` in `packages/scheduler`, returns the later of
two times: the newest post plus the gap, and the moment the cap's oldest post
ages out. If it returns a slot, the job keeps status `QUEUED`, and its
`scheduledFor` moves to that slot. Its `blockedReason` says why and until when.
The 500 ms scan then does not see the job until its slot comes. At most one
post per account passes in any one tick.

## Why admission, not the tool

- A tool cannot see other runs, and tools never touch the database.
- Admission is already the one gate every job passes, retries included. A
  held job holds no worker slot and no lease, exactly like a
  `startDelayMinutes` hold, so the guard adds no second execution path.

## Consequences

- `facebook.post` (Page timeline) and `facebook.publish` (Reel) post through
  the same Page credential. Together they share one account's cap: the daily
  Page post plus one Reel is the whole day.
- Posts made by hand in the phone apps are not counted. The platforms do count
  them.
- A publisher can wait up to a day for its slot. The run shows `RUNNING` with
  that node `QUEUED` and the reason on it; cancelling the run cancels the wait.

## Amendment, 2026-09-14: per-account limits and a ban-risk warning

The two numbers are now the **default for every account**. Any single account
can be given its own *Posts per day* and/or *Minutes between posts* in
**Settings → Publishing → Per account** — stored as
`publishing.accounts[<credentialId>]`, a field left out inheriting the
default. `pacingPolicyFrom` turns the section into a policy and
`pacePublishers` measures each job against `pacingFor(policy, account)`, so a
held post's reason names that account's own limits. The window stays one
rolling day for all, so one history read still serves every account. A
`facebook-pages` override covers every Page on that connection, since pacing
keys on the credential.

`publishingRiskReport` (shared) rates each account's limits against **its own
platform's** numbers, looked up 2026-09-14 and kept with their sources in
`PLATFORM_POSTING_LIMITS`: the hard cap the platform refuses past (Instagram
100, Facebook Reels 30, TikTok ~15 per 24 h; YouTube publishes none), the
rate that stays normal (3–4 a day), and the rate where accounts are commonly
flagged (8–10). Posts under 20 minutes apart are a burst on every platform.
The default is rated against the strictest platform. The page shows the
table with its sources and asks before saving a dangerous value; nothing
refuses one.

**A lab-wide gap** (`labGapMinutes`, default 10): no two posts anywhere in
the lab — any account, any platform — closer than that. The per-account gap
alone let a run's four publishers, one per platform, go out back to back.
`loadLastPublish` finds the newest post anywhere and `pacePublishers` holds
every publisher behind it, letting at most one through per tick.

`GET /settings/publishing/usage`
reports each account's posts in the last 24 hours and its next slot from the
same sources the worker reads.

## Amended 2026-09-15 — Settings is the only source of timing; a full day is skipped, not waited out

Three things came out of one morning's run. A YouTube post approved at
03:30 UTC went out at 05:09 with nothing on the run saying why: the account
was at its two-a-day default, the operator raised it to three at 04:34, and
the held job stayed parked until its old slot, because a hold overwrites
`scheduledFor` and the scan only returns due jobs. The templates' own
`startDelayMinutes` (Instagram +45, Facebook +120, TikTok +180) disagreed
with the settings on both order and spacing. And a wait of up to a day
looked, on the canvas, exactly like a stuck run.

**Order is a setting.** `publishing.order` (default YouTube → Facebook →
Instagram → TikTok) is the order one run's publishers post in. A publisher
waits — `Waiting: Facebook posts first` — while one earlier in the order *in
the same run* has not finished; one skipped or failed lets the next go. The
gap between them is `labGapMinutes`. `startAfter` in the orchestrator now
returns null for any tool with `social.role: 'publish'`, so a saved graph's
delay on a publisher is ignored (still valid, never applied), the templates
set none, and the node inspector says where the timing lives instead of
offering a field. Two sources of timing could only disagree.

**A daily cap skips, not waits.** `capResetsAt` is split from the gap:
an account at its `maxPerDay` gets a `skip` verdict. `skipJob` cancels the
Job with `errorCode: DAILY_LIMIT`, marks the node `SKIPPED` — terminal, not a
failure, so the run completes and *Retry failed nodes* leaves it alone —
with `dailyLimitMessage`: *Daily limit reached for YouTube "Sabzi Squad"
(3/3 in 24 h). Not posted in this run; the account can post again after
2026-09-16 05:09 UTC.* The same sentence goes to Discord (*account issues*)
and, as a warning, to the Run button and the approval card before the run
gets there (`GET /workflows/:id/publishing-preview`, `GET
/runs/:id/publishing-preview`). The operator asked for this over a silent
day-long hold.

**A hold is re-decided every sweep.** Every 30 s, with the settings re-read,
every QUEUED publisher whose `blockedReason` starts with `Held for pacing`
or `Waiting:` has `scheduledFor` pulled back to now, so it is paced again
against the settings in force. An unchanged hold recomputes the same slot.
Each *new* reason is also written as a job event, since the reason itself is
wiped on admission, and published as a `job.status` event so the canvas
updates at once.

**A hold is visible.** `NodeRunDto` carries the Job's `scheduledFor` and
`blockedReason`; the canvas node shows a clock with a live countdown
(*Posts in 9:42*) or an hourglass (*Waiting: YouTube posts first*), a
daily-limit skip an amber *Daily limit — skipped*, and the run's node table
the same. Settings → Publishing has the order editor and an *Upcoming posts*
list; the Automations list has a strip with the order, the gap and each
account's use of its day (`GET /settings/publishing/upcoming`, `cap` and
`fullUntil` on the usage rows), and each card its next post.
