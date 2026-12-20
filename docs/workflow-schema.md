# The workflow graph

A workflow is plain JSON, validated by `workflowGraphSchema` in
`packages/shared/src/workflow.ts`. One schema, three consumers: the editor
writes it, the API validates it, the engine executes it.

## Shape

```json
{
  "version": 1,
  "nodes": [
    {
      "id": "w",
      "toolId": "weather.current",
      "label": "Current Weather",
      "position": { "x": 0, "y": 0 },
      "inputs": {
        "location": { "kind": "literal", "value": "Pune, India" }
      }
    },
    {
      "id": "t",
      "toolId": "time.current",
      "position": { "x": 260, "y": 0 },
      "inputs": {
        "timezone": { "kind": "binding", "fromNode": "w", "path": "location.timezone" },
        "instant":  { "kind": "binding", "fromNode": "w", "path": "observedAt" }
      }
    }
  ],
  "edges": [{ "id": "e1", "source": "w", "target": "t" }]
}
```

- **`nodes[].id`** — unique within the graph, and referenced by bindings. The
  editor generates readable ids (`weather-current-1`); hand-written ids are fine.
- **`nodes[].toolId`** — which registered tool runs. The node itself has no logic.
- **`position`** — canvas coordinates. The only purely cosmetic field.
- **`inputs`** — keyed by the tool's input field name. Absent keys fall back to
  the tool's own Zod defaults, so the default lives in one place.
- **`edges`** — execution order. An edge means "source must complete before
  target starts". Data flow is bindings, not edges.

## Literals and bindings

```ts
{ kind: 'literal', value: unknown }
{ kind: 'binding', fromNode: string, path: string }
```

A binding is **read, never evaluated** — it names a node and a dot path, and
resolution is a lookup. There is no expression language and therefore nothing to
sandbox. See [ADR 0007](adr/0007-typed-bindings-over-expressions.md).

Paths support nesting and array indices: `location.timezone`, `items.0.id`.

The discriminated union is what makes this extensible: an `expression` variant
can be added later without a migration, because every stored binding already
carries its `kind`.

### Empty literals

A literal whose value is `''` or `undefined` is omitted from the resolved input,
so the tool's schema default applies. `false` and `0` are kept — they are values,
not absences.

## What validation rejects

`validateGraph` reports everything wrong at once rather than one failure at a
time, so a save tells you about all four broken nodes instead of making you fix
them serially.

| Problem | Why it is a save-time error |
|---|---|
| Unknown `toolId` | Nothing would run. |
| Disabled tool | It would be rejected at submit. |
| Duplicate node id | Bindings would be ambiguous. |
| Edge to or from a missing node | Dangling dependency. |
| Self-edge | A node cannot precede itself. |
| Cycle | No execution order exists. Reported alone — binding checks assume a DAG. |
| Required input unset | It cannot be filled at run time. |
| Input the tool does not declare | A typo, or a schema that changed under the graph. |
| Binding to a non-ancestor | The value may not exist yet when the node runs — the most common way to build a graph that fails halfway. |
| Binding to a path the source does not produce | Checked against the source tool's `outputSchema`. |

Unknown schema shapes (`additionalProperties`, unions, opaque values) are
*accepted* rather than rejected: refusing a path we cannot see would block
legitimate graphs, and the run-time resolver reports a genuinely missing value
with a clear message anyway.

## Versioning

Editing a workflow **appends** a `workflow_version` row; it never rewrites one.
Runs reference a version by id, so the graph shown on a run page is always the
graph that actually executed, however many times the workflow has been edited
since.

`workflow.currentVersion` is a denormalised pointer to the newest version, so
listing does not need a correlated subquery per row.

## Export and import

```bash
GET  /workflows/:id/export     -> { name, description, graph }
POST /workflows/import         <- { name, description, graph }
```

The exported form carries no ids, no run history, and no machine-specific
values — it is portable between labs. Import creates a new workflow at version 1.

The dashboard exports through a blob rather than a link to the API, so the
download carries the session cookie like every other request.

## Editing by hand

The graph is ordinary JSON, so scripted authoring works:

```bash
curl -X POST localhost:3001/workflows \
  -H "Authorization: Bearer $HOMELAB_API_KEY" \
  -H 'content-type: application/json' \
  -d @my-workflow.json
```

`POST /workflows/validate` checks a graph without saving it, which is what the
editor calls while you build.
