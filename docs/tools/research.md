# Research nodes

The half of the pipeline that gathers material.

| Node | Id | Credential |
|---|---|---|
| Web Reader | `web.reader` | `jina`, optional |
| RSS Reader | `rss.read` | none |
| URL Metadata | `url.metadata` | none |
| YouTube Research | `youtube.research` | `google-api-key` or `google-youtube` |
| Web Search | `search.web` | one of `serper`, `tavily` |

## A rule they share: parsers, not fetchers

Three of these could have been a library call. `rss-parser`, `open-graph-scraper`
and `@extractus/feed-extractor` all do exactly what is wanted — **and all of
them open their own sockets.**

That would take the request out of `ctx.http`, and with it the connect-time SSRF
guard, the size cap, the redirect limit and cancellation. These are nodes whose
URL routinely arrives from a webhook payload or an upstream search result, which
is precisely the case the guard exists for.

So the fetching is always `ctx.http`, and the parsing uses libraries that only
parse: `fast-xml-parser` for feeds, `cheerio` for HTML. Both are handed a string
and never touch the network.

> Two dependencies were rejected on their own merits as well: `rss-parser` was
> last published in April 2023 and its repository is gone, and `fluent-ffmpeg`
> (Phase 5) is archived with 419 open issues.

## Web Reader

Jina Reader does the extraction — rendering where it must, stripping navigation
and cookie banners, returning markdown. Building a scraping engine here would be
a large thing to maintain badly, and `browser.screenshot` already covers the
cases that genuinely need a browser.

**It checks the URL before handing it over.** `ctx.http` guards the request *this*
node makes, which goes to `r.jina.ai` — a perfectly public host. It cannot guard
the request Jina then makes on our behalf. Without `assertPublicUrl`, the node
would be a way to ask a third party to fetch `169.254.169.254` and read the
result back. The rules are duplicated from `packages/http-client` rather than
imported, because a tool may not depend on infrastructure; both copies have
their own tests.

Unkeyed works, at about 20 requests a minute. A free Jina key raises that to 500
and the node says so when it is rate limited.

## RSS Reader

RSS 2.0, RSS 1.0/RDF, Atom and JSON Feed, normalised to one item shape — a
workflow cannot tell which it read.

Three details that are not obvious:

- **XML cannot say "this is a list."** A feed with one item parses to an object
  and a feed with two parses to an array. Every accessor handles both, because
  the version that forgets works in testing and breaks on the first single-item
  feed.
- **Atom's `rel="alternate"` link is the article**; `rel="self"` is the feed. A
  reader taking the first link sends every item back to the feed.
- **An undated item survives a `since` filter.** Many feeds publish no dates at
  all, and a monitoring workflow that quietly sees nothing is worse than one
  that occasionally sees an item twice. In a sort, undated items go last —
  nothing claims they are new.

`publishedAt` is ISO 8601 or `null`, never the original string. A workflow
sorting on one would silently misbehave given `"Tuesday"`.

## URL Metadata

Open Graph, Twitter cards, canonical URL, favicon, author, published date.
Relative values are resolved against the page they came from — a workflow handed
`/og.png` has no way to turn it back into something fetchable.

Twitter's tags are `name=` in the spec and `property=` in about a third of real
pages; both are read. Capped at 2 MB, because metadata lives in `<head>`. A
non-HTML content type is refused rather than parsed into an empty object that
looks like a successful read.

## YouTube Research

**The quota model changed in 2026, and the old folklore is badly wrong.**
`videos.insert` used to cost ~1600 units of a 10 000/day pool. It now costs
**1 unit against its own 100-uploads-a-day bucket**, and `search.list` has its
own **100-calls-a-day bucket** which returns 403 when spent even with the
general pool untouched.

**Search is now the scarce resource, not upload.** The node is built around
that:

- *List channel videos* reads the channel's uploads playlist
  (`playlistItems.list`, 1 unit, general pool) instead of searching it. Same
  answer, roughly a hundredth of the scarce budget.
- A quota failure names **which bucket** ran out. From the status alone a spent
  search bucket is indistinguishable from a general quota problem, and the two
  have completely different answers.
- `searchQuotaSpent` is reported on every run, because nothing else will tell an
  operator they are eating a hundred-a-day allowance.

A search returns ids and titles but no numbers, so one `videos.list` enriches the
whole page for a single unit.

**Either credential works, and the API key is preferred.** It reads public data
without spending the OAuth grant and needs none of the publish scopes, so someone
who only wants research need never connect their channel.

Counts are `null` when hidden, never `0` — a channel that hides its like count is
not a channel with no likes, and a model told "0 likes" will say so.

## Web Search

Unchanged as a node; it gained two engines.

| Engine | Free tier, 2026-08-28 |
|---|---|
| **Serper** | 2 500 searches, granted once, no card. The default. |
| **Tavily** | Returns extracted prose rather than HTML snippets — the right fallback when the next node is a model. |

