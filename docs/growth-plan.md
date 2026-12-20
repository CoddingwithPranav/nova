# The growth plan

What the lab should do next to earn and to grow, and why. A plan, not a
feature page: nothing below is built unless it says so. The growth loop
that exists today is [growth-loop.md](growth-loop.md); the proposal tools
that shipped on 2026-10-11 are in [browser-publishing.md](browser-publishing.md)
("Growth engine: what reads the numbers now").

Four inputs, written down on 2026-11-07:

1. **A study of ViralMint** (`openclaw-easy/ViralMint`, AGPL-3.0, commit
   `8f6511e`), the most complete open-source vidIQ alternative — what it
   measures, and what the lab's loop is missing.
2. **A ranking of AI businesses** from a YouTube video the operator
   pasted — where the lab's effort should go beyond the channels.
3. **An AI-services playbook** from a second video — Meta Ads, AEO and
   ghostwriting sold to businesses, found by signals and reached with a
   Data-Insight-Question message.
4. **A stick-figure story pipeline** — a book of moral stories turned into
   code-drawn narrated videos by an AI coder and a local narrator.

## Why the growth loop is a shell today

- **No measured outside signal.** `ideas.research` and `trends.research`
  ask Antigravity with web search on and get prose back. The lab never
  learns "this Short did 14× its channel's median" — the one number vidIQ
  and ViralMint are built on.
- **The learning is not wired in.** `idea.generate` takes `learnings` and
  `trends` (`tools/idea/src/idea.ts`), but no template and not `topicGraph`
  binds `insights.learn` or `trends.research` to them. The channel
  automations never see what the loop learnt.
- **It only learns from its own posts.** Scored against the channel's own
  median, which on new, low-view channels — eight of them terminated on
  2026-11-05 — is too little to learn anything from.

## Part 1 — measured outliers (from ViralMint)

### How ViralMint works

**scout → outlier score → download → per-video breakdown → cross-video
formula → generator prompt.**

| Piece | What it does | Take it? |
|---|---|---|
| Outlier score | A channel's uploads playlist (last 50) → `videos.list` → `views / median`. ≥3× outlier, ≥5× strong, ≥10× breakout, ≥20× monster. | **Yes** — the core, and it spends no search quota. |
| Shorts-only baseline | Reads the `UUSH` (Shorts), `UULF` (long) and `UULV` (live) playlists instead of `UU`. | **Yes.** `youtube.research`'s `listChannelVideos` reads `UU`, which mixes Shorts and long-form into one median. |
| Search demand | YouTube's free autocomplete (`suggestqueries.google.com`, `client=youtube`), expanded with how to / what is / best / why / tips. | **Yes** — free, no key, through `ctx.http`. |
| Per-video breakdown | Whisper transcript → JSON: hook, structure, tone, retention risks, seven 1–10 scores, and a format-only `recreate_prompt`. | **The idea.** Our videos are mostly visual; `ideas.reel-inspire` already sends a whole video to Gemini — reuse that path. |
| Viral formula | ≥3 breakdowns → hook patterns, structure, tone, ideal length, content gaps, each with a confidence that rises with how many videos share it. | **Yes** — what should feed `idea.generate`. |
| Comment mining | Top 30 comments by likes → what the audience wants more of. | Later. |

### What not to copy

- **Fallbacks that invent numbers** — `volume_index: 50` and
  `competition_index: 50` when a lookup fails, so a failure reads as data.
- **`search.list`'s `pageInfo.totalResults` as "competition"** — a
  meaningless estimate, and it spends the 100-a-day search bucket.
- **No age adjustment** — a two-year-old video and a two-day-old one are
  divided by the same median.
- **Arbitrary weights** — the virality score's 30/25/20/15/10 and its "1M
  views = max" caps are not calibrated against anything.
- **Its quota model** (upload 1600, search 100, in memory) predates YouTube's
  2026 buckets.
- **pytrends and TikTok session cookies** — unofficial scraping, the latter
  against TikTok's terms.
- **Its code.** It is AGPL; reimplement the ideas.

### The build, in order

1. **`youtube.outliers`** (`tools/youtube`). A topic keeps a watchlist of
   competitor channels. Per channel: `channels.list` → the `UUSH` playlist
   → `videos.list`; median over videos at least 3 days old; mark ≥3×.
   About 3 units of the general pool per channel and zero `search.list`.
   Scoring is a pure function tested against a captured response. The
   worker records the result as rows after the job completes, as
   `ideas-ingest` does — the database, not Redis, holds it.
2. **Break down the top outliers** through the `reel-inspire` Gemini path:
   a format brief (hook, beats, pacing, the movement that is the joke) under
   a format-only rule — never the wording, never the characters.
3. **A formula per topic** from ≥3 breakdowns, with confidences.
4. **Wire it in.** `topicGraph` binds the formula to `idea.generate`'s
   `trends` and `insights.learn` to `learnings`.
