# Posting through YouTube Studio and Meta Business Suite

The lab can post to a platform two ways. The **API** door (`tools/youtube`,
`tools/meta`) uses OAuth apps — and Meta restricted the lab's app in 2026-09.
The **dashboard** door, this page, drives the creator dashboards a person uses,
YouTube Studio and Meta Business Suite, in the AI gateway's Firefox, signed in
as the operator: the same way Flow, Gemini and ChatGPT are driven. ADR 0042.

## Setting it up

1. **Sign in.** A Firefox profile signed in to Google serves Flow, Gemini *and*
   YouTube Studio — one login. Facebook is signed in inside that same profile
   (open the existing profile in Settings → Gateway → Sign in, or sign in on the
   desktop and import). ChatGPT and Qwen stay optional extras in the profile.
2. **Import.** The exporter (`apps/api/src/gateway/exporter.py`) now carries
   `youtube.com` and `facebook.com` cookies (never Cloudflare clearances), and
   reads who each profile is signed in as — every Google account's name,
   address and photo, ChatGPT and Facebook — so the roster shows people.
   `python3 exporter.py --identify [--json out.json]` lists them and sends
   nothing (the one-time "who is in each profile" script).
3. **Add channels.** Settings → Gateway → Channels → *Find channels* opens each
   profile's Studio and Business Suite and lists every channel (brand channels
   and second Google accounts in the same profile included) and every Page. Tick
   the ones to post to: each becomes a **channel credential** — `youtube-studio`
   (`gatewayAccount`, `channelId`) or `facebook-studio` (`gatewayAccount`,
   `pageId`). No secret: it names the profile and the channel.
3b. **Or create one.** The same card's *Create a new* form makes a brand-new
   channel/Page under a signed-in profile instead of connecting an existing
   one — YouTube's `create_channel` drives `youtube.com/account`'s "Create a
   new channel" link (Studio's own menus dropped that control years ago),
   Facebook's `create_page` drives the classic `facebook.com/pages/creation/`
   form (Business Suite's asset switcher only lists Pages, never creates
   one). Neither reports an id directly — both are confirmed by diffing the
   account's channel/Page list before and after — and ticking the result
   mints the credential exactly like *Find channels* does.
4. **Automate.** On the Ideas page, a topic's *Post automatically* picks its
   YouTube channel and Facebook Page; *Automate it* then installs the topic's
   workflow with `apiwrapper.youtube.upload` and `apiwrapper.facebook.upload`
   after the final cut, beside the phone review (`withPublishers`).

Because a channel is a credential, everything that keys on one works
unchanged: Settings → Publishing's order, gaps and daily caps, the channel
switches, `PublishedPost`, the Performance and Channels pages, and the stats
refresh. `PLATFORM_ROUTES` (`shared/social.ts`) sends each post's stats read and
delete through the door it went out of.

## Nodes

| Node | What it does |
|---|---|
| `apiwrapper.youtube.upload` | Upload with every Details and Visibility setting: title, description, tags, thumbnail, playlists (created if missing), audience, age restriction, paid promotion, AI-use disclosure, automatic chapters/places/concepts, language, caption certification, recording date, location, license, embedding, notify subscribers, Shorts remixing, category, comments, moderation, who can comment, sort, show likes; public/unlisted/private, scheduled, premiere, or a draft. |
| `apiwrapper.youtube.edit` | Change any of those on an existing video, read back. |
| `apiwrapper.youtube.delete` | Delete a video, Short or draft, confirmed gone. |
| `apiwrapper.youtube.stats` | Status, checks, views/likes/comments per video (cheap); with `deep`, every analytics number and the comments; `operation: channel` for the channel. |
| `apiwrapper.youtube.channel` | Read or change the channel's profile — name, handle, description, contact email, banner, picture, watermark. |
| `apiwrapper.facebook.upload` | A Reel: caption, title, now / scheduled / draft, remixing, audience, share to Story, captions, embedding, other Pages, tracking. |
| `apiwrapper.facebook.stats` | Every Content-grid metric per Reel, or the Page's insights. |
| `apiwrapper.facebook.delete` | Delete a published or scheduled Reel, confirmed gone. |

## What is read, and how

Actions go through the UI; **every result is read from the JSON the
dashboard's own pages fetch**, never scraped from layout, and every write is
read back before it is reported:

- **Studio** — `creator/get_creator_videos` / `list_creator_videos` (status,
  privacy, draft, checks, audience, metrics), made from inside the signed-in page.
- **Analytics** — Studio's Analytics screens render blank in an automated
  Firefox, so the gateway asks `creator/get_channel_dashboard` the questions
  directly, one table per call: totals (views, watch time, subscribers gained/
  lost, impressions, CTR, Shorts feed impressions and *viewed vs swiped*,
  engaged views, average view duration and percentage, likes, dislikes,
  comments, shares, unique/new/returning viewers, earnings) and breakdowns by
  day, traffic source and detail, country, age, gender, device, OS, playback
  location, subscribed status, content type, hour of week, plus a channel's top
  videos. Metric names are Studio's own (`EXTERNAL_VIEWS`,
  `VIDEO_THUMBNAIL_IMPRESSIONS_VTR`, `SHORTS_FEED_IMPRESSIONS_VTR`, …).
