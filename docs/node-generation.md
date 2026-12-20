# How a tool becomes a node

There is no node registry, no node component per tool, and no second place to
register anything. Registering a tool is the whole of it.

See [ADR 0008](adr/0008-node-generation-is-derived-not-registered.md) for why.

## The mechanism

```
ToolDefinition                          tools/weather/src/index.ts
      │  resolveToolManifest
      ▼
ToolManifest                            defaults applied once
      │  GET /tools
      ▼
ToolDto[]  ──────────────┬──────────────┬─────────────────┐
                         ▼              ▼                 ▼
                   NodePalette      ToolNode        NodeInspector
                   (one entry)   (one component,   (fields from
                                  all tools)        inputSchema)
```

`ToolNode` is a single React component used for every tool. It reads the
manifest and renders accordingly. There is no `WeatherNode.tsx`, and adding one
would be the wrong move — it would create a second place where a tool's
behaviour is described.

## What each manifest field produces on the canvas

| Manifest field | On the node |
|---|---|
| `node.label` / `name` | node title |
| `id` | subtitle, and the id stored in the graph |
| `node.icon` | the fallback glyph, resolved from lucide-react at render time |
| `node.brand` | the vendor's own mark, drawn on the node's plate |
| `node.brandField` | which input decides the mark, when the vendor is a dropdown |
| `category` | palette grouping, and the muted accent colour behind a glyph |
| `description` | palette subtitle and inspector help text |
| `inputSchema` | one control per field in the inspector, with its type, bounds, enum options and `.describe()` help |
| `inputSchema.required` | the red asterisk, and a save-time error if unset |
| `outputSchema` | the paths offered by downstream binding pickers |
| `resources.vramMb` | the VRAM line on the node, and the Scheduling block |
| `timeoutMs`, `retry`, `idempotent` | the Scheduling block |
| `enabled` | greyed out in the palette; a save-time error if used |
| `node.hidden` | omitted from the palette (still runnable by id) |

Add a field to a tool's Zod schema with `.describe()` and it appears in the node
inspector, the manual run form, and the validation — in the same commit, with no
UI work.

## Input handles, output handles

Every node has one input handle and one output handle. Edges express **order**,
not data flow: an edge means "this must finish before that starts". Data flow is
expressed separately, by bindings, which name a node and a path.

Separating the two is what makes fan-in work without a combinatorial explosion
of typed ports. A merge node with four incoming edges waits for all four, and
independently binds whichever fields it needs from whichever of them it likes.

```
Weather ──▶ Time ──▶ Logger          edges: execution order
                       ▲
   Logger.data ◀───────┘             binding: time.localTime
```

## Ports, if a tool has multiple outputs

A tool returns one object. "Multiple outputs" is that object having several
top-level fields, and downstream nodes binding to different ones:

```
                ┌── Logger        binds  search.results
Web Search ─────┤
                └── Summarise     binds  search.query
```

This is deliberately not modelled as multiple output handles. A handle per field
would have to be regenerated whenever a schema changed, and saved graphs would
break on a rename; a binding is just a path, checked at save time against the
current schema and reported clearly when it no longer resolves.

## Verifying it for a new tool

After registering, with the lab running:

```bash
curl -s -H "Authorization: Bearer $HOMELAB_API_KEY" localhost:3001/tools \
  | jq '.[] | select(.id == "my.tool") | {node, inputSchema}'
```

If the manifest is right, the palette entry is right — they are the same data.

## UI hints

A field renders as the control its JSON Schema implies: a boolean as a switch,
an enum as a select (searchable past twelve options), a number as a number
input, a long string as a textarea.

When the schema does not imply enough, the tool says so — on the field, with one
`.meta()`:

```ts
import { ui, credential, fileReference } from '@homelab/tool-sdk';

inputSchema: z.object({
  timezone: ui(z.string().default('UTC').describe('IANA timezone'), {
    control: 'searchable-select',
    optionsSource: 'timezones',
  }),
  timeoutMs: ui(z.number().int().default(30_000), { control: 'duration', unit: 's' }),
  apiKey: credential('groq'),
  image: fileReference({ kinds: ['IMAGE'], describe: 'The still to animate' }),
}),
```

Zod carries the annotation through `z.toJSONSchema` verbatim, so it arrives at
the dashboard as a sibling of `type` and `description`:

