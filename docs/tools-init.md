# `pnpm tools:init`

Brings a checkout to a state where every registered tool is runnable.

```bash
pnpm infra:up      # postgres + redis
pnpm tools:init
```

```
  AI Home Lab — tool initialisation

    time.current         v1.0.0    data       no reservation
    weather.current      v2.0.0    data       no reservation
    echo                 v1.0.0    utility    no reservation
    logger               v1.0.0    utility    no reservation

  Health

    ✓ time.current         HEALTHY      418 timezones available
    ✓ weather.current      HEALTHY
    ✓ echo                 HEALTHY
    ✓ logger               HEALTHY

  Summary

    ✓ Manifests      4 tools valid
    ✓ Environment    .env already exists — left untouched
    ✓ Resources      Wrote 4 value(s) — NVIDIA GeForce RTX 3050 6GB Laptop GPU
    ✓ Database       Migrations applied
    ✓ Registry       4 tools registered in the database
    ✓ Health         All tools reachable

  Ready. Run `pnpm dev` and open http://localhost:3000
```

## What it does

| Step | Action |
|---|---|
| **Manifests** | Imports the registry, which validates ids, versions and required fields. Prints each resolved manifest with its resource cost. |
| **Environment** | Creates `.env` from `.env.example` if absent, with a freshly generated `BETTER_AUTH_SECRET`. |
| **Resources** | Detects CPU, RAM and GPU, and writes any `RESOURCE_*` variable that is missing. |
| **Database** | `prisma migrate deploy`. |
| **Registry** | Upserts a `tool` row per registered tool, so a new tool appears without a manual migration. |
| **Health** | Probes every tool in parallel and records the result. |

Exit code is 0 only when every step succeeded.

## Idempotency

Safe to run after every `git pull`. Specifically:

- **`.env` is never overwritten.** If it exists, it is left alone.
- **`RESOURCE_*` values are never overwritten.** Only variables that are absent
  are appended. A budget you deliberately lowered survives a re-run — that is the
  whole difference between this being safe to repeat and being a footgun.
- **Migrations are `deploy`, not `dev`.** Already-applied migrations are skipped;
  nothing is generated or reset.
- **Registry sync is an upsert with an empty update**, so the enabled flag and
  health history are preserved.

## Detection and headroom

```
CPU cores  →  os.cpus().length
Memory     →  80 % of os.totalmem()
VRAM       →  90 % of nvidia-smi's reported total, summed across GPUs
GPU slots  →  1 when a GPU is present, else 0
```

Headroom exists because the OS, Postgres, Redis and the display server also need
memory, and a lab that swaps is slower than a lab that queues. `GPU_SLOTS` is 1
even when the VRAM arithmetic would allow two, because two models sharing a card
usually thrash — raise it deliberately.

No NVIDIA GPU means `RESOURCE_VRAM_MB=0` and `RESOURCE_GPU_SLOTS=0`. GPU tools
then fail at submit with *"this lab has no GPU configured"* rather than queueing
forever.

## Failure behaviour

Steps are reported individually, and a failure is explained rather than dumped
as a stack trace:

```
    × Database       Migration failed — is Postgres up? Try `pnpm infra:up`.
```

If the database is unreachable, registry sync and health checks are skipped
rather than emitting a wall of identical connection errors.

An unhealthy tool is **reported but does not fail the run** — a lab where one
external service is down should still start.

## Secrets

`tools:init` never writes a secret to source control. It writes to `.env`, which
is gitignored, and the only value it generates is the auth secret. A tool needing
an API key documents it in `.env.example` as a commented line; you fill it in.

## When to run it

| Situation | Why |
|---|---|
| First clone | Everything. |
| After adding a tool | Registry sync and a health check for the new tool. |
| After a schema change | Migrations. |
| After changing hardware | It will *not* rewrite existing `RESOURCE_*` values — delete them from `.env` first, then re-run. |
| Diagnosing "is everything wired up" | The health table answers it in one screen. |
