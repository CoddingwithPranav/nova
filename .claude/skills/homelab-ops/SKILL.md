---
name: homelab-ops
description: Use to run, inspect, or debug the running home lab — starting services, reading logs, inspecting the queue, diagnosing stuck or failed jobs, and port conflicts. Triggers on "start the lab", "it's not working", "job is stuck", "check the queue", "port in use", "why did that fail".
---

# Running and debugging the lab

## Ports

Chosen to avoid containers already on this machine. Check before changing them.

| Service | Port | Why not the default |
|---|---|---|
| Dashboard | 3000 | — |
| API | 3001 | — |
| Postgres | **5434** | 5432 and 5433 are taken |
| Redis | **6380** | 6379 is taken |

```bash
ss -ltnp | grep -E ':(3000|3001|5434|6380)'   # what is actually listening
```

## Start

```bash
pnpm infra:up      # postgres + redis
pnpm dev           # dashboard, API, worker via turbo
```

Apps run on the host, not in containers, so tools keep direct GPU access.

## Health checks, cheapest first

```bash
curl -s localhost:3001/health | jq          # API + database
docker compose -f docker/compose.dev.yml ps # infra
redis-cli -p 6380 ping                      # redis
docker exec homelab-dev-postgres-1 psql -U homelab -d homelab -c '\dt'
```

## Reading the queue

```bash
redis-cli -p 6380 KEYS 'bull:homelab-jobs:*'
redis-cli -p 6380 LLEN bull:homelab-jobs:wait      # waiting
redis-cli -p 6380 ZCARD bull:homelab-jobs:failed   # failed
```

Remember: **the database is the source of truth, BullMQ is transport.** A job
missing from Redis is normal — completed entries are evicted on a timer. Judge
state from the `job` table.

```bash
docker exec homelab-dev-postgres-1 psql -U homelab -d homelab \
  -c "SELECT id, \"toolId\", status, progress, error FROM job ORDER BY \"createdAt\" DESC LIMIT 10;"
```

## Diagnosing

**A job sits at QUEUED.** The worker is not consuming. Check it is running and
that both it and the API point at the same `REDIS_URL`.

**A job sits at RUNNING with no progress.** The tool is not calling
`reportProgress`, or it is blocked on an external service. Check the tool's
health on the Tools page and the worker log for that `jobId` — worker logs are
one JSON object per line:

```bash
pnpm --filter @homelab/worker dev 2>&1 | grep '"jobId":"<id>"'
```

**A job is stuck RUNNING after a worker crash.** Restart the worker — it fails
orphaned RUNNING rows on startup (`apps/worker/src/recovery.ts`). Nothing stays
running forever.

**Cancel does nothing.** The tool is ignoring `ctx.signal`. Cancellation is
cooperative; see the `add-tool` skill.

**The dashboard shows no live progress.** Confirm exactly one open connection
to `/jobs/stream` in devtools. If it is reconnecting, the API restarted or CORS
is rejecting credentials — `CORS_ORIGIN` must match the dashboard origin
exactly.

**"Nest can't resolve dependencies" on API start.** Something switched the API
to an esbuild-based runner. It must build with `tsc`; see `stack-versions`.

**Postgres restart-loops.** The Postgres 18 image needs its volume mounted at
`/var/lib/postgresql`, not `/var/lib/postgresql/data`.

## Migrations

```bash
pnpm db:migrate    # create + apply (use the db-migrate skill)
pnpm db:studio     # browse the data
```

## Reset

```bash
pnpm infra:down                                        # keep data
docker compose -f docker/compose.dev.yml down -v       # destroy data
rm -rf storage/images storage/videos storage/audio storage/text storage/json
```

Destroying the volume deletes every job, artifact record, and user account.
Artifact files on disk are separate — clear both or the database will reference
files that no longer exist.