5. **`youtube.suggest`** puts real search phrases into titles and tags.

**The risk.** The 2026-11-05 terminations were *spam, deceptive practices
and scams*. Copying outlier formats at volume is what YouTube reads as
reused or repetitious content, so the format-only rule, `ORIGINALITY_HINT`
and the safety screen stay as strict as they are.

## Part 2 — where the effort goes (the business ranking)

The ranking is one video's opinion, not data. Read against what the lab
already has:

| Tier | Business | What the lab has | What is missing |
|---|---|---|---|
| S | **AI organic dropshipping** — free social content sells a product, no paid ads | The whole organic engine: idea → Flow video → review → YouTube/Facebook posting, pacing, Performance, the growth loop | Everything about the product: no store, catalogue, supplier, order or fulfilment. And the videos are entertainment, not product videos — a product reel is a different format. |
| S | **Digital products** — ebooks, courses, templates; no fulfilment | **Built.** `product.*` (docs/tools/product.md): problem finder → outline → workbook/template/mini app → layout → quality → package (storefront listings, Etsy limits) → promo pictures and posts | Selling. Listings are made and posted by hand; no storefront account, no sales numbers back into the loop, no product promo running on the channels. |
| B | **AI copywriting** for local businesses | Antigravity writes everything; `email.send` | A client workflow — brief in, humanised copy out, a review. Mostly sales effort, not code. |
| B | **Custom AI agents** for local businesses | Nova, MCP, `claude.code`/`codex.code` sandboxes, the workflow engine itself | A way to hand a client their own agent. Sales-heavy; good experience. |
| C | **AI YouTube automation** | **What the lab mostly does today** — fifteen channels | The ranking's warning is already true here: eight channels terminated, and monetisation is hard on low-effort AI content. |
| D | AI influencers | Character sheets, Flow, a cast that holds across episodes | Only as marketing for something else — not a business on its own. |

### What follows from it

1. **Point the channels at something that earns.** The lab is strongest at
   organic content and weakest at selling. The cheapest move is to make
   the content sell the **digital products the lab already makes**: a
   product reel per product (`product.promo` already photographs the cards),
   posted by the existing publishers, linking to the listing.
2. **Close the digital-product loop before starting dropshipping.** No
   inventory, no supplier risk, and everything up to the listing is built.
   Missing: a storefront the lab can publish to (or a kit for posting by
   hand, as the upload kit does for videos), and sales coming back as
   numbers through `ctx.performance` so `product.improve` learns from what
   sold, not only from what it judged.
3. **Dropshipping is a later, separate project.** A store, a catalogue, a
   supplier, product-video formats and order handling — none of it exists,
   and it carries money and customer risk the channels do not. Decide after
   the digital products sell.
4. **Keep the channels, with Part 1.** The outlier work makes the channels
   better; it does not make them a business on its own, which is the
   ranking's point about YouTube automation.
5. **Copywriting and agents are services**, sold by a person. The lab
   supports them as tools; it does not need a pipeline for them first.

## Part 3 — selling AI services (the agency playbook)

A second video the operator pasted: pick a high-demand, low-supply service
that makes a business money — **Meta Ads creative, AEO (AI Engine
Optimisation: being the answer ChatGPT, Gemini and AI Overviews give) and
ghostwriting for personal brands** — then build credibility, reach out on a
signal and sell on a consultative call. This is the B-tier "copywriting" and
"custom agents" rows of Part 2 made concrete. Again one video's advice, not
data.

| Step | The playbook | What the lab has | What is missing |
|---|---|---|---|
| Pick the service | Meta Ads, AEO, ghostwriting | Ads: image routes, Flow video, `product.promo`'s exact-size cards. Ghostwriting: Antigravity, `ctx.memory` for a client's voice. AEO: Antigravity with web search can ask the engines the client's questions. | An **AEO audit** node: ask the engines a client's buyer questions, record who is named and cited, repeat monthly — a measured number, like Part 1's outliers. A **ghostwriting** pipeline per client (voice sample → drafts → review gate). |
| Credibility | A quick site with AI-made samples (the video: Claude + Hostinger) | `claude.code` builds a site in a sandbox with a preview; the product and video nodes make the samples | Hosting the site outside the lab (the lab is not publicly reachable on purpose). Samples are labelled as samples — never presented as client work or with invented testimonials. |
| Find who needs it | Signals of need, e.g. a role open for weeks | `product.problems` finds pains with quoted evidence; web search; `ctx.http` | A **lead finder**: businesses with a signal (a long-open marketing or content role, no answer in AI engines for their category, stale ads), each with the evidence linked. From public pages and search — not LinkedIn scraping, which is against its terms. |
| Outreach | **Data → Insight → Question (DIQ)**: one fact about *them*, what it means, one question | Antigravity writes; `email.send` sends | A **DIQ drafter** whose data line must cite the lead's own evidence — no fact, no draft. Sent by a person, one at a time, from the approval card, the way posts carry an upload kit. Never bulk cold email: spam law (India's DPDP Act, CAN-SPAM, GDPR) and sender reputation both say no. |
| Pipeline | Calls, follow-ups | **Workboard** — a board per lead stage, a card per lead | Nothing to build first: run it on Workboard by hand. |
| The call | Consultative; the service as a cheaper alternative to a full-time hire | Nova can prepare a call brief from the lead's evidence | A brief node, later. |

