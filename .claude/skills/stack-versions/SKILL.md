---
name: stack-versions
description: Use before adding, upgrading, or writing code against any dependency in this monorepo. Resolves the real current version from the npm registry, checks dist-tags for pre-release traps, and pulls current API docs. Triggers on "add a package", "upgrade", "bump", "latest version", "is X still the way to do this".
---

# Stack versions

Never write dependency code or pick a version from memory. This repo has already
been bitten three times by assumptions that were true a year ago.

## Procedure

**1. Resolve the real version — and check the dist-tags.**

```bash
npm view <package> version        # what "latest" points at
npm view <package> dist-tags      # what "latest" actually IS
```

`latest` is not always a stable release. Prisma's `latest` currently points at
`8.0.0-rc.10` while the stable line is `7.10.0` under the `prev` tag. A bare
`pnpm add prisma` installs a release candidate.

**Rule: if `dist-tags.latest` contains `-rc`, `-beta`, `-alpha`, or `-canary`,
pin the stable version explicitly and record why in `docs/adr/`.**

**2. Check it against what the repo already pins.**

```bash
grep -rn '"<package>"' --include=package.json apps packages tools
```

Versions are pinned exactly (no `^`) so every workspace resolves identically.
Upgrade all of them together or none.

**3. Read the current docs before writing code.**

Use the context7 MCP server (`resolve-library-id`, then `query-docs`) rather
than recalling an API. Major versions in this stack have moved recently:

- Prisma 7 removed `url` from the datasource block — it lives in
  `prisma.config.ts`, and the client needs a driver adapter (`@prisma/adapter-pg`).
- Better Auth 1.7 moved `prismaAdapter` to `@better-auth/prisma-adapter` and
  added a required `account.issuer` column.
- Next 16 dropped the `eslint` key from `next.config.ts`.
- typescript-eslint 8.x cannot load the TypeScript 7 API, so this repo pins
  TypeScript 5.9.3 (see `docs/adr/0004`). Do not bump it without checking that
  `pnpm turbo lint` still runs.

**4. Install with the exact version.**

```bash
pnpm --filter <workspace> add <package>@<exact-version>
```

pnpm 11 enforces a minimum release age and will add fresh versions to
`minimumReleaseAgeExclude` in `pnpm-workspace.yaml`. It also asks about build
scripts through `allowBuilds` — answer deliberately: `true` for compilers and
native builds the code needs, `false` for analytics (`@scarf/scarf`) and
optional native accelerators.

**5. Verify the build actually passes.**

```bash
pnpm turbo build typecheck
```

## Known traps in this repo

| Trap | What happens | Fix |
|---|---|---|
| `prisma@latest` | Installs an 8.x RC | Pin `7.10.0` |
| `tsx` for the API | esbuild drops decorator metadata; NestJS DI fails with "Nest can't resolve dependencies" | The API dev script uses `tsc --watch` + `node --watch`. Never switch it to tsx or esbuild. |
| Node 25 | Prisma prints "only supports 20.19+, 22.12+, 24.0+" | Node 24 LTS (`.nvmrc`) |
| Postgres 18 image | Restart loop on a `/var/lib/postgresql/data` volume | Mount at `/var/lib/postgresql` |

Add a row here whenever a version assumption costs you time.
