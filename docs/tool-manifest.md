# The tool manifest

A `ToolDefinition` is what an author writes. A **manifest** is what everything
else reads: the same tool with every default resolved and both schemas
converted to JSON Schema.

`packages/tool-sdk/src/manifest.ts`.

## Why the distinction exists

A tool declares only what differs from the defaults. If each consumer applied
those defaults itself, the API, the scheduler and the worker would each have
their own idea of what "no timeout declared" means — and they would drift.
Resolving once, centrally, makes that impossible.

```ts
resolveToolManifest(tool) -> {
  id, name, version, description, category,
  inputSchema:  Record<string, unknown>,   // JSON Schema
  outputSchema: Record<string, unknown>,   // JSON Schema
  resources: { cpuCores, memoryMb, gpu, vramMb },
  timeoutMs, retry: { attempts, backoffMs },
  idempotent,
  node: { label, icon, brand, brandField, hidden },
}
```

Every field is JSON-safe, so the manifest serialises directly to any consumer.

## Resolution rules

| Rule | Reason |
|---|---|
| `vramMb > 0` implies `gpu: true` | The two cannot disagree — asking for VRAM is asking for the GPU. |
| `timeoutMs` defaults to 300 000 | Long enough for a model load, short enough to notice a hang. |
| `retry.attempts` clamped to 1–10 | Ten failed attempts is a broken tool, not a flaky network. |
| `idempotent` defaults to `true` | A tool must opt *out* of retries, so an oversight never silently duplicates a side effect. |
| Missing resources means **nothing reserved** | Most tools are HTTP calls; queueing them behind a budget they do not need would be a needless bottleneck. |

## Who reads it

| Consumer | Reads |
|---|---|
| `GET /tools` | the whole manifest — the single discovery surface |
| Tool library page | name, description, category, health, resources, timeout |
| Manual run form | `inputSchema` |
| Node palette | name, description, category, `node.icon`, `node.brand`, `node.hidden` |
| Node config panel | `inputSchema` |
| Binding picker | upstream tools' `outputSchema` |
| Graph validation | both schemas |
| Admission loop | `resources` |
| Tool worker | `timeoutMs`, `retry`, `idempotent` |

Nothing in that list required a code change when the manifest gained resource
fields — they were added to the DTO and every consumer that cared picked them
up. That is the property to preserve when adding a field.

## Discovery

```bash
curl -H "Authorization: Bearer $HOMELAB_API_KEY" localhost:3001/tools
```

```json
[
  {
    "id": "weather.current",
    "name": "Current Weather",
    "version": "1.0.0",
    "description": "Looks up current conditions for a place by name.",
    "category": "data",
    "enabled": true,
    "inputSchema":  { "type": "object", "properties": { … }, "required": ["location"] },
    "outputSchema": { "type": "object", "properties": { … } },
    "resources": { "cpuCores": 0, "memoryMb": 0, "gpu": false, "vramMb": 0 },
    "timeoutMs": 20000,
    "retry": { "attempts": 3, "backoffMs": 1500 },
    "idempotent": true,
    "node": { "label": "Current Weather", "icon": "CloudSun", "brand": null, "brandField": null, "hidden": false },
    "health": { "status": "HEALTHY", "checkedAt": "2026-08-26T04:41:00.000Z" }
  }
]
```

This response is deliberately complete enough that a future orchestrator can
choose a tool, construct valid input, and understand what its output will look
like — without any additional endpoint.

## Versioning

A tool's `version` is informational: it appears in the UI and in the log trail,
and it tells you which build produced a given output. It does **not** gate
execution — the registry holds exactly one implementation per id at a time.

That is the right trade for a personal lab. If you need two versions live at
once, register them under distinct ids (`sdxl.v1`, `sdxl.v2`); saved graphs then
pin the id they were built against and keep working, which a shared id could not
promise.

## Adding a manifest field

1. Add it as optional to `ToolDefinition` in `packages/tool-sdk/src/tool.ts`.
2. Give it a default in `resolveToolManifest`.
3. Add it to `toolDtoSchema` in `packages/shared/src/tool.ts`.
4. Read it where it matters.

Steps 1 and 2 keep every existing tool compiling. Skipping step 2 is what breaks
them.
