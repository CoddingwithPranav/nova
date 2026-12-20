# Docker

Two compose files, for two different jobs.

## Development — `docker/compose.dev.yml`

Postgres and Redis only. The three apps run on the host via `pnpm dev`, which
keeps tools' direct GPU access — a container would need device passthrough for
every GPU tool, which is a lot of ceremony for a lab you are actively editing.

```bash
pnpm infra:up      # postgres on 5434, redis on 6380
pnpm infra:down
pnpm infra:logs
```

Ports are offset because 5432/5433 and 6379 are commonly already taken.

Postgres 18 wants its volume at `/var/lib/postgresql`, not `/var/lib/postgresql/data`.

## Full stack — `docker/compose.yml`

Everything built from source, for running the lab as a service.

```bash
docker compose -f docker/compose.yml up --build
```

| Service | Notes |
|---|---|
| `postgres`, `redis` | With healthchecks the others depend on. |
| `migrate` | Runs `prisma migrate deploy` once, then exits. Everything else waits for it to complete successfully. |
| `registry-sync` | Runs `tools-init.ts --no-env` once, then exits. Without it a fresh production database has no tools and the palette is empty. |
| `api` | Bound to `127.0.0.1:3001` — nginx is the only thing that should reach it. Artifact bytes live in MinIO. |
| `worker` | Admission loop, tool worker, orchestrator. `stop_grace_period: 120s`, because its SIGTERM drain closes two BullMQ workers, the shared browser and three Redis connections. |
| `dashboard` | Bound to `127.0.0.1:3000`. Waits for the API to be *healthy*, not merely started. |
| `kokoro` | Text-to-speech on the CPU, reached as `http://kokoro:8880`; never published. |
| `housekeeper` | The one container holding `/var/run/docker.sock`. It reports usage and reclaims build cache plus dangling images (Settings → Storage → Reclaim) — never volumes, never a tagged image — and once a minute restarts a `homelab.autoheal` service that has stayed unhealthy or pinned at its memory ceiling (`heal.mjs`: at most once per 15 min, four times per 6 h; `GET /heal` lists what it did). `read_only`, 128 MB. |
| `gateway` | The AI gateway (`gateway/`, `docker/Dockerfile.gateway`): Playwright Firefox on imported profiles, Xvfb + x11vnc started only while someone signs in through Settings → Gateway. Reached as `http://gateway:8000`; never published; profiles on the `gateway-data` volume; `shm_size: 1g` because Firefox renders through `/dev/shm`. Restarts itself once after an import adds a new account. Opt-in on a laptop: `pnpm gateway:up`. Closes an account's browser after 15 idle minutes, or after one when the container passes 80% of its limit (`core/idle.py`; `BROWSER_IDLE_SECONDS`, `BROWSER_PRESSURE_IDLE_SECONDS`, `MEMORY_PRESSURE_RATIO`). |

Every long-running service has `memswap_limit` equal to `mem_limit` (a
container at its ceiling is OOM-killed in its own cgroup instead of swapping
the whole host), `init: true` (a PID 1 that reaps), a low `cpu_shares` on the background services so they wait when the API or database wants a core, and an `oom_score_adj`
that keeps Postgres, Redis, MinIO and the API over a browser or a TTS server
when the host itself runs short. See "The box is at load 300" in
[server-operations.md](server-operations.md) for the day that set all three.

Both app services read `env_file: ../.env` and then override only the variables
whose value differs inside the compose network. The explicit list this replaced
silently dropped `HTTP_ALLOWED_HOSTS`, `RESOURCE_*`, `ARTIFACT_MAX_BYTES`,
`KAGGLE_*` and `HOMELAB_API_KEY`.

The images are Debian slim, not Alpine, for glibc. Alpine carries both
`chromium` and `ffmpeg`, so that is not the reason; `sharp` is — it resolves a
different optional package per libc, and musl arm64 is the thinnest corner of
that matrix.

Either way the image installs `ffmpeg` and `chromium` from the distribution and
points `FFMPEG_PATH` and `BROWSER_EXECUTABLE_PATH` at them. `ffmpeg` because
the runtime stage's `pnpm install --prod --ignore-scripts` suppresses
`ffmpeg-static`'s downloader; `chromium` because `playwright-core` is a client
only and drives a browser it does not ship. Chromium is roughly 400 MB of the
image — drop it if you never use the screenshot and PDF nodes.