- **Business Suite** — the Content grid's own query
  (`useBizWebUnifiedTableInitialLoad_data_refetchable`; `TofuUnifiedTableQuery`
  for Scheduled and Drafts): reach, views, viewers, follows, interactions,
  reactions, comments, shares, saves, watch time, average watch, 3-second views,
  earnings per Reel.

The **hourly** stats refresh stays the cheap read; a **daily deep pass**
(`scheduleDeepReads` in the worker) reads each gateway channel's analytics and
its recent posts' — kept whole in the Job's output for the learning loop.

## Pacing and safety

The gateway queues writes per account (`core/upload_jobs.py`): one at a time,
a random gap between them, a per-channel or per-Page daily cap (YouTube 3,
Facebook 2 by default; `PUT /<wrapper>/v1/pacing`), refused with 429 before
anything is fetched. YouTube's own **"Daily upload limit reached"** (an
unverified channel's ceiling) is recognised, fails the job as `rate_limited`
and holds that channel for 24 h. Before an upload the gateway looks for the
same title (YouTube) or caption (Facebook) posted in the last two hours and
returns that instead, so a retry after a gateway restart cannot post twice.

## Known limits (2026-10-11)

- Business Suite's Reels composer has **no AI-label control**; Meta labels
  from its own detection. Asked for, it is a warning, not a failure.
- Run headless (the default). A headful window that is hidden or on a locked
  screen stops painting, and Playwright's waits never settle.
- `core/page_actions.py` holds the ways to act on these dashboards when a
  plain click stalls — read it before adding a control.

Deleting a Facebook draft is automated now (`facebook/client.py`'s
`delete_post`: a draft row pairs "Edit post" with a dropdown holding Delete,
distinct from a published/scheduled row's Boost menu) — this used to be a
known limit and is no longer one.

## Growth engine: what reads the numbers now (updated 2026-10-11)

The lab posts and records; most of "act on what it learns" (agreed as the
next phase, 2026-10-08) is now built — but as **proposals**, not autonomous
edits. Every one of these writes nothing to a real channel or to Settings on
its own; each ends at an `approval.request` node or a dashboard/Discord
surface for the operator to act on by hand. That split is deliberate
(`tools/insights/src/portfolio.ts`): the operator's "stay conservative on
account risk" rules out a background job rewriting Settings → Publishing or a
channel's public profile unattended — these are personal accounts driven by a
bot, against the platforms' terms, and a mistake there is an account-wide ban,
not a failed job.

Shipped:

1. **Deep numbers feed back.** `insights.learn`'s scoring now carries CTR,
   watched-%, average-view-% and posting hour, not just views/likes/comments
   (`tools/insights/src/score.ts`).
2. **Channel optimiser** (`insights.optimise-channel`) proposes a
   description, tags, playlists and weak-video retitles; a workflow binds the
   proposal into `apiwrapper.youtube.channel` / `.edit` behind its own
   approval gate, and the tool's own output schema carries no name/handle
   field at all — so a channel can never be renamed from here, enforced by
   the schema rather than the prompt.
4. **Posting-hour logic** reads the audience's own active hours
   (`insights.learn`'s `bestHourLocal`) instead of a fixed slot, folded into
   the weekly brief — it informs the schedule, it does not yet rewrite it.
5. **Topic portfolio** (`insights.review-portfolio`) judges every enabled
   topic as winning / losing / too-young and proposes disable / increase /
   watch, written to `ctx.memory` under `portfolio:suggestions` for the
   dashboard and Discord — there is still no write path from a tool into lab
   settings, on purpose. `insights.growth-strategist` and
   `insights.apply-growth-plan` extend this: a weekly brief on pace toward an
   operator-set goal (subscribers, monetization, views, revenue), and a
   proposed `maxPerDay` pacing raise bounded by the platform's own safe
   ceiling (`PLATFORM_POSTING_LIMITS`) — also approval-gated, since raising a
   cap is still a trip to Settings → Publishing until a settings-write
   endpoint exists. A `diagnose-channel` → `describe-video` → `rate-video`
   chain gates the expensive model calls behind "does this channel actually
   look like a problem," so a routine weekly run on a healthy channel stays
   cheap.

Not built yet:

3. **Thumbnail and title testing** through Studio's "Test & compare".
6. **Comment handling** — reply, pin, heart. Comments are still read-only.

Adjacent, shipped 2026-10-11: **pre-publish policy review**
(`tools/insights/content-policy-review`) checks a finished video against
YouTube's Community Guidelines and the advertiser-friendly guidelines before
it posts, suggesting a text-only fix (title/description/caption) when one
would make it safe, and holds the video on a failed review rather than
posting it blind. **Account-ban tracking**
(`apps/worker/src/policy-guard.ts`) watches `PublishedPost.status` for the
platform itself flagging a post (`LOCKED` / `BLOCKED` / `REMOVED`, already
written by `social-ingest.ts` off the stats read) and alerts once, before
three or more flagged posts on one account in fourteen days reads as the
account — not the post — being at risk. Neither recovers on its own: a ban is
cleared by the operator only (`Credential.banReason` / `bannedAt` /
`banClearedAt`).
