# 7. Typed field bindings, not expression strings

Status: accepted

## Context

A downstream node needs values from an upstream one. The established pattern —
n8n, GitHub Actions, most CI systems — is a templating language:
`{{ $node["Weather"].json["temperature"] }}`.

Templating is flexible. It also brings an expression parser, its own validation
and error messages, its own documentation, ambiguity about what is a literal
string versus an expression, and a security question about what the evaluator can
reach.

## Decision

A node input is a discriminated union:

```ts
{ kind: 'literal', value: unknown }
{ kind: 'binding', fromNode: string, path: string }
```

A binding is **read, never evaluated**. Resolution is a dot-path lookup. There is
no parser and nothing to sandbox.

The union is stored with its `kind`, so an `expression` variant can be added
later without a migration.

## Consequences

**Bindings are checkable at save time.** The choices offered in the config panel
are computed from the upstream tools' `outputSchema`, so a binding can only name
a path the source actually declares. Validation also rejects a binding to a node
that is not a strict ancestor — the most common way to build a graph that fails
halfway through.

**There is no ambiguity.** A literal is a literal. The mode switch in the UI is
explicit rather than inferred from whether a string looks like a template, which
is how template systems end up unable to express a literal `{{`.

**No sandbox is needed**, which matters given the lab has none — see
`docs/security.md`.

The cost is that transforms cannot be expressed. You cannot write
`{{ temperature * 9/5 + 32 }}`; you need a node that does the conversion. For a
platform whose whole premise is "add another tool", that is an acceptable trade —
and arguably the better shape, since a conversion node is testable and reusable
where an inline expression is neither.

If transforms become genuinely necessary, the extension point is the union, and
existing graphs keep working because every stored binding already carries its
`kind`.
