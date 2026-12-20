# Create your first tool

Ten steps from an empty folder to a tool running inside a workflow. We will
build a **URL fetcher** that retrieves a web page and returns its text — small
enough to follow, real enough to exercise the whole contract.

`tools/weather` is the worked reference if you want a finished example beside
you.

> Ask Claude to "add a tool" and the `add-tool` skill walks this same path.

---

## 1. Create the package

```bash
mkdir -p tools/fetch/src
cp tools/echo/tsconfig.json tools/echo/eslint.config.mjs tools/echo/vitest.config.ts tools/fetch/
```

`tools/fetch/package.json`:

```json
{
  "name": "@homelab/tool-fetch",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": { ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" } },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "dev": "tsc -p tsconfig.json --watch --preserveWatchOutput",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "lint": "eslint src",
    "test": "vitest run",
    "clean": "rm -rf dist .turbo"
  },
  "dependencies": {
    "@homelab/tool-sdk": "workspace:*",
    "zod": "4.4.3"
  },
  "devDependencies": {
    "@homelab/config": "workspace:*",
    "@types/node": "26.3.0",
    "eslint": "10.9.1",
    "typescript": "5.9.3",
    "vitest": "4.1.11"
  }
}
```

```bash
pnpm install
```

A tool depends only on `tool-sdk` and `zod`. It never imports the database, the
queue, or anything from `apps/`.

---

## 2. Define the schemas

This is the most consequential step: these two schemas become the run form, the
node config panel, the API validation, and the paths downstream nodes can bind
to.

`tools/fetch/src/index.ts`:

```ts
import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';

const inputSchema = z.object({
  url: z.url().describe('The page to fetch'),
  maxBytes: z
    .number()
    .int()
    .min(1024)
    .max(5_000_000)
    .default(500_000)
    .describe('Stop reading after this many bytes'),
  saveArtifact: z.boolean().default(false).describe('Also store the body as a file'),
});

const outputSchema = z.object({
  url: z.string(),
  status: z.number().int(),
  contentType: z.string(),
  bytes: z.number().int(),
  text: z.string(),
  artifactId: z.string().nullable(),
  fetchedAt: z.string(),
});
```

Every `.describe()` becomes help text under its field. Every `.default()` is the
value the form and the node start with — declared once, here, not repeated in the
UI.

---

## 3. Implement `execute`

```ts
export const fetchTool = defineTool({
  id: 'web.fetch',
  name: 'Fetch URL',
  version: '1.0.0',
  description: 'Retrieves a web page and returns its text.',
  category: 'data',
  inputSchema,
  outputSchema,

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    await ctx.reportProgress(10, `Fetching ${input.url}`);

    let response: Response;
    try {
      // Always pass ctx.signal — it carries both cancellation and the timeout.
      response = await fetch(input.url, { signal: ctx.signal });
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      throw new ToolTransientError(`Could not reach ${input.url}`, error);
    }

    if (response.status >= 400 && response.status < 500) {
      throw new ToolPermanentError(`${input.url} returned ${response.status}`);
    }
    if (!response.ok) {
      throw new ToolTransientError(`${input.url} returned ${response.status}`);
    }

    const body = await response.text();
    const text = body.slice(0, input.maxBytes);
    await ctx.reportProgress(80, `Read ${text.length} characters`);

    let artifactId: string | null = null;
    if (input.saveArtifact) {
      const stored = await ctx.saveArtifact(Buffer.from(text, 'utf8'), {
        filename: 'page.txt',
        kind: 'TEXT',
        mimeType: 'text/plain; charset=utf-8',
      });
      artifactId = stored.id;
    }

    await ctx.reportProgress(100, 'Done');

    return {
      url: input.url,
      status: response.status,
      contentType: response.headers.get('content-type') ?? 'unknown',
      bytes: Buffer.byteLength(text, 'utf8'),
      text,
      artifactId,
      fetchedAt: new Date().toISOString(),
    };
  },
});

export default fetchTool;
```

Two things worth doing properly:

- **Classify failures.** A 404 will not become a 200 on retry;
  `ToolPermanentError` says so and saves three attempts.
- **Pass `ctx.signal` everywhere.** A tool that ignores it holds its resource
  reservation until the worker gives up, blocking every other job.

---

## 4. Declare resources, timeout and retries

```ts
  timeoutMs: 30_000,
  retry: { attempts: 3, backoffMs: 1000 },
  node: { icon: 'Globe' },
```