Each engine has its own credential field, shown only for the engine selected.
A single field cannot work — a credential field names exactly one type — and
generating one per provider keeps the list derived from `SEARCH_PROVIDERS`.

Tavily never asks for its two-credit `advanced` depth: a node running on a
schedule should not quietly spend double.

## Trends Research

`trends.research` — what is trending right now, kept to what fits one
channel, as a brief `idea.generate` binds to its `trends` input
([growth-loop.md](../growth-loop.md)).

**Antigravity writes the brief, with Google's own grounded search on**
(`briefBy: antigravity`). The charts below are the facts it is given; the
grounding fills in what this week's web says that a chart lags. The node draws
an `antigravity` pool slot.

Google AI Mode used to be the source here, through the gateway's
`POST /google-ai-mode/v1/latest`. It is gone, with the rest of the gateway's
text nodes: it was off by default anyway, because the Chrome extension driving
it spent 2026-09-15 reconnecting every five seconds and answering 503 to half
the requests. **The brief no longer carries per-source citations** — Antigravity's
grounding metadata is not parsed back, so `sources.aiMode` is gone and what the
brief cites is the charts below, which are named and dated.

Supporting numbers, each optional and each recorded in `sourcesSkipped`
with the reason when it fails:

| Source | Needs | Cost |
|---|---|---|
| YouTube `videos.list chart=mostPopular` for the region, filtered to `maxVideoSeconds` | a `google-api-key` credential | 1 quota unit from the general pool — **not** `search.list`'s 100-a-day bucket |
| Google Trends daily RSS (`trends.google.com/trending/rss?geo=IN`) | nothing | free |
| Serper web search for viral Reels formats this week in the niche | a `serper` credential | one search |

When no model answers, the brief is the raw signals (`briefBy: rules`). If no source answered, the brief says so and names an
evergreen angle. The node never fails the episode for a missing source.
Performance → Growth shows who wrote the brief and what was skipped.

## Trending Ideas (`ideas.research`)

A day's worth of fresh concepts for one niche, for the Overview page's
**Ideas for today** panel — not for a run. Antigravity is asked with web
search on, so it has read the week before it invents anything, and comes back
with `ideas[]` (title, hook, story, emotion, food, payoff, loop and a
ready-to-use `videoPrompt`) plus `researched[]`, what it found was working.

The worker's daily sweep writes one Job per enabled niche after the hour set
per topic on the **Ideas** page, each on its own cadence, gated on the last *attempt* — a niche whose research
failed this morning fails once and says so once. The titles already on the
list are sent as `avoid`, and the recording step skips any title the niche
already holds in any status, so a dismissed idea does not come back.

Nothing binds to it. The idea node still writes each episode; this is reading
matter for a person choosing what to make next.

## Trending Music

`music.trending` — Apple Music's most-played chart for a storefront is the
ranked list (`namedBy` on each track). The Google AI Mode question that used to
add what the platforms are actually riding is gone with the rest of the
gateway's text nodes; the node is plain HTTP now and takes no pool slot at all.
Each track gets a 30-second preview looked up on iTunes (Deezer as
the fallback), fetched through `ctx.http` and stored as an audio artifact so
the Overview page can play it.

A chart read is tried twice inside the tool (45 s each, 5 s apart) and the
tool retries three times a minute apart: on 2026-09-15 Apple's CDN did not
answer from the server for about a minute, and a 20-second read with a
13-second retry turned that into a failed job.

**The previews are copyrighted recordings for listening and choosing only.**
The node is a leaf in every template; nothing mixes a preview into a video,
and the `licence` field on every result says so. A song that fits goes in
through the platform's own app after publishing, where it is licensed.

## Rate limits, in one place

| Service | Free limit | `Retry-After`? |
|---|---|---|
| Jina Reader | ~20 req/min unkeyed, 500 with a free key | not documented |
| Serper | 2 500 one-time | no |
| Tavily | ~1 000 credits/month, 100 req/min | **yes** |
| YouTube | 10 000 units/day + 100 searches/day + 100 uploads/day | no |

## Security notes

- Every outbound request goes through `ctx.http`.
- `web.reader` additionally refuses a private target before delegating to Jina.
- `url.metadata` and `rss.read` rely on the connect-time guard, which re-checks
  every redirect hop.
- **Known limitation, shared with the browser nodes:** a *hostname* that resolves
  to a private address is not caught by `assertPublicUrl`, only a literal one.
  The resolution happens inside Jina, where this process cannot intercept it.


## music.inspire

Reads a song's feel — what it is about, its emotion, energy, instrumentation
and vocal style — through Antigravity with web search on, and writes an
original music-generator prompt and original lyrics (verse, chorus, verse 2)
in that spirit. It never quotes or paraphrases the song, and never names the
song, the artist, a brand or a person: its lyrics are copyrighted, a track
using them is claimed, and a named source makes a generator imitate it.
`parseInspiration` strips the source's names from anything that slips through.
Used by the editor's Music tab (*Make a track like this*).
