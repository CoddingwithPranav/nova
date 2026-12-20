# 8. Automation nodes are derived from tools, never registered

Status: accepted

## Context

The requirement was explicit: registering a tool must make it available as an
automation node, without a second implementation.

The conventional approach is a node registry — a map from tool id to a node
descriptor, or a React component per tool. Either creates a second place where a
tool's inputs, outputs and appearance are described, and the two drift the first
time someone adds a schema field and forgets the other file.

## Decision

There is no node registry. The palette, the node, and the config panel are
computed from `GET /tools`, which serves the resolved manifests.

- **`ToolNode`** is one React component used for every tool.
- **`NodePalette`** is `GET /tools` grouped by `category`.
- **`NodeInspector`** builds its controls from `inputSchema`.
- **The binding picker** offers paths from upstream tools' `outputSchema`.

Adding a tool is one line in `packages/tool-registry`. Adding a *field* to a tool
is one line in its Zod schema.

## Consequences

A tool cannot exist without a working node, and a node cannot describe something
the tool does not accept. The class of bug where the UI offers a field the worker
rejects is not fixed here — it is unrepresentable.

Icons are named in the manifest (`node.icon`) and resolved from lucide-react at
render time, so a tool package chooses its own glyph without the dashboard
shipping a lookup table that has to be updated for every new tool. An unknown
name falls back rather than throwing: a typo in a manifest must not blank the
canvas.

Node appearance is limited to what the manifest can express — label, icon,
category accent, and the schema-derived controls. A tool cannot ship a bespoke
config UI. That is the trade, and it is the right one: a bespoke UI is exactly
the second implementation this decision exists to prevent. If one is ever truly
needed, the honest way to add it is a manifest field naming a component the
dashboard knows about — keeping the tool as the source of truth.

Every node has one input handle and one output handle. Edges express execution
order; data flow is expressed by bindings. A handle per output field would have
to be regenerated whenever a schema changed, and saved graphs would break on a
rename.
