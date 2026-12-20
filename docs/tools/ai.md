# AI nodes

One node per registered provider, over an API key of your own.

| Node | Id | Credential | Discovery |
|---|---|---|---|
| Groq | `ai.groq` | `groq` | keyed |
| Cloudflare Workers AI | `ai.cloudflare` | `cloudflare` | keyed |

**They are one definition.** `defineChatNode(provider)` builds both from a
single factory, the way `tools/email-send` builds SMTP and Maileroo from one.
An operator picks a provider deliberately, and each is a different thing to
configure and to debug — but composing a completion is identical for all of
them, and one factory is what stops them drifting. Adding a provider is an
entry in `AI_PROVIDERS`; this file is the only thing that changes.

Three providers were removed rather than repaired. Z.AI's whole catalogue read
as `paid` or `unknown`, so the node could never select one for you and existed
only to be refused. Kilo and OpenRouter, and the **Free AI Router** built over
them, went the same way: a router whose value was failing over between free
tiers is worth nothing once the free tiers it rotated are gone, and a node that
cannot answer is worse than no node. Generation through a personal web account
is what replaced them — see [the AI gateway](gateway.md).

## Free, paid, unverified

The rule, in one sentence: **only a model known to be free is ever chosen for
you.**

Providers agree on nothing about how to say it, so each adapter normalises to
one `tier` at its own boundary:

| Provider | How the tier is established |
|---|---|
| Groq | account-wide free tier, so every model is free and what runs out is the account |
| Cloudflare | a **dated list of models needing Workers Paid**, from the pricing page — there is no field for it in the catalogue. Everything else is free within the account-wide neuron allowance |

That last row is why `unknown` exists as a third state. A model whose price
cannot be read is not "probably free" — it is unverified, and treating
unverified as free is precisely how an automated router bills somebody.

- `free` — selected automatically.
- `paid` — refused unless **Permit a model that is not free** is ticked.
- `unknown` — refused either way. `allowPaid` is consent to a known cost, not to
  an unbounded one.

**Enforced in `execute`, not only in the dropdown.** The dropdown is a courtesy;
the check at run time is the guarantee. A graph can be imported, hand-edited, or
one day written by an agent, and none of those pass through a config panel.

## Model lists

Every node's model field is a searchable select backed by
`GET /options/:provider-models`, scoped to the credential chosen above it —
because a model list is a property of an account, not of a tool.

Both need a credential to enumerate and say so rather than firing a request
guaranteed to 401. A provider whose `discovery` is `open` would fill its
dropdown on a fresh install before any key exists; neither of these is one.

Cloudflare enumerates through `GET /accounts/{id}/ai/models/search`, filtered to
`Text Generation` with `hide_experimental=true`. This page previously said it
published no list endpoint; it does, and the seed is now only a fallback for
when that call fails. **The model id is the response's `name`** — its `id` is a
UUID, and reading that gives a dropdown full of ids no request will accept.

A provider having a bad minute falls back to the seed list with a note saying
so. A dropdown that cannot populate must never block a save.

## Inputs

Common to both provider nodes:

| Field | Notes |
|---|---|
| `apiKey` | Credential selector, typed to that provider. |
| `model` | Live list, scoped to the credential. |
| `system` | Sets behaviour, kept separate because every provider treats it so. |
| `prompt` | **Accepts anything.** An upstream array or object is pretty-printed as JSON, which a model reads perfectly well — unlike `String(value)`, which renders an array of results as `[object Object]`. |
| `temperature`, `maxOutputTokens` | |
| `responseFormat` | `text` or `json`. |
| `jsonSchema` | Shown only when the format is `json`. |
| `images` | **Only on vision-capable providers.** File references from an upstream node. |
| `allowPaid` | Off by default. |

## Output

```jsonc
{ "text": "…", "model": "@cf/openai/gpt-oss-20b", "provider": "cloudflare" }
```

Three fields, deliberately. Everything else — the tier, the token counts, the
latency, which model actually answered — travels beside the output as
`metadata` and `metrics` ([ADR 0012](../adr/0012-tool-results-carry-detail-beside-output.md)),
so the binding picker offers three useful paths rather than twelve.

`requestedModel` and `answeredModel` are both recorded, because providers do
substitute, and recording both is what makes "why did this cost money"
answerable afterwards.

## Rate limits

Verified 2026-08-28. Free tiers move; check the provider before relying on one.

| Provider | Free-tier limit |
|---|---|
| Groq | 30 RPM / 1 000 RPD on the chat models; sends `retry-after` on a 429 |
| Cloudflare | 10 000 neurons/day, shared; on the Free plan requests **fail rather than bill** |

Only Groq, Tavily and Pexels send a usable `Retry-After`. The shared helper in `packages/shared/src/rate-limit.ts` prefers
it, falls back to `x-ratelimit-reset`, and otherwise backs off exponentially
with full jitter — **and never sleeps**, because a tool sleeping through a rate
limit holds a resource reservation in order to do nothing. The wait is reported
and the worker's own retry path, which goes back through admission, does the
waiting.

## Limitations

- **Streaming is not a node output.** Every provider supports it, but a node's
  output is a stored JSON value and a token stream has nowhere to go. It is used
  internally for progress on long generations.
- **Images are sent as data URLs**, so they are fully resident in memory and
  capped at 8 MB. The alternative — a public URL — would mean this lab hosting
  intermediate images on the open internet for a vendor to fetch.
- **Cloudflare's paid-model list is dated, not discovered.** The catalogue call
  corrects a retired id, but nothing in the response says which models need the
  Workers Paid plan — that comes from `PAID_MODEL_IDS`, checked against the
  pricing page on the date recorded beside it. When it goes stale the failure is
  a paid model offered as free, so re-check it rather than trusting it.
  `@cf/zai-org/glm-5.3-flash` is the trap: the "-flash" suffix reads as the
  cheap variant and it is paid-only.

## Security notes

- Keys are vault rows chosen at design time. `validateGraph` refuses a
  credential field bound from an upstream node outright — a running workflow
  choosing which secret to use is a privilege-escalation shape.
- Every request goes through `ctx.http`. No provider SDK is installed; the
  `openai` package would work at the wire level and would opt every node out of
  the SSRF guard, the size cap, the redirect limit and cancellation.
- Where a catalogue publishes `mayTrainOnYourPrompts` per model, the picker
  shows it. "Free" and "free because your prompts train the model" are
  different offers.