For running this behind a reverse proxy with a real certificate, see
[deployment.md](deployment.md).

`BETTER_AUTH_SECRET` is required with no default — the compose file fails fast
rather than starting an auth system with a predictable secret.

### GPU access

`compose.yml` does not request GPUs. A GPU tool running in the worker container
needs, with the NVIDIA container toolkit installed:

```yaml
  worker:
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
```

Set `RESOURCE_VRAM_MB` explicitly for the container — detection inside a
container without the toolkit reports no GPU, and the scheduler would then refuse
every GPU job.

## Dockerized tools — the seam, not yet the implementation

Tools currently run in-process, or call an external HTTP service. Container-per-
tool execution is deferred, but the architecture already has the seam it attaches
to: a tool is only an `execute(input, ctx)` function, and nothing above it knows
how the work happens.

The shape it would take:

```
tools/background-removal/
  package.json          the adapter — schemas, resources, execute
  Dockerfile            the image
  manifest.json         image tag, entrypoint, mounts
  upstream/             pinned third-party source (submodule or release)
```

Design constraints already settled, worth honouring when it is built:

- **`execute` stays the contract.** A Docker runtime is an implementation of
  `execute`, not a new kind of tool. The workflow engine must not learn about
  containers.
- **Resources are declared the same way.** `resources.vramMb` is what the
  scheduler reserves whether the work happens in-process, over HTTP, or in a
  container.
- **`ctx.signal` must stop the container.** Cancellation that leaves an orphan
  container holding VRAM is the failure mode that stops the whole lab scheduling.
- **Upstream code is pinned and unmodified.** Submodules or pinned releases, with
  our adapter kept separate, so a tool update can pull upstream independently.
  Respect the licences.
- **The host Docker socket is privileged access.** Mounting it into a service
  that runs generated code is equivalent to root on the host. See
  [security.md](security.md).

## Storage

Artifact bytes live in MinIO, on the **named volume `minio-data`** — not in a
bind mount into the repository, which is where they used to go. Full detail is
in [storage.md](storage.md); the container-shaped parts:

**`docker compose down` does not delete artifacts.** It removes containers and
networks and leaves named volumes alone. A container recreated from scratch
still sees every object.

**`docker compose down -v` deletes them permanently.** The `-v` removes named
volumes — `minio-data`, `postgres-data` and `redis-data` together. No prompt, no
undo. It is the only command here that destroys data.

**Development publishes 9100 (S3) and 9101 (console)**, because `pnpm dev` runs
the apps on the host and they have to reach MinIO over localhost. **Production
publishes neither**: `api` and `worker` address it as `http://minio:9000` on the
compose network, so the object store is never on the LAN.

**Credentials come from the environment with no defaults.** `MINIO_ROOT_USER`,
`MINIO_ROOT_PASSWORD`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` all use the
`:?` form in `compose.yml`, the same as `BETTER_AUTH_SECRET` — the stack fails to
start rather than coming up with a predictable object-store password.

Note that `docker compose -f docker/compose.dev.yml` resolves `${...}` against
`docker/.env`, **not** the repository root `.env`. The dev defaults in the
compose file and the values `pnpm tools:init` writes are deliberately the same
for that reason. A production stack should be given real values explicitly:

```bash
docker compose --env-file .env -f docker/compose.yml up -d
```

`minio-init` is a one-shot that creates the bucket, enables versioning, imports
the lifecycle rule and mints a bucket-scoped application user. It is idempotent
and runs on every `up`, the same shape as `migrate`.

The MinIO image is **pinned** to `RELEASE.2025-09-07T16-13-09Z`. The upstream
repository was archived in February 2026 and publishes nothing newer, so the tag
must not be allowed to drift — see [adr/0010](adr/0010-object-storage-behind-the-s3-api.md).

The content route serves byte ranges, so a container hosting a large video does
not push the whole file for a seek. See [artifacts.md](artifacts.md) for the
full delivery contract.
