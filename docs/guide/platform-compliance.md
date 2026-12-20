# Publishing generated content without getting the account restricted

What actually happened on 2026-09-13, and what the lab does about it.

## What happened

Three runs of the Hindi dance template published the same generated clip to
YouTube, Instagram, Facebook and TikTok within one second of each other,
three times in an hour, on accounts that were days old. The Reels were live
and read back with views at 13:30 UTC. At 14:10 Facebook stopped returning
the videos (*Cannot call API for app … on behalf of user …*) and Instagram
answered every read with `API access blocked` —
Meta's OAuthException code 200, which is the message an app gets once Meta
has **restricted the app** for a policy violation. The lab had classified it
as "missing a permission" and told the operator to reconnect, which changes
nothing. The fix is at developers.facebook.com → the app → *Alerts* /
*Required actions*: an app administrator answers what Meta names there.

YouTube was a different story, and a simpler one. The uploads were private
because every template asked for `private` — a safety default from before
the review gate existed. Google *can* lock uploads from a Cloud project that
has not passed the [API compliance
audit](https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits),
so the lab now reads each video back and reports the privacy YouTube actually
set; on 2026-09-13 a `public` upload from this project read back public. The
templates now ask for `public` after the review.

## What no code can do

Nothing here evades a platform's classifier, and nothing should try. A
spam signal is a spam signal because it is what spam does; the way past it is
to stop doing what spam does.

## What the lab does

**Labels the content everywhere the API allows.** YouTube gets
`status.containsSyntheticMedia: true` on every upload (`syntheticMedia`, on
by default). TikTok gets `is_aigc: true`. Meta has no API flag, so every
Instagram and Facebook caption the idea node writes ends with *Made with
AI.* An undisclosed synthetic video is what the platforms call deceptive; a
disclosed one is a category they have a policy for.

**Never posts the same file everywhere at once.** After approval a run's
posts go out one at a time, in the order and spacing set in **Settings →
Publishing** — by default YouTube, then Facebook, Instagram and TikTok, ten
minutes apart — and that page is the only place the timing lives; a
publisher node has no delay of its own (ADR 0026). A held post waits in the
queue with `scheduledFor`, holding no worker and no reservation, and the
canvas shows a countdown to its slot. An account that has already made its
posts for the day is **skipped** for that run: the node says *Daily limit —
skipped* with when it has room again, Discord is told, and the Run button
and the approval card warn before the run gets there.

**Writes each platform its own caption.** `idea.generate` returns
`captions.youtube`, `captions.instagram`, `captions.facebook` and
`captions.tiktok`, worded differently: a description whose first line stands
alone, a Reel caption with a few hashtags, a Facebook line that ends in a
question, a short TikTok one. The templates bind those, not the one `caption`.

**Puts a person in front of every publish** — the review node, on the
dashboard or in Discord, with the rendered file attached. A run nobody looked
at is not published; the timeout fails it.

**Records what the platform did.** A post the stats reader finds removed or
blocked is marked so on the Performance page (`Removed`, `API blocked`,
`Locked private`), with the reason, instead of a card that quietly stops
counting.

## What you do

- **Cadence.** Two or three posts a day per account at most, hours apart,
  and never three in an hour on a new account. A new Page or a new Instagram
  account with no followers posting AI video every twenty minutes is the
  exact profile the systems are built to catch. The scheduler enforces the
  floor whatever gets approved: no account posts twice within the minutes set
  in **Settings → Publishing** (10 by default), nor more than its posts per
  day (2) in 24 hours. A publisher over either waits `QUEUED` with "Held for pacing" and
  the time of its next slot (ADR 0026). The Page's daily post and a Reel
  share the Facebook account's two.
- **Add something a generator did not.** The narrated Shorts exist for this:
  a voice, the words on screen, a hook and a question are what a watched
  Short has. A raw ten-second render with a caption is what a spam account
  posts.
- **Answer the platform.** When an app is restricted, the Required Actions
  page is the whole path back; a strike on a channel has an appeal form.
  Do not publish to that platform again until it is cleared — the templates'
  review text says so, and `instagram.stats` / `facebook.stats` will keep
  reporting `BLOCKED` until it is.
- **Keep the account ordinary.** Follow people, reply to comments, post
  something that was not generated. An account whose only activity is API
  uploads reads as a bot because it is behaving like one.
- **Verify the YouTube channel** at youtube.com/verify. Until then every
  custom thumbnail is refused and the video goes out with a frame YouTube
  picked — the single biggest click-through loss on a Short's shelf.

## How to tell what you are looking at

| Symptom | Cause | Where |
|---|---|---|
| Instagram posts marked *API blocked*: *API access blocked.* | Meta restricted the **app** | developers.facebook.com → app → Alerts |
| Facebook Reels marked *API blocked*: *Cannot call API for app … on behalf of user …* | The same restriction, in Facebook's words. The Reel may still be up — the lab cannot see it | The Page itself, and the app's Alerts |
| `facebook.stats` records a Reel as *Removed*; the permalink 404s | Meta took the post down, or someone deleted it | The Page's Support Inbox names the policy |
| `youtube.publish` warns *YouTube set this video to private* | Unaudited API project locked it | The audit form in the warning |
| *Custom thumbnails require a verified channel* | The channel is not phone-verified | youtube.com/verify |
| A Reel publishes but shows 0 plays forever | Insights not ready (first 15 minutes), or a missing `read_insights` scope | The job's WARN line says which |
| TikTok refuses everything but `SELF_ONLY` | The app is not audited | TikTok developer portal |
