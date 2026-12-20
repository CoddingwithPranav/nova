# The tool contract

A tool is a package under `tools/` exporting one `ToolDefinition`. That
definition is the single source of truth for everything the platform does with
the tool.

Defined in `packages/tool-sdk/src/tool.ts`.

## Required fields

```ts
export const weatherTool = defineTool({
  id: 'weather.current',
  name: 'Current Weather',
  version: '1.0.0',
  description: 'Looks up current conditions for a place by name.',
  category: 'data',
  inputSchema,
  outputSchema,
  async healthCheck() { … },
  async execute(input, ctx) { … },
});
```

| Field | Notes |
|---|---|
| `id` | Lowercase, `.`/`-` separated. **Stable forever** — job rows and saved graphs reference it, so renaming orphans history. Validated at registration. |
| `name` | Human label. Card title, node title, palette entry. |
| `version` | Semver. Validated at registration. |
| `description` | One sentence. Shown on the card, in the palette, and under the node title — this is what a future orchestrator reads to decide whether the tool is relevant. |
| `category` | Groups the node palette and the tool library filter. |
| `inputSchema` | Zod. Becomes the run form, the node config panel, and the API's validation. Use `.describe()` — it becomes the field's help text. |
| `outputSchema` | Zod. Becomes the binding picker's list of available paths. |
| `healthCheck` | **Must never throw.** Return `UNAVAILABLE` instead. Runs on a 60s interval. |
| `execute` | The work. Receives validated input and a `ToolContext`. |

## Optional fields, and their defaults

```ts
  resources: { cpuCores: 4, memoryMb: 8000, gpu: true, vramMb: 8000 },
  timeoutMs: 600_000,
  retry: { attempts: 3, backoffMs: 2000 },
  idempotent: false,
  node: { icon: 'CloudSun', color: 'sky', label: 'Weather', hidden: false },
```

| Field | Default | What it drives |
|---|---|---|
| `resources` | nothing reserved | What the scheduler claims before the tool may start. See [resource-requirements.md](resource-requirements.md). |
| `timeoutMs` | 300 000 (5 min) | Hard wall-clock limit. `ctx.signal` aborts at it. |
| `retry.attempts` | 3 | Total attempts, including the first. |
| `retry.backoffMs` | 2000 | Exponential base: attempt *n* waits `backoffMs × 2^(n-1)`. |
| `idempotent` | `true` | `false` means a retry could duplicate an external side effect, so the worker will not retry once `execute` has begun. |
| `node.icon` | `Box` | A lucide-react icon name. Unknown names fall back rather than throwing. |
| `node.color` | none | Reserved for a per-tool accent. |
| `node.label` | `name` | Node title, if it should differ from the tool name. |
| `node.hidden` | `false` | Registered and runnable, but kept out of the node palette. |

Defaults are applied in exactly one place — `resolveToolManifest` — so a tool
written before these fields existed still works. See
[tool-manifest.md](tool-manifest.md).

## ToolContext

Everything a tool is handed while it runs. A tool never touches BullMQ, the
database, or the filesystem directly.

```ts
interface ToolContext {
  jobId: string;
  logger: Logger;               // structured, and redacted — see logging.md
  storage: StorageAdapter;
  signal: AbortSignal;          // aborts on cancellation OR timeout
  workflowRunId: string | null; // set when this run is a workflow node
  nodeId: string | null;
  reportProgress(percent: number, message?: string): Promise<void>;
  saveArtifact(
    data: Buffer | Readable,
    options: WriteArtifactOptions,
  ): Promise<StoredArtifact>;
}
```

**Save files with `ctx.saveArtifact`, and return `stored.id`.** It writes the
bytes to whichever store is configured and records the row, and a tool needs to
know nothing about MinIO, buckets, keys or credentials. Returning the id rather
than a storage key is what keeps a tool's output valid across a change of
backend — see [storage.md](storage.md).

Pass a `Readable` for anything large: it is uploaded in parts and never held in
memory whole. Intermediate data that nobody needs to open later belongs in an OS
temp directory the tool cleans up, not in object storage.

**Honour `ctx.signal`.** A tool that ignores it holds its resource reservation
until the worker gives up, which blocks every other job that needs that VRAM.
Pass it to `fetch`, to `setTimeout` from `node:timers/promises`, and to any
child process you spawn.

## Errors, and what gets retried

The default is to retry, because most failures at this boundary are network
blips. The exceptions are named explicitly:

| Throw | Retried? | Use for |
|---|---|---|
| `ToolTransientError` | always | 503, socket timeout, a busy GPU service |
| `ToolPermanentError` | never | bad credentials, unknown place, unsupported file, any 4xx |
| `ToolInputError` | never | input the schema rejects (thrown for you) |
| `ToolCancelledError` | never | cancelled mid-run |
| `ToolTimeoutError` | only if `idempotent` | thrown for you when `timeoutMs` elapses |
| anything else | only if `idempotent` | unclassified |

Classifying failures is worth the small effort: an unclassified permanent
failure burns three attempts and three resource reservations before giving the
operator the same error it had the first time.

```ts
if (response.status >= 400 && response.status < 500) {
  throw new ToolPermanentError(`Rejected: ${response.status}`);
}
if (!response.ok) {
  throw new ToolTransientError(`Upstream unavailable: ${response.status}`);
}
```

## Registration

One line in `packages/tool-registry/src/index.ts`:

```ts
export const toolRegistry = new ToolRegistry().registerAll([
  echoTool,
  weatherTool,
  timeTool,
  loggerTool,
]);
```

Registration validates the id format, the semver version, and that the required
fields are present — a malformed tool fails at process start rather than at
first use, because a bad id is expensive to walk back once job rows reference it.