No `resources` — this is an HTTP call, so it reserves nothing and is admitted
immediately. A GPU tool would declare:

```ts
  resources: { vramMb: 8000, cpuCores: 4, memoryMb: 8000 },
  timeoutMs: 15 * 60_000,
```

See [resource-requirements.md](resource-requirements.md) for how to pick numbers.
If the tool had an external side effect — an upload, a send — add
`idempotent: false` so a retry can never duplicate it.

---

## 5. Write a test

```ts
// tools/fetch/src/index.test.ts
import { describe, expect, it, vi, afterEach } from 'vitest';
import { ToolPermanentError } from '@homelab/tool-sdk';
import { fetchTool } from './index.js';

const ctx = {
  jobId: 'test',
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  storage: {} as never,
  signal: new AbortController().signal,
  workflowRunId: null,
  nodeId: null,
  reportProgress: vi.fn(),
  saveArtifact: vi.fn(),
};

afterEach(() => vi.unstubAllGlobals());

describe('fetchTool', () => {
  it('returns the body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }),
      text: async () => '<h1>hello</h1>',
    }));

    const result = await fetchTool.execute(
      { url: 'https://example.com', maxBytes: 1000, saveArtifact: false }, ctx,
    );
    expect(result.text).toBe('<h1>hello</h1>');
  });

  it('treats a 404 as permanent, not retryable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    await expect(
      fetchTool.execute({ url: 'https://example.com', maxBytes: 1000, saveArtifact: false }, ctx),
    ).rejects.toBeInstanceOf(ToolPermanentError);
  });
});
```

Stub the network. A unit test that needs the internet fails for reasons that have
nothing to do with the code.

---

## 6. Register it

`packages/tool-registry/src/index.ts` — one line:

```ts
import { fetchTool } from '@homelab/tool-fetch';

export const toolRegistry = new ToolRegistry().registerAll([
  echoTool,
  weatherTool,
  timeTool,
  loggerTool,
  fetchTool,          // ← here
]);
```

Add `"@homelab/tool-fetch": "workspace:*"` to that package's dependencies, then
`pnpm install`.

Registration validates the id, the semver version, and the required fields, so a
malformed tool fails at process start rather than at first use.

---

## 7. You now have a node

Nothing further to do. Rebuild and restart:

```bash
pnpm turbo build && pnpm dev
```

Registering produced, at the same instant:

- ✓ a card in the tool library, with health
- ✓ a manual run page with a generated form
- ✓ a palette entry in the workflow editor, grouped under `data`
- ✓ a node whose inspector is built from `inputSchema`
- ✓ `url`, `status`, `text`… offered to downstream binding pickers
- ✓ resource-aware scheduling, retries, timeout, cancellation
- ✓ log trail and execution history
- ✓ `GET /tools` discovery for a future orchestrator

See [node-generation.md](node-generation.md) for how.

---

## 8. Run it manually

Open **Tools → Fetch URL → Run**, or:

```bash
curl -X POST localhost:3001/jobs \
  -H "Authorization: Bearer $HOMELAB_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"toolId":"web.fetch","input":{"url":"https://example.com"}}'
```

The run page shows progress, logs, output and artifacts, with a rerun button.
Do this before putting the tool in a workflow — it is the fastest way to find a
schema mistake.

---

## 9. Put it in a workflow

**Automation → New workflow.** Drag *Fetch URL* onto the canvas, set its `url`,
then drag *Logger* and connect them.

On the Logger node, switch its `data` field from **Value** to **From node** and
pick `web.fetch → text`. The picker only offers paths the source tool actually
declares, so the binding cannot name something that will not exist.

Save. The editor validates as you build; problems appear in the header with the
node that owns each one.

---

## 10. Execute it

Press **Run**. You land on the run page: the graph with live node status, and a
table with each node's status, attempts, duration, resolved input and output.

To iterate on one node without re-running the whole graph, select it and press
**Test node** — that runs it and its ancestors, through the same engine.

---

## What to do next

| Want | Read |
|---|---|
| A tool that wraps a GPU service | [resource-requirements.md](resource-requirements.md) |
| Understand what the scheduler is doing | [resource-scheduler.md](resource-scheduler.md) |
| Diagnose a workflow that failed | [debugging-workflows.md](debugging-workflows.md) |
| Every contract field | [tool-contract.md](tool-contract.md) |

**A tool never imports the database, the queue, or `apps/`.** If you find
yourself wanting to, the thing you need probably belongs on `ToolContext` —
which is a change to the SDK, not to your tool.
