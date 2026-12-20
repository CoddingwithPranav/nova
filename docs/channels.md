# Channels: comparing accounts on one platform

Performance → **Channels**. One row per connected social account, over the
page's window, with what it earned and how it sits against the others on its
platform. The page's job is to make "which channel is worth feeding" obvious;
it does not act on the answer.

## A channel is a credential

Every publish node already names its account through a `credential('<type>')`
field, and every `PublishedPost` already carries that `credentialId`. So a
second YouTube channel is a second `google-youtube` credential and nothing
structural — the node picks one, the pacing keys on it, the posts attribute to
it. What this page adds is identity and comparison.

`Credential.category` is the grouping — "sabzi", "cartoon", "shorts" — set on
the credential in Settings → Integrations. It is descriptive and **never routes
a publish**: a node names its channel outright, because "post this to the
cartoon channel" reading differently after someone retypes a label is how you
publish to the wrong account.

## Comparison stays within a platform

A YouTube view and a TikTok view are not the same event, and one table sorting
them together flatters whichever platform counts most loosely — the mistake
that would get the wrong channel dropped. So `GET /social/channels` groups by
platform, and each channel's **standing** is measured against the median of its
own platform's cohort:

- **Ahead** — at or above 1.5× the cohort median in views.
- **Behind** — at or below 0.5×.
- **Even** — in between, *or under five posts in the window whatever the
  numbers*. Calling a channel with two posts a loser is noise dressed as a
  verdict, and the operator is being asked to decide whether to drop it.

`WINNER_AT` / `LOSER_AT` are the same constants the Growth panel scores an
episode with, shared from `packages/shared/src/social.ts` rather than
duplicated: two scales would have an episode called a winner sitting on a
channel called behind, for the same ratio.

The **median** is a median, not a mean. One video that went wide must not stand
in for a channel that is otherwise flat.

## Earnings

YouTube's Analytics API supports revenue metrics for **channel** reports — not
only content-owner reports, which is what most of the internet says. They need
a third grant, `yt-analytics-monetary.readonly`, on top of the analytics one.

**A channel outside the Partner Program is refused with a 403.** That refusal
*is* the reading: `youtube.analytics`'s Earnings operation returns
`monetized: false` with no rows rather than failing. Losing an episode over a
channel that simply does not earn yet would cost more than it gives.

A missing scope answers 403 too, and is checked first and on its own — its
message ("insufficient authentication scopes") says nothing about permission
or monetisation, so a refusal test misses it. Reporting that case as "not
monetised" would quietly zero a channel that earns; instead the node fails
naming the fix. **Every channel connected before earnings existed must press
Connect again** — the scope is only issued at consent. Integrations shows a
banner on such rows (`missingOAuthScopes`).

RPM is derived — revenue ÷ views × 1000 — because the API has no `rpm`
metric; `cpm` counts ad impressions, not views.

### How it is read and stored

One Earnings Job per YouTube channel per day, written by the scheduler
leader's stats pass (`apps/worker/src/stats-refresher.ts`) — an ordinary Job
(ADR 0024), through admission and the account's quota. The window is 28 days
ending **three days back**, because YouTube's revenue data lags; asking for
yesterday returns zeros that look exactly like a channel that stopped earning.

The reading lands on `AccountMetricSnapshot` beside followers — the same thing,
one dated reading of an account's own numbers — as **integer micros**, because
money must not be a float. `monetized: false` is recorded, not skipped: every
pass would otherwise ask again, and the page could not tell "earns nothing"
from "never looked". The worker records it *after* the job's completion write,
never inside it (`revenue-ingest.ts`): the quota is already spent, and a
failure to record must not fail and so retry the report.

## Editing a channel

From the phone's channel screen, *Edit channel* (`channel/edit`) changes the
channel on the platform itself. It only appears for a channel the lab drives
through the gateway.