```jsonc
"timezone": {
  "type": "string", "default": "UTC", "description": "IANA timezone",
  "x-ui": { "control": "searchable-select", "optionsSource": "timezones" }
}
```

Nothing is registered anywhere. The tool remains the only description of its own
fields, which is what this page is about.

| Control | For |
|---|---|
| `select` / `searchable-select` | A closed set. Never make someone type a value that can be chosen safely. |
| `multi-select` | Several values from one list, on a field declared `z.array(z.string())`. The schema's `maxItems` is what the control enforces, so the limit stays written once. |
| `credential` | A stored credential of a named type — see [credentials.md](credentials.md). |
| `file` | A stored file, chosen (or uploaded) through the asset picker. Declared with `fileReference({ kinds: ['IMAGE'] })`, which also carries the reference union every saved graph already holds — see [artifacts.md](artifacts.md). |
| `duration` | A number of milliseconds, entered in whichever unit reads naturally. |
| `url`, `datetime`, `textarea`, `code`, `json` | What they say. |
| `checkbox`, `number`, `text` | The inferred defaults. |

An invalid or unknown hint is **ignored**, falling back to inference — the same
rule an unknown icon name follows. A typo in one tool must not blank the form.

### Option sets

`optionsSource` names a set served by `GET /options/:name`: `timezones`,
`countries`, `languages`, `weekdays`, `http-methods`. Dynamic ones read from a
provider: `flow-models`, `flow-characters`, `flow-media`, `chatgpt-models`, and
one per registered AI provider. Fetched rather than
inlined into every manifest because the useful sets are large, shared between
tools, and derived from the runtime's ICU data rather than from a deploy — 420
timezones repeated in three manifests would make `GET /tools` heavier than the
page rendering it.

> **The timezone picker and the timezone *validator* are not the same list.**
> `Intl.supportedValuesOf('timeZone')` is a fine source for a dropdown and a
> wrong validator: on this build it lists `Asia/Calcutta` and omits
> `Asia/Kolkata`. Validation uses the `Intl.DateTimeFormat` constructor, which
> accepts every alias — so a zone typed by hand, or arriving in an imported
> workflow, still works even where the dropdown does not offer it. The option
> set adds the common aliases back.

### One renderer, two places

`SchemaField` is used by both the manual run form and the node inspector. They
used to hold two near-identical copies of this inference, so a new control had
to be added twice and the two drifted. Adding one now reaches both at once —
the same property, one level down, that ADR 0008 protects for nodes.

### The `$ref` trap

**Never give a shared schema helper `meta({ id })`.** An id makes
`z.toJSONSchema` hoist the schema into `$defs` and emit a `$ref` at every use
site, and nothing downstream dereferences a `$ref`: not the form renderer, not
`hasOutputPath`, not the binding picker. A shared instance carrying an id would
silently blank the config panel of every tool using it.

Helpers are factories that return a fresh schema and never set an id.
`manifest.test.ts` asserts no resolved manifest contains `$defs`, because the
discipline is invisible at the call site.

## Conditional fields

An operation-shaped tool — YouTube Research, GitHub, FFmpeg — has one
`operation` field and then a different handful of fields per operation. Without
help, its config panel shows every field at once, nineteen of which do nothing
for the operation actually selected.

`showWhen` fixes that, declared on the field like every other hint:

```ts
videoId: ui(z.string().optional(), {
  showWhen: { field: 'operation', equals: ['getVideo', 'listComments'] },
}),
```

Two properties are worth stating because they are what makes it safe:

**Hidden is not absent.** This is presentation only. The Zod schema remains the
sole authority on what the worker accepts, and a hidden field keeps whatever
value it already held. Hiding a control can never turn a valid config invalid.

**It fails open.** An unreadable hint, a condition naming a field that does not
exist, or — in the node inspector — a sibling bound from an upstream node, whose
value is unknowable until the workflow runs, all render the field. Showing a
control that turns out to be irrelevant costs a moment of confusion; hiding one
the operator needed costs them a setting they cannot reach.

Evaluated by `isFieldVisible` in `packages/shared/src/ui-hints.ts`, beside the
hint it interprets, so the run form and the node inspector cannot disagree.

## Option sets that depend on a credential

`optionsSource` names a set served by `GET /options/:name`. There are two kinds.

**Static** sets — `timezones`, `countries`, `weekdays` — are derived from the
runtime's ICU data, cannot change while the process lives, and are computed once.

