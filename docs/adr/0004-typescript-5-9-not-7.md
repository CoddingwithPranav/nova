# 4. TypeScript 5.9, not 7.0

Status: accepted

## Context

TypeScript 7.0 (the native compiler) is the current stable release and was the
first choice for this repo. It compiles everything here correctly, including
the `emitDecoratorMetadata` output NestJS dependency injection relies on —
verified directly before adopting it.

`typescript-eslint` 8.68 refuses to load against it: *"typescript-eslint does
not support TS 7.0."* Support is tracked in typescript-eslint#10940. The
suggested workaround is running the linter side by side against a TypeScript 6
beta.

## Decision

Pin TypeScript **5.9.3** across every workspace.

## Consequences

Linting is a quality gate that runs on every change, and this project's rules
catch real hazards. Trading a working linter for a faster compiler is the wrong
way round on a codebase this size — the type checker takes about a second.

The workaround was rejected: it depends on a beta of a major version, for a
gain that is only compile speed.

Revisit when typescript-eslint ships TS 7 support. The upgrade should be a
one-line version bump per workspace plus `pnpm turbo build typecheck lint`.

## Related

`emitDecoratorMetadata` is why the API cannot be run through `tsx` or any other
esbuild-based runner — esbuild does not emit it, and NestJS DI fails at boot
with "Nest can't resolve dependencies". The API dev script uses `tsc --watch`
plus `node --watch`. See the `stack-versions` skill.
