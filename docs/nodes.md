# The nodes that ship

Every one is a `ToolDefinition` in `tools/`, registered once in
`packages/tool-registry`. There is no node registry
([ADR 0008](adr/0008-node-generation-is-derived-not-registered.md)) — the
palette, the config panel and the binding picker are all computed from
`GET /tools`.

| Node | Id | Needs |
|---|---|---|
| Webhook | `trigger.webhook` | a webhook URL |
| HTTP Request | `http.request` | — |
| Web Search | `search.web` | a Serper credential |
| AI Summarize | `ai.summarize` | a Groq credential |
| Screenshot | `browser.screenshot` | Chromium on the machine |
| PDF | `pdf.create` | Chromium, for rendering |
| Send Email (SMTP) | `email.smtp` | an SMTP credential |
| Send Email (Maileroo) | `email.maileroo` | a Maileroo credential |

Plus the four that came before: Echo, Logger, Current Time, Weather.

## The content pipeline

Twenty-two more nodes were added for the YouTube pipeline, and they are
documented one domain per page under [tools/](tools/README.md) rather than
listed here:

| Domain | Nodes |
|---|---|
| [AI](tools/ai.md) | `ai.groq` · `ai.cloudflare` |
| [Audio](tools/audio.md) | `stt.transcribe` |
| [AI gateway](tools/gateway.md) | `apiwrapper.health` · `idea.generate` · `apiwrapper.flow.text-to-video` · `apiwrapper.flow.image-to-video` · `apiwrapper.qwen.text-to-video` · `apiwrapper.qwen.image-to-video` · `apiwrapper.gemini.text-to-video` · `apiwrapper.gemini.image-to-video` · `apiwrapper.image` · `apiwrapper.music` · `apiwrapper.research` |
| [Kaggle generation](tools/kaggle.md) | `kaggle.image` · `kaggle.video` · `kaggle.audio` |
| [Research](tools/research.md) | `web.reader` · `rss.read` · `url.metadata` · `youtube.research` |
| [Media](tools/media.md) | `ffmpeg` · `thumbnail.build` · `pexels` · `unsplash` |
| [Publishing](tools/publishing.md) | `youtube.publish` · `youtube.analytics` · `approval.request` |

Three of them are built by a factory rather than written out — one AI chat node
per registered provider, one stock node per registered library — so adding a
provider adds its node with nothing to edit. Each still resolves to its own
`ToolDefinition` with its own stable id, so nothing about ADR 0008 is loosened.

`approval.request` is the only one that is not an ordinary tool: it declares
`approval: true`, and the orchestrator parks the run rather than enqueueing it
([ADR 0016](adr/0016-approval-is-an-engine-state.md)).

## Provider abstractions

Three nodes talk to interchangeable vendors, and each sits behind an interface
so a workflow that binds to its output keeps working when the vendor changes:

```
AIProvider     → Groq, Cloudflare          packages/ai-providers
SearchProvider → Serper, Tavily            packages/search-providers
StockProvider  → Pexels, Unsplash          packages/stock-providers
EmailProvider  → SmtpProvider, Maileroo    packages/email-providers
```

Adding a provider is an entry in that package's list plus a credential type in
`packages/shared/src/credential.ts`. **The nodes do not change**, and neither do
the workflows built on them.

The interfaces started deliberately narrow — `AIProvider` was one text
completion — on the principle that a broader one invents requirements before
there is a second provider to check them against.

It is wider now, and the requirements are no longer invented: structured
output, vision and live model discovery are things real providers do, and a
caller cannot choose a model without knowing which. What kept the widening
honest is that **nothing is assumed**: a provider declares its `capabilities`,
a model declares its own and its `tier`, and callers read those rather than
inferring from a model id. Several OpenAI-compatible models do not in fact
support `response_format`, and a caller that guessed would skip a model that
would have worked.

## HTTP Request

The most reusable node here, and the one whose limits matter most. Everything in
[http-safety.md](http-safety.md) applies to it.

