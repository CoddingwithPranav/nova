---
name: add-tool
description: Use when adding a new AI tool to the home lab — ComfyUI, Whisper, background removal, video generation, or any external service that should run as a job. Scaffolds the tool package, its Zod schemas, registry entry, and verification. Triggers on "add a tool", "integrate ComfyUI", "wire up Whisper", "new job type".
---

# Adding a tool

A tool is a package under `tools/` implementing the `Tool` interface from
`@homelab/tool-sdk`. Registering it makes it visible to the API (listing, input
validation, health), executable by the worker, scheduled against the lab's
resource budget, **and available as a node in the workflow editor** — all at the
same instant. There is no second list to update and no node to implement.

Full prose walkthrough: `docs/create-your-first-tool.md`.
Every contract field: `docs/tool-contract.md`.

**Python AI services are external services behind an HTTP adapter, never an
in-process dependency.** The tool holds a URL and speaks HTTP to it.

## 1. Create the package

```
tools/<tool-id>/
├── package.json      name: @homelab/tool-<id>
├── tsconfig.json     copy from tools/echo
├── eslint.config.mjs copy from tools/echo
└── src/index.ts
```

Depend only on `@homelab/tool-sdk` and `zod`. A tool never imports the database,
the queue, or anything from `apps/`.

## 2. Write the tool

Model it on `tools/echo/src/index.ts`, the reference implementation.

```ts
import { z } from 'zod';
import { defineTool, ToolCancelledError } from '@homelab/tool-sdk';

const inputSchema = z.object({
  prompt: z.string().min(1).max(2000).describe('What to generate'),
  steps: z.number().int().min(1).max(50).default(20).describe('Sampling steps'),
});

export const myTool = defineTool({
  id: 'my-tool',            // stable — Job rows reference it, so never rename
  name: 'My Tool',
  version: '1.0.0',
  description: 'One line. It shows on the Tools card.',
  category: 'image',
  inputSchema,
  outputSchema: z.object({ artifactKey: z.string() }),

  async healthCheck() {
    // Probe the external service. Never throw — return UNAVAILABLE.
    try {
      const response = await fetch(`${process.env.MY_TOOL_URL}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      return {
        status: response.ok ? ('HEALTHY' as const) : ('DEGRADED' as const),
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        status: 'UNAVAILABLE' as const,
        message: error instanceof Error ? error.message : String(error),
        checkedAt: new Date().toISOString(),
      };
    }
  },

  async execute(input, ctx) {
    // Report progress — the dashboard's bar is driven by these calls.
    await ctx.reportProgress(10, 'Submitting to the service');

    // Honour cancellation. Pass ctx.signal to every await that supports it.
    if (ctx.signal.aborted) throw new ToolCancelledError(ctx.jobId);

    const stored = await ctx.saveArtifact(bytes, {
      filename: 'output.png',
      kind: 'IMAGE',
      mimeType: 'image/png',
    });

    await ctx.reportProgress(100, 'Done');
    return { artifactKey: stored.storageKey };
  },
});
```

### The four obligations

1. **Report progress.** A tool that returns without calling `reportProgress`
   shows a bar stuck at 0 until it finishes.
2. **Honour `ctx.signal`.** Check it between steps and pass it to `fetch` and
   timers. It carries both cancellation *and* the tool's timeout. A tool that
   ignores it holds its resource reservation until the worker gives up, blocking
   every other job that needs that VRAM.
3. **Never throw from `healthCheck`.** Return `UNAVAILABLE` with the reason.
4. **Classify failures.** Throw `ToolPermanentError` for anything a retry cannot
   fix — a 4xx, bad credentials, an unsupported file — and `ToolTransientError`
   for a 503 or a socket timeout. Unclassified failures are retried, which burns
   three attempts and three reservations to reach the same error.

```ts
if (response.status >= 400 && response.status < 500) {
  throw new ToolPermanentError(`Rejected: ${response.status}`);
}
if (!response.ok) throw new ToolTransientError(`Unavailable: ${response.status}`);
```

### Declare what it costs

Optional, and all defaulted — but get `vramMb` right or the scheduler will run
two GPU jobs into the same memory.

```ts
  resources: { vramMb: 8000, cpuCores: 4, memoryMb: 8000 },
  timeoutMs: 10 * 60_000,          // default 5 min
  retry: { attempts: 2, backoffMs: 5000 },
  idempotent: false,               // set when a retry could duplicate a side effect
  node: { icon: 'Image' },         // a lucide-react icon name
```

Omit `resources` entirely for anything that is just an HTTP call — it then
reserves nothing and is admitted immediately.

Measure VRAM rather than guessing: run the tool on its heaviest realistic input
with `nvidia-smi --query-gpu=memory.used --format=csv -l 1`, take the peak, add
10 %. See `docs/resource-requirements.md`.

### Describe every field

`.describe()` text becomes the hint under the input — on the manual run page
**and** in the node inspector — and `min`/`max` become the field's constraints.
Both are generated from this schema; there is no separate UI to write.

The **output** schema matters just as much: its paths are what downstream nodes
can bind to. A vague `z.record(z.unknown())` output means nothing useful appears
in the binding picker.

## 3. Register it

In `packages/tool-registry/src/index.ts`:

```ts
import { myTool } from '@homelab/tool-my-tool';

export const toolRegistry = new ToolRegistry().registerAll([
  echoTool,
  weatherTool,
  timeTool,
  loggerTool,
  myTool,
]);
```

Registration validates the id format (lowercase, `.`/`-` separated), the semver
version, and the required fields — a malformed tool fails at process start rather
than at first use.

Add the workspace dependency to `packages/tool-registry/package.json`, then
`pnpm install`.

## 4. Add its configuration

Put the service URL in `.env.example` (commented) and `.env`. Read it inside
`execute`/`healthCheck`, not at module load — the API imports the registry, and
a missing variable must not stop the API from booting.

## 5. Verify

```bash
pnpm turbo build typecheck
pnpm --filter @homelab/tool-<id> test
```

Confirm the manifest resolved as intended:

```bash
pnpm tools:init      # prints each tool with its resolved resource cost
```

Then end to end:

1. `pnpm dev`
2. The tool appears on **Tools** with a health dot, its resource cost and a
   generated form
3. `/tools/<id>` runs it manually — progress, logs, output, artifacts
4. Cancel a running one — it reaches CANCELLED promptly and **releases its
   reservation** (check **System → Live reservations**)
5. Submit invalid input — a 400 with field errors, no job row created
6. It appears in the **Automation** palette under its category, and its output
   paths are offered to a downstream node's binding picker
7. A two-node workflow using it runs green

If the tool needs a service that is not running, the health dot should read
UNAVAILABLE and the rest of the dashboard must stay functional.

If it declares VRAM, submit two at once: the second should sit QUEUED with a
readable reason rather than both starting.