**Dynamic** sets are fetched from a provider, usually scoped to a credential the
operator has just picked. A model list is a property of an account, not of a
tool: there is no way to know it in advance, and for a catalogue that turns
over as fast as these do a list baked in at deploy time is wrong within weeks.

`optionsParams` is how a field says which sibling to scope by:

```ts
model: ui(z.string(), {
  control: 'searchable-select',
  optionsSource: 'openrouter-models',
  optionsParams: { credentialId: 'apiKey' },
}),
```

The values name **fields**, never literals — a literal would be a second place
the same constant is written. The renderer reads the named sibling out of the
form as it currently stands and sends its value along, so changing the
credential changes the query key and the list is refetched for the new account
rather than showing the previous one's.

One set is registered per entry in `AI_PROVIDERS`, generated from that list
rather than written out, so adding a provider adds its dropdown with no second
list to maintain.

A dynamic set feeds a `multi-select` exactly as it feeds a single one — Flow's
`characterIds` is `z.array(z.string()).max(8)` pointed at `flow-characters`. A
value the fetched list does not offer is shown as a removable chip rather than
dropped: a saved graph can name a character since deleted from Flow, and an
imported one can name characters from another account entirely, and quietly
discarding either would make a run fail against a config that looks correct.

### Failure is soft, on purpose

A provider having a bad minute must not produce a config panel nobody can fill
in. A dynamic set that cannot reach its provider falls back to the tool's seed
list and returns a `notice` — *"Showing the built-in list — Groq did not
answer (503)."* — which is rendered under the dropdown. A set that needs a
credential nobody has chosen yet says that instead of firing a request
guaranteed to 401.

The only thing that is not soft is an unregistered name: that is a 404, because
an empty list reads as "this provider has no models", which is not what a typo
in `optionsSource` means.

## The vendor's mark

A node's most identifying fact is usually which service it talks to, so a tool
that fronts one says so — `node.brand`, a mark id from the closed vocabulary in
`packages/shared/src/brand.ts`:

```ts
node: { icon: 'Image', brand: 'kaggle' },
```

The mark is declared on the tool and not looked up in the dashboard by tool id,
for the reason this whole page exists: a table keyed by tool id is a second
place a tool is described, which is what
[ADR 0008](adr/0008-node-generation-is-derived-not-registered.md) forbids. The
two node factories take theirs from the provider descriptor, so a new AI or
stock provider arrives with its logo already attached.

A tool that fronts no vendor declares nothing and keeps its lucide glyph in its
category's accent. Most of them genuinely have none — `url.metadata` is not
anybody's product.

### When the vendor is a dropdown

`apiwrapper.image` runs on Gemini, Flow, ChatGPT or Qwen depending on
one enum, and a node wearing Gemini's mark while set to ChatGPT is actively
misleading. Such a tool names the deciding field:

```ts
node: { icon: 'ImagePlus', brand: 'gemini', brandField: 'provider' },
```

`resolveNodeBrand` (in `packages/shared/src/ui-hints.ts`, beside the other pure
UI rules and tested there) reads that field's value when it is a **literal**. A
bound one is not known until the run reaches the node, so the declared brand
stands rather than the canvas inventing an answer.

This works without a translation table because the gateway's own wire values are
already the brand vocabulary. `packages/tool-registry/src/registry.test.ts`
asserts that every value the enum permits has a mark, so a provider added to the
dropdown without one fails the build rather than silently losing its logo.

A tool that picks its vendor inside `execute` rather than from an input must
declare **no** `brandField` at all: no field names the vendor, so declaring one
would misreport what is going to run.

> **The marks are real logos, and that reverses an earlier decision.** The
> integrations panel used to draw geometric shapes in `currentColor`, on the
> reasoning that brand-icon packages ship thousands of glyphs to deliver a
> handful and that some bundle trademarked logos. The first objection is
> answered by taking no dependency — the marks are inlined in
> `apps/dashboard/src/components/brand/brand-mark.tsx`. The second is a
> judgement: identifying the vendor a node actually calls is ordinary
> identifying use, and this lab is private and self-hosted. Not every mark is
> the vendor's own artwork, and that file records which are which.

> **`node.color` is gone.** It was declared by a dozen tools, carried through
> the SDK and the wire schema, and read by nothing — and its values were
> Tailwind colour *names*, which are not tokens in this Tailwind v4 CSS-first
> setup, so it could never have worked. A dead appearance field beside a live
> one is how the next person wires a tool to the wrong one.