- **Suggest from the idea.** `POST /social/channels/:id/profile/suggest`
  queues two bare Jobs, both drafted from the topic that posts there.
  `antigravity.chat` writes the name, handle and description as JSON, which
  `parseSuggestedChannelText` reads and trims to each platform's limits.
  `apiwrapper.image` (Gemini) draws a square picture with no text.
  Every field stays editable, and *Choose photo* replaces the picture from
  the phone's library.
- **Apply.** `POST /social/channels/:id/profile` runs one Job of the
  platform's own tool, and the tool reads the change back:
  - YouTube: `apiwrapper.youtube.channel` (`operation: update`, through
    Studio). YouTube itself allows two name or handle changes in 14 days.
  - Facebook: `apiwrapper.facebook.profile`, which sets the bio (255
    characters), the profile picture and the cover on the Page's own
    profile, acting as the Page.
- **A Page's name is not changed here.** A rename is Meta's review, done
  from the Page's settings, and the gateway has no route for it, so the API
  refuses it with that reason instead of sending a field that would be
  dropped.
- **The lab's name for the channel** follows only a completed YouTube
  rename: `POST /social/channels/:id/profile/settled` with the job id.

## What the page does not do

It does not retire a channel. A **Behind** badge and a sentence pointing at
Settings → Publishing is the whole action. A season of bad luck should not be
able to end a channel while nobody is looking; that is the operator's call,
made by flipping the channel's switch (`docs/publishing-switches.md`).

The bars are one hue. This design system has a single accent by construction
(`docs/appearance.md`), the channel is named on the axis, and a categorical
ramp would invent a meaning the palette does not have. Standing is a word and a
border, never a colour alone.

## Known limits

- **Different content confounds the comparison.** Two channels running
  different series are compared on channel *and* content at once. A template
  publishing the same video to two channels with different titles would be a
  real A/B for one generation's cost; not built.
- **Revenue is YouTube only.** Meta and TikTok expose nothing comparable
  through their APIs; those rows show a dash, and `monetized` stays null.
- **Followers gained needs two readings** inside the window. One reading
  differenced against itself is "gained nobody", not "not known", so a channel
  with one reading shows a dash.

## Standing: does YouTube still have the channel

Eight channels were terminated on 2026-11-05 — AnimeDrift, BuildBig,
GeleeMagic, LittHam, OddlyReal, SnackGroove, WildVista, WildyPop — under
YouTube's **Spam, deceptive practices and scams** policy (what Studio's appeal
page names; the public page says only "terminated for violating YouTube or
Google's Terms of Service"). Google signed the owning accounts out, so the lab
read every one as "signed out — sign in again", and the post-level policy guard
never saw it: the posts still read `LIVE`.

So the worker's leader reads each channel's **public page**
(`www.youtube.com/channel/<id>`, no session, through the guarded client) every
six hours, gated on the last attempt (`apps/worker/src/channel-standing.ts`):

- The verdict is `metadata.standing` on the channel's credential —
  `live | terminated | gone | unknown`, YouTube's own words, `checkedAt` and
  `since`. `readYoutubeChannelPage` (`shared`) reads it off `ytInitialData`,
  tested against captured pages in `packages/shared/fixtures/youtube-channel/`.
- **Terminated or gone benches the channel** (`bannedAt`, reason starting
  `Removed from YouTube:`), so admission skips every post to it, and the phone
  gets one alert per channel per state. `unknown` — a page it could not read —
  changes nothing.
- A channel read live again (an appeal accepted) clears **only its own bench**;
  one the operator or the policy guard set stays until a person clears it.

In the gateway, Studio's `/channel-appeal` page is a `channel_terminated`
error (422) naming the policy, never "Studio did not open".

**What a termination means for the account:** the owner "is prohibited from
using, possessing, or creating any other YouTube channels" (YouTube's
circumvention rule), and that covers the owner's other channels too. A channel
created on that Google account, or by that person, is circumvention and is
terminated in turn. Appeal from Studio within a year — at most two appeals.
