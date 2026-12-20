# The growth loop

How the lab makes each episode from what the last ones taught, what is
trending, and one experiment at a time — and how to tell whether it is
working. ADR 0031 is the decision; this is the operator's page.

## What it can and cannot do

No pipeline can guarantee a view count. Reach is decided by the platform,
and a new channel is shown to almost nobody until it has a seed audience.
What the lab *can* do, and does here:

1. **Measure every post** — views at 1, 24 and 72 hours, likes, comments,
   watch share, posting hour (the stats readers, hourly for the first two
   days).
2. **Judge each post against the channel's own median**, not an absolute:
   a winner did 1.5× the usual, a loser 0.5×.
3. **Change one thing per episode** and name it, so the next episode can be
   told whether it worked.
4. **Read what is trending** before writing, and keep only what fits.
5. **Show all of it on one page** so you can see the curve move — or not.

Everything else — the first hundred followers, sharing to groups, replying
to comments — is by hand, and Performance says which accounts need it.

## The pipeline

Install **Sabzi Squad episode, that learns** (Automations → Templates). Its
graph in front of the idea node:

| Node | Tool | What it does |
|---|---|---|
| What worked so far | `insights.learn` | Reads the lab's own posts through `ctx.performance`, scores them, writes the lessons (keep / stop / one experiment / best hour / title and hook rules) as a 1,500-character brief. Never fails the episode. |
| What is trending | `trends.research` | **Antigravity** (with web search on) answers three region-scoped questions from the live web (the niche's trends, the songs, the formats) with citations, and writes the brief from those answers first. YouTube's most-popular chart (Google API key; 1 quota unit), Google Trends RSS (no key) and a Serper web search are supporting numbers. Without AI Mode, Gemini writes it from the charts; the output says who wrote it and what was skipped. |
| Trending songs (to listen) | `music.trending` | Apple Music's most-played chart for India plus the songs AI Mode says Reels and Shorts are using this week, each with a 30-second preview stored as an audio file. **A leaf**: nothing binds it. |

Then `idea.generate` with `learnings` and `trends` bound, and the same chain
as the plain episode: four Flow scenes through each last frame, stitch,
thumbnail, review, publishers.

What the idea node does with it, every episode:

- opens on the most striking moment, no establishing shot;
- ends looping back to the first image or line;
- keeps the episode number **out of the title** ("Part N" opens the YouTube
  description instead);
- applies the *keep* items, avoids the *stop* items;
- rides one trend only if it fits the cast — or ignores them;
- tries exactly **one** experiment, and names it in its `experiment` output.

## Reading Performance → Growth

The panel *Is it learning?* on the Performance page:

- **Episodes table** — each post's 24-hour views, the multiple of the
  channel's median on that platform, what it tried, and the verdict (won /
  average / lost / too young). Pick a series with the chips.
- **Lessons in force** — what `insights.learn` last wrote: keep, stop, the
  next experiment, the best hour so far, how many posts it judged and how
  many won. "Numbers only" means the model did not answer and the rules
  stood in. Every earlier lesson set is kept; the count shows how many.
- **Trends** — the latest brief and any sounds it named.
- **Followers** — the count per platform and its change over the period.

**What "working" looks like:** the multiple of the median trends up over
episodes, winners' experiments get kept, losers' get dropped, followers
rise. **What it does not look like:** a single viral post — that is noise
until the next one repeats it.

**The first run** has nothing to learn from and says so; the second judges
the first once it is 24 hours old. Do not read the loop before three or four
episodes.

## Facebook and other cold accounts

A Facebook Page with 0 followers gets its Reels shown to nearly nobody —
`facebook.stats` reads `blue_reels_play_count = 0` honestly. Performance
shows a **cold-start checklist** for any account under 100 followers or with
posts that have had a day and no views. The Facebook steps: complete the
Page, link the Instagram account in Accounts Center and turn on *Share Reels
to Facebook*, invite friends, share each Reel to your profile and two or
three groups in its first hour, reply to comments, post at one hour daily.
These are in-app, once, and nothing in the API replaces them.

## Ideas for today

Beside the loop rather than in it. `ideas.research` asks Antigravity — web
search on — for fresh concepts on each **topic** you keep on the **Ideas** page:
any subject, each on its own cadence (daily, every three days, weekly, or only
when asked). Save the ones worth making; dismiss the rest, and that title never
comes back. See [ideas-studio.md](ideas-studio.md).

It feeds nothing automatically, deliberately: the idea node writes each
episode from the series' own memory and the lessons above, and a queue of
human-picked concepts jumping that queue would make the experiment unreadable.
*Make a video* on an idea is the manual way to make one.

## The trending songs

`music.trending` stores 30-second previews so the Overview card can play
them. **They are copyrighted recordings for listening and choosing only.**
Putting one in a published video gets it muted or claimed by Content ID,
which is why the node is a leaf and nothing here mixes one in. If a song
fits an episode, add it in the platform's own app after publishing — that is
where it is licensed. `docs/guide/platform-compliance.md` says the same.

## Where the pieces live

- `packages/tool-sdk/src/tool.ts` — `ToolPerformance`, `PostPerformance`
- `apps/worker/src/performance-reader.ts` — the implementation
- `tools/insights/src/score.ts` — pure scoring, tested; `index.ts` the node
- `tools/research/src/trending-sources.ts` — pure parsers, tested;
  `trends.ts`, `music-trending.ts` the nodes
- `tools/idea/src/idea.ts` — `growthLines`, the `experiment` output
- `apps/api/src/social/growth.service.ts` — `GET /social/growth`,
  `GET /social/trending-music`
- `apps/dashboard/src/components/performance/growth-loop.tsx`,
  `cold-start.tsx`; `components/overview/trending-music.tsx`
