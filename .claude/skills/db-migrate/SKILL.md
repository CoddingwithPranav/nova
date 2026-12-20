---
name: db-migrate
description: Use when changing the Prisma schema — adding a model or column, changing an enum, adding an index. Covers the migration, client regeneration, and the dependent code that must be updated in the same pass. Triggers on "add a field", "change the schema", "new table", "migration".
---

# Changing the database schema

The schema lives at `packages/db/prisma/schema.prisma`. Everything else reads
the generated client through `@homelab/db` — nothing outside that package
imports `@prisma/client` directly.

## Prisma 7 specifics

- The datasource block has **no `url`**. The connection string is in
  `packages/db/prisma.config.ts` for the CLI, and passed to the `PrismaPg`
  driver adapter at runtime in `src/client.ts`.
- The generator emits **TypeScript** into `packages/db/generated/`, which is
  compiled alongside `src/` (hence `rootDir: "."`). It is gitignored.
- `prisma migrate dev` has no `--skip-generate` flag.

## Procedure

**1. Edit the schema.** Follow the conventions already there: `@@map` to
snake_case table names, `@@index` on every column you filter or sort by,
`onDelete: Cascade` for owned children.

**2. Migrate.**

```bash
pnpm db:migrate    # prompts for a name; use a short snake_case one
```

Never hand-edit an applied migration. Add a new one instead.

**3. Update the shared contract if the change is user-visible.**

`packages/shared/src/job.ts` holds the Zod DTOs the API, worker, and dashboard
all compile against. A new column that the dashboard should see needs:

- the field added to the matching schema in `packages/shared`
- the DTO mapper in `apps/api/src/jobs/jobs.service.ts` updated

**The `JobStatus` enum exists in two places** — the Prisma enum and
`JOB_STATUSES` in `packages/shared/src/job.ts`. They must match exactly. If you
change one, change the other, and check `STATE_STYLES` in
`apps/dashboard/src/components/status.tsx`, which needs an entry per state.

**4. Rebuild and typecheck.**

```bash
pnpm turbo build typecheck
```

The generated client is a build input, so `@homelab/db` must rebuild before
anything that depends on it. Turborepo handles the ordering; a stale error
usually means a `pnpm turbo build` was skipped.

**5. Verify.**

```bash
pnpm db:studio     # the column exists and holds what you expect
```

Then exercise the path end to end — submit a job, watch it complete, and
confirm the new field appears where it should.

## Auth tables

`User`, `Session`, `Account`, and `Verification` have a shape Better Auth
requires. Do not rename their columns. To check the required shape after a
Better Auth upgrade:

```bash
node --input-type=module -e "
import { getAuthTables } from './node_modules/.pnpm/@better-auth+core@*/node_modules/@better-auth/core/dist/db/index.mjs';
console.log(JSON.stringify(getAuthTables({ emailAndPassword: { enabled: true } }), null, 2));
"
```

Better Auth 1.7 added a required `account.issuer` column this way — a signup
failing with a Prisma validation error naming an unknown field means the auth
schema drifted.