It **always streams** the response and decides afterwards. The shape is only
knowable from the `Content-Type`, so buffering first would mean a 200 MB
download sat in the worker's heap before anyone realised it should have gone
straight to storage. A textual response is then read into memory — small, and
capped; a binary one is handed to object storage untouched and returned as a
file reference:

```jsonc
{ "type": "file", "artifactId": "…", "filename": "report.pdf",
  "mimeType": "application/pdf", "size": 224566, "previewable": true }
```

An undeclared content type is treated as binary. The worst case is an artifact
nobody wanted; the other direction truncates bytes into a string and loses them
silently.

A non-2xx is an ordinary result, not an exception — the workflow decides what a
500 means. `failOnError` opts into failing the node instead.

The node declares `idempotent: false`: it cannot know whether a given call is
safe to repeat, so it declares the cautious answer and the worker never
auto-retries once `execute` has begun.

## Screenshot and PDF

Both drive one shared Chromium, launched on first use and closed after a period
of quiet (`packages/browser`). Three constraints pull against each other:
launching costs a second or two, an idle browser holds hundreds of megabytes,
and a long-lived one leaks. So: one browser, reused while work arrives, closed
when idle, with a **fresh context per job** — cheap, and it isolates cookies and
storage so two workflows cannot see each other's sessions.

Both declare `memoryMb: 700`, so admission rations them like any other job. A
screenshot competing with a GPU task for RAM is exactly what the resource
scheduler exists to arbitrate.

> **`playwright-core`, not `playwright`.** The full package downloads its own
> browser bundle — roughly 450 MB per platform. This drives a Chromium the
> machine already has, which is 13 MB of client instead. `BROWSER_EXECUTABLE_PATH`
> points at a specific binary; otherwise the usual locations are tried.
>
> The cost is that the browser is the machine's, not a version this repo pins,
> so a very old Chromium can mismatch on the DevTools protocol. The health check
> reports which binary is in use.

PDF generation uses `page.pdf()` — Chromium's own renderer, which already
handles CSS, web fonts, page breaks and `@media print` correctly. A dedicated
PDF library would be a second heavy dependency producing worse output.
`pdf-lib` is used only for merge and split, where no browser is involved.

## AI Summarize

Its `text` input accepts **anything**, not just a string. The common wiring is an
upstream node's output bound straight in — a search's `results` array, an HTTP
response's `json`. Demanding a string would put a conversion node in every
workflow for no benefit. Non-strings are rendered as pretty-printed JSON, which
a model reads perfectly well and which — unlike `String(value)` — does not turn
an array of results into `[object Object],[object Object]`.

Input is trimmed to a token budget at a sentence or paragraph boundary. Cutting
mid-sentence produces a summary that confidently describes a truncated final
thought, which is worse than a slightly shorter input. When it trims, it says so
in the output *and* tells the model.

The prompt forbids a preamble and forbids inventing content. Both are asserted
in tests, because prompt text is behaviour: changing a word changes what every
workflow using the node produces.

## Email

Two nodes, one factory (`tools/email-send/src/node.ts`). SMTP and Maileroo are
different things to configure and to debug, and an operator picks one
deliberately — but everything about *composing* a message is identical, and
building both from one definition is what stops them drifting.

Attachments are file references from upstream nodes, resolved through
`ctx.readArtifact`. **SMTP streams them**: the bytes go from the bucket to the
socket and are never held, so an attachment may be larger than the worker's
heap. Maileroo base64-encodes into a JSON body and therefore cannot, which is
why its ceiling is 10 MB against SMTP's 25 MB — the node refuses a larger file
rather than trying and exhausting memory.

Both declare `idempotent: false`. An email is the classic irreversible side
effect.

## Adding another

Unchanged: write a `ToolDefinition`, add one line to `packages/tool-registry`.
See [create-your-first-tool.md](create-your-first-tool.md), and the `add-tool`
skill.

Two things worth knowing that are new:

- Declare a credential on the field, with `credential('groq')` — see
  [credentials.md](credentials.md).
- Return `toolResult(output, { metadata, metrics })` when there is execution
  detail worth showing — see [node-results.md](node-results.md).
