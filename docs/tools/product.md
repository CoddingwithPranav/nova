# Digital products

Ten nodes that make a digital product from a niche: find a problem people pay
to solve, design the product, write it, print it, check it, improve it,
package it and promote it. Package `tools/product`, category `product`. The
template **Digital product factory** wires them end to end.

**The model writes content; code draws the page.** A product is a
`ProductDocument` (`packages/shared/src/product.ts`), a list of typed blocks:
text, list, checklist, exercise, table, tracker, callout, quote, notes and
pagebreak. It is never HTML from the model. So:

- every product prints with the same layout;
- switching theme is a re-run of `product.layout`, seconds long, with no rewrite;
- the quality checker counts exercises instead of guessing at markup.

Every word comes from Antigravity (`askAntigravity`, pool `antigravity`).
Pages and pictures are drawn by `print.ts` and `promo.ts` and photographed by
Chromium (`renderHtmlToPdf`, `screenshotHtml` in `packages/browser`).

| Node | In | Out |
|---|---|---|
| `product.problems` · Customer Problem Finder | niche, audience, sources | `problems[]` with quoted evidence, links and pain and pay scores 1–5; `top`. Web search on. Remembers what it found per niche (`product:problems:<niche>`), so a scheduled run finds new problems. |
| `product.outline` · Outline Generator | `problem` (bind `top`, or type prose), format, sections | `outline`: title, promise, audience, transformation, sections with goals, bonuses, price and its reason |
| `product.workbook` · Workbook Generator | `outline`, depth | `document`, `preview` (HTML), `stats`. One question per part, checkpointed per part, so a retry resumes where it stopped (ADR 0023). |
| `product.template` · Template Generator | kind (planner, tracker, budget, habit…), topic or `outline` | `document`, `preview`, `spreadsheets[]`: every table and tracker as a CSV |
| `product.miniapp` · Build Mini App | idea, optional `outline` | one self-contained offline HTML app (inline JS, localStorage). It previews in the dashboard sandbox. Multi-file apps belong to the coding-agent nodes. |
| `product.miniapp.fix` · Fix Mini App | `app` (the HTML file), `problem` | the whole app with that fixed — same look, features and `localStorage` keys, so saved data still loads. What *Fix a bug* on a saved app runs. |
| `product.layout` · PDF Design / Layout | `document` or an HTML file; theme, fonts, brand colour, page size, cover (+ image), contents, page numbers | `pdf`, `html`, `pages`. No model call. |
| `product.quality` · Quality Checker | `document` or HTML file, `outline`, `passScore` | `decision` **PASS / REVISE** (edges route on it), `score`, `issues[]` each with its fix, `document` passed through |
| `product.improve` · Improvement Agent | `document`, `report` (issues), `decision`, `feedback` | `document` with only the flagged parts rewritten, `changes`, `lessons` |
| `product.package` · Packaging | `outline`, `document`, `files`, storefronts, licence | `listing` (and one per storefront, with Etsy's limits enforced), `bundle` (zip with README and LICENCE), `kit` |
| `product.promo` · Thumbnail / Post Generator | `outline`, optional `listing` and background image, formats, platforms | `images[]` at exact sizes (1280×720, 1080×1080, 1080×1350, 1080×1920, 1000×1500), `kit`: one post per platform |

## Saved apps (2026-09-29)

Under every mini app — the Tools run, Files, Nova's results, on the web and the
phone — the lab asks **Save this app?**. A saved app is a `saved_app` row
pointing at the artifact, and saving also marks it `kept`, so the Bin never takes
it. The list is shared: the phone's Home → **Apps** and the web's **/apps**.

- **Performance.** The HTML is the artifact's own `/content`, immutable and cached
  for a year; nothing is re-fetched once read. The phone downloads each saved app
  to its documents (`lib/apps/cache.ts`) — on save, and in the background for any
  missing — so an open reads a local file: instant, and offline. The web's Apps
  page is plain cards (no app runs until it is opened) and prefetches an app's
  HTML on hover.
- **Its data survives.** On the phone each saved app runs at an origin of its own
  (`https://app-<savedAppId>.nova.local/`), so its `localStorage` persists and is
  kept apart from every other app. On the web the player keeps the sandbox
  (`allow-scripts`, never `allow-same-origin`), where `localStorage` throws, so
  `withAppStorage` (`shared`) puts a small in-memory `Storage` in first, seeded
  from the last save and posting changes back to the page, which keeps them under
  `nova.app.<savedAppId>`. Both are keyed by the *saved app*, not the file, so a fix
  keeps the data.
- **Fix a bug.** Say what is wrong; `POST /saved-apps/:id/fix` queues
  `product.miniapp.fix` as an ordinary Job (it spends a generation, so both clients
  confirm). The result is taken up on the next read of the list — `settleFixes`,
  a conditional swap — so a phone closed before it finished still gets it. The
  version before is kept for **Undo**; a failed fix leaves its reason on the app.

## How quality is checked

`product.quality` runs two kinds of check.

The counted rules come first, in `ruleIssues`:

- no introduction;
- a workbook or planner with nothing to fill in (critical);
- two parts with the same heading;
- a near-empty part;
- placeholder text left in (critical);
- a part the outline promised that the document does not have;
- too little content for what it promises.

Each rule costs points (critical 25, major 8, minor 2) off the model's own score.

The model then reads the document **and looks at it**: up to six page
screenshots are attached to the question. The document passes when its score
reaches `passScore` and no critical issue is left.

## How the lab gets better at products

`product.improve` rewrites only the parts an issue names, one question per
part. Then it condenses the review into up to five general rules and appends
them to `product:lessons` (`ctx.memory`, ADR 0029).

`product.outline`, the workbook and template writers, and `product.miniapp`
all read the most recent lessons into their prompts. So the loop compounds:
a mistake one product was checked for is avoided in the next.

In the template, the Improvement Agent always runs. It passes a PASSing
document through untouched (`skipWhenPassed`), which keeps the graph a
straight line.

## Posting by hand

The factory ends at an approval whose `uploadKit` binds to both kits: the
storefront listings from `product.package` and the posts from `product.promo`.
See [upload-kit.md](../upload-kit.md).