### What follows from it

1. **AEO is the best fit for the lab.** It is measurable (named or not,
   cited or not, month over month), it reuses Antigravity with web search,
   and the audit is the sample: the first report a prospect sees is about
   their own business.
2. **Build the lead finder and the DIQ drafter as approval-gated nodes**;
   keep sending human. The lab's rule that a proposal reaches the operator
   and is never sent unattended applies here as it does to the channels.
3. **Ads creative and ghostwriting reuse what exists** — they need per-client
   memory and a review gate, not new generation.
4. **This is sales work first.** The lab can find, research and draft; a
   person makes the call. Start with ten hand-picked leads before building
   anything.

## Part 4 — stick-figure stories from a book

A pipeline the operator was sent: a book of moral stories → a master
prompt summarises each story into stick-figure narration → the model
decides the cast → generated code draws the characters → an AI coder writes
each chapter's scene code against them → a local narrator reads it → a
batch program compiles, runs and joins it with ffmpeg → publish. The pitch
is that simple animation is what is getting the views, and drawing it in
code is free.

### What the lab already has

| Step | Already there |
|---|---|
| Summarise into narration | `story.bible` and `audiobook.story` write stories and narration in passes; `ctx.memory` stops repeats. |
| Decide the cast, then hold it | ADR 0035: a cast is fixed once and reused — the same rule, for code-drawn characters instead of Flow. |
| Characters and scenes in code | The local skills `code-story-video` (stickman-video-director, Three.js, Kokoro) and `faceless-shorts` (*Stick Story*), and `cutout-cartoon-shorts` — proved on the laptop, not in the lab. |
| An AI coder per chapter | `claude.code` / `codex.code` in sandboxes, with previews. |
| Local narration | `tts.kokoro`, `tts.piper`; ffmpeg `voiceover` with captions (the VeggieTale narrator switch). |
| The batch program | The workflow engine. A chain of Jobs with retries, checkpoints and *Retry failed nodes* is that program, and a scheduled run is "launch the process". |
| Publish | The review gate, the upload kit, the Studio publishers. |

### What is missing

1. **Reading a book.** No node takes an EPUB or PDF and splits it into
   chapters. A `book.chapters` node: file in, chapters with titles and text
   out, stored as rows so each chapter is claimed once (as `ideas.next`
   claims an idea).
2. **A code render as a Job.** The stick-figure renderers live in skills on
   the laptop. Either the scene code is generated against a **fixed
   renderer** — a library of characters, poses and moves that the model only
   *calls*, the way a `ProductDocument` is typed blocks that code draws — or
   the coder writes free code in a sandbox. The fixed renderer is the one to
   build: free code per chapter fails differently every run, and a timeline
   of named poses can be checked before anything renders.
3. **A cast sheet for code characters** — the code-drawn equivalent of
   `apiwrapper.character`, remembered per series.

### Two warnings

- **Buying an ebook is not a licence to adapt it.** A purchased book's
  retelling is still a derivative work, and Content ID and copyright strikes
  follow it. Use **public-domain** collections — Aesop, the Panchatantra,
  the Jataka tales, the Hitopadesha, Grimm — or the lab's own stories.
- **A templated stick figure from a book, at volume, is what YouTube
  demonetises** — mass-produced, "inauthentic" content — and the eight
  terminations show how the platform reads a lab posting at volume. Each
  video needs a real point of view: the lab's own retelling, its own
  ending's lesson, a different moral angle — not a summary read aloud over
  the same rig. One story a day, reviewed, not a book a day.

## Open questions for the operator

- Which storefront for digital products (Gumroad, Payhip, Etsy, Lemon
  Squeezy), and does the lab publish to it or prepare a kit to post by hand?
- Should some channels carry product reels, or should a product get its own
  channel?
- Is dropshipping on the table at all, given payment, supplier and refund
  handling?
- Part 3: which one service first (AEO, Meta Ads or ghostwriting), and
  which city or industry the first ten leads come from?
- Where does the credibility site live — the lab has no public hosting on
  purpose?
- Part 4: which public-domain collection first, and on which channel —
  an existing one or a new one?
- The competitor watchlist for Part 1 — chosen per topic by the operator,
  or found once by one `search.list` call a day?
