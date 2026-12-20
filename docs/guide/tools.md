# Tools

> **Main motive, restated:** turn AI tools, including ones that have no public
> API, into scheduled, capacity-aware, recoverable background jobs that can be
> composed into workflows. Define each tool once and never describe it again.

"Tool" means two things in this repository, and this file covers both:

1. **Operator tooling:** the CLIs and scripts you run from a shell to set up,
   verify, migrate, probe, and deploy the lab (Part A).
2. **Tool nodes:** the 46 `ToolDefinition`s registered in
   `packages/tool-registry`. Each one is at once a manual run form, a workflow
   node, and an API capability (Part B).

---

## Contents

- [Part A: Operator CLIs and scripts](#part-a-operator-clis-and-scripts)
  - [How the scripts chain together](#how-the-scripts-chain-together)
  - [A1 `pnpm infra:up` / `infra:down` / `infra:logs`](#a1-pnpm-infraup--infradown--infralogs)
  - [A2 `pnpm tools:init`](#a2-pnpm-toolsinit)
  - [A3 `pnpm dev`](#a3-pnpm-dev)
  - [A4 `pnpm turbo build typecheck lint test`](#a4-pnpm-turbo-build-typecheck-lint-test)
  - [A5 `pnpm db:migrate` / `db:studio` / `db:generate`](#a5-pnpm-dbmigrate--dbstudio--dbgenerate)
  - [A6 `pnpm verify:nodes`](#a6-pnpm-verifynodes)
  - [A7 `pnpm kaggle:probe`](#a7-pnpm-kaggleprobe)
  - [A8 `gateway:contract`](#a8-gatewaycontract)
  - [A9 `gateway:record`](#a9-gatewayrecord)
  - [A10 `pnpm verify:gateway`](#a10-pnpm-verifygateway)
  - [A11 `pnpm storage:migrate`](#a11-pnpm-storagemigrate)
  - [A12 `pnpm credentials:rotate`](#a12-pnpm-credentialsrotate)
  - [A13 `scripts/deploy.sh` (and the `homelab` shortcut)](#a13-scriptsdeploysh-and-the-homelab-shortcut)
  - [A14 `scripts/smoke-test.sh`](#a14-scriptssmoke-testsh)
  - [A15 `scripts/gateway-tunnel.sh`](#a15-scriptsgateway-tunnelsh)
  - [A16 `scripts/sync-integrations.sh`](#a16-scriptssync-integrationssh)
  - [A17 `scripts/minio-init.sh`](#a17-scriptsminio-initsh)
  - [A18 Claude Code skills](#a18-claude-code-skills)
- [Part B: Tool nodes](#part-b-tool-nodes)
  - [What every tool node shares](#what-every-tool-node-shares)
  - [How to run any tool node](#how-to-run-any-tool-node)
  - [The catalogue (all 46)](#the-catalogue-all-46)
  - [Domain notes: when to use, failure modes, examples](#domain-notes-when-to-use-failure-modes-examples)
  - [Adding a tool](#adding-a-tool)
- [Related](#related)

---

# Part A: Operator CLIs and scripts

All `pnpm <name>` scripts are defined in the root `package.json`. The
TypeScript scripts in `scripts/` run with
`node --experimental-strip-types --env-file-if-exists=.env`, so they read
`.env` from the repo root and need no build step.

## How the scripts chain together

```mermaid
flowchart TD
  A[pnpm install] --> B[pnpm infra:up<br/>postgres · redis · minio]
  B --> C[pnpm tools:init<br/>.env · RESOURCE_* · migrate · registry · health]
  C --> D[pnpm dev<br/>dashboard · API · worker]
  D --> E[Settings → Integrations<br/>add credentials]
  E --> F[pnpm verify:nodes<br/>does each key actually work?]
  E --> G[pnpm verify:gateway<br/>one real Job per gateway node]
  H[gateway:contract<br/>refresh OpenAPI copy] --> I[pnpm test<br/>contract.test.ts fails = to-do list]
  J[gateway:record<br/>record live responses] --> I
  K[pnpm kaggle:probe<br/>one real Kaggle run, no stack]
  I --> L[git push]
  L --> M[homelab deploy<br/>on the server]
  M --> N[homelab doctor<br/>invariants]
  N --> O[smoke-test.sh<br/>from outside]
  P[gateway-tunnel.sh<br/>on the desktop] --> G
  Q[sync-integrations.sh<br/>copy keys local → server] --> M
```

What each step produces for the next:

| Step | Produces | Consumed by |
|---|---|---|
| `infra:up` | Postgres on 5434, Redis on 6380, MinIO on 9100 | `tools:init`, `dev` |
| `tools:init` | `.env` (if absent), `RESOURCE_*` values, applied migrations, `tool` rows | `dev`, the scheduler's budget |
| `gateway:contract` | `packages/apiwrapper-providers/gateway/openapi.json` | `contract.test.ts` |
| `gateway:record` | `packages/apiwrapper-providers/fixtures/<wrapper>/*.json` | `fixtures.test.ts` |
| `homelab backup` | `/var/backups/homelab/<stamp>/` | manual restore / rollback |

---

## A1 `pnpm infra:up` / `infra:down` / `infra:logs`

- **Purpose:** starts the three data services the lab needs for local
  development from `docker/compose.dev.yml`. The apps themselves run on the
  host under `pnpm dev`, which keeps tools' direct GPU access.
- **When to use:** before `tools:init` or `dev`, after a reboot, or whenever
  the API logs "connection refused" against 5434 or 6380.
- **How to run:**
  ```bash
  pnpm infra:up      # docker compose -f docker/compose.dev.yml up -d
  pnpm infra:logs    # follow all three
  pnpm infra:down    # stop; volumes are kept
  ```
  Requires Docker.
- **Inputs and outputs:** no inputs. It gives you Postgres 18 on **5434**,
  Redis 8 on **6380**, MinIO S3 on **9100** and its console on **9101**.
- **Example:**
  ```text
  $ pnpm infra:up
  [+] Running 4/4
   ✔ Container homelab-dev-postgres-1    Healthy
   ✔ Container homelab-dev-redis-1       Healthy
   ✔ Container homelab-dev-minio-1       Healthy
   ✔ Container homelab-dev-minio-init-1  Exited (0)
  ```
  (Illustrative. The compose project is named `homelab-dev`, and container
  names follow from that.)
- **Failure modes:**

  | Symptom | Fix |
  |---|---|
  | `port is already allocated` | The ports are offset on purpose (5432/5433/6379 are commonly taken). Something else holds 5434, 6380 or 9100. Stop it or change the mapping and `.env` together. |
  | Postgres restarts in a loop after an upgrade | Postgres 18 wants its volume at `/var/lib/postgresql`, not `.../data`. |
  | All artifacts gone | Someone ran `docker compose down -v`. Plain `down` keeps volumes. |
- **Dependencies:** Docker. Images: `postgres:18-alpine`, `redis:8-alpine`, and
  `minio/minio:RELEASE.2025-09-07T16-13-09Z`, which is pinned because the MinIO
  project was archived in Feb 2026.

---

## A2 `pnpm tools:init`

- **Purpose:** gets a checkout to the point where every registered tool can
  run. It validates manifests, writes `.env` if missing, detects the resource
  budget, applies migrations, upserts one `tool` row per registered tool, and
  health-checks each one.
- **When to use:** on a fresh clone, after every `git pull` (it's
  idempotent), and after adding a tool, so the new tool appears without a
  manual migration.
- **How to run:**
  ```bash
  pnpm tools:init              # all steps
  pnpm tools:init --no-env     # container mode: skip .env, detection, storage config, migrate
  ```
  Needs `infra:up` running. `--no-env` is what the production image uses.
- **Inputs and outputs:**

  | Step | Reads | Writes |
  |---|---|---|
  | Manifests | `packages/tool-registry` | a printed manifest table |
  | Environment | `.env.example` | `.env` with a fresh `BETTER_AUTH_SECRET` (only if `.env` is absent) |
  | Resources | `os.cpus()`, `os.totalmem()`, `nvidia-smi` | missing `RESOURCE_*` lines appended to `.env` (80 % of RAM, 90 % of VRAM, 1 GPU slot if a GPU exists) |
  | Database | `packages/db` migrations | `prisma migrate deploy` |
  | Registry | the registry | upserts into the `tool` table (keeps the enabled flag and health history) |
  | Health | each tool's `healthCheck()` | health rows |

  The exit code is 0 only if every step succeeded.
- **Example** (from `docs/tools-init.md`, trimmed to four tools):
  ```text
    AI Home Lab — tool initialisation

      time.current         v1.0.0    data       no reservation
      weather.current      v2.0.0    data       no reservation
    Health
      ✓ time.current         HEALTHY      418 timezones available
    Summary
      ✓ Manifests      4 tools valid
      ✓ Environment    .env already exists — left untouched
      ✓ Resources      Wrote 4 value(s) — NVIDIA GeForce RTX 3050 6GB Laptop GPU
      ✓ Database       Migrations applied
      ✓ Registry       4 tools registered in the database
      ✓ Health         All tools reachable

    Ready. Run `pnpm dev` and open http://localhost:3000
  ```
- **Failure modes:**

  | Symptom | Fix |
  |---|---|
  | Database step fails | `pnpm infra:up`, and check that `DATABASE_URL` points at 5434. |
  | A manifest error names a tool | That tool's `defineTool` is missing an id, version, or required field, or its schema carries `.meta({ id })` (a `$defs` ref blanks every config panel; `manifest.test.ts` refuses it). |
  | A budget you lowered came back | It can't: `RESOURCE_*` values that already exist are never overwritten. Check for a duplicate line in `.env`. |
  | Worker later refuses to boot | `CREDENTIAL_MASTER_KEYS` is empty. `tools:init` generates one only when it's absent. |
- **Dependencies:** Postgres and Redis (`infra:up`), and `nvidia-smi` if you
  have a GPU (optional).

---

## A3 `pnpm dev`

- **Purpose:** runs all three apps plus a `tsc --watch` per package through
  Turborepo.
- **When to use:** day-to-day development.
- **How to run:** `pnpm dev`. You get the dashboard on
  <http://localhost:3000>, the API on <http://localhost:3001>, and the worker
  as a background process. The API is `tsc --watch` + `node --watch`, never
  `tsx`, because esbuild drops the decorator metadata NestJS depends on.
- **Inputs and outputs:** `.env`. Worker logs are single-line JSON with
  `scope` set to one of `worker-main`, `worker`, `scheduler`, `orchestrator`,
  or `recovery`.
- **Example:**
  ```bash
  pnpm dev 2>&1 | grep '"scope":"scheduler"'
  # {"ts":"2026-08-26T04:42:44Z","level":"info","scope":"scheduler","message":"Resource budget","vramMb":5529,"source":"configured"}
  ```
- **Failure modes:**

  | Symptom | Fix |
  |---|---|
  | `turbo run dev` refuses to start | `concurrency` in `turbo.json` must stay above the number of packages with a `dev` script. Every new tool package adds one. |
  | A long Kaggle or gateway job re-runs after you edit code | `tsx watch` restarts the worker on every dependency rebuild. The orphan sweep retries the job, and a Kaggle retry re-pushes the notebook and spends quota. Run long generations against a worker started with plain `tsx` (`apps/worker`, `tsx src/main.ts`). |
  | NestJS DI error at API boot | Something is running the API through `tsx`/esbuild. |
- **Dependencies:** `infra:up`, `tools:init`, Node 24.

---

## A4 `pnpm turbo build typecheck lint test`

- **Purpose:** the full local quality gate. There is **no CI** in this repo,
  so this is the only automated check before a deploy.
- **When to use:** before every commit you intend to deploy. Run all of it,
  not just the package you touched: the registry is a single point every app
  compiles against.
- **How to run:** `pnpm turbo build typecheck lint test`. Filter with
  `pnpm --filter @homelab/gateway-providers test`.
- **Inputs and outputs:** each package's `dist/`, plus Vitest and ESLint
  reports on stdout.
- **Examples of tests that encode invariants:**
  `packages/scheduler/src/ledger.test.ts` (20 concurrent 8 GB reservations
  against 16 GB: exactly 2 succeed),
  `packages/apiwrapper-providers/src/contract.test.ts` (every gateway field
  and enum against the OpenAPI copy),
  `apps/worker/src/schedule-dispatcher.test.ts` (8 concurrent dispatchers, 1
  run).
- **Failure modes:** a `contract.test.ts` failure after `gateway:contract`
  is the list of gateway nodes to fix (see [A8](#a8-gatewaycontract)). A
  `manifest.test.ts` failure about `$defs` means a UI helper set an id.
- **Dependencies:** none running. Tests mock Postgres and Redis, except
  where a test file says otherwise.

---

## A5 `pnpm db:migrate` / `db:studio` / `db:generate`

- **Purpose:** changes to the Prisma schema (`packages/db/prisma/schema.prisma`),
  browsing the data, and regenerating the client.
- **When to use:** whenever you add a model, a column, an enum value, or an
  index. Use the `db-migrate` skill.
- **How to run:**
  ```bash
  pnpm db:migrate     # interactive `prisma migrate dev` — needs a TTY
  pnpm db:studio      # browse
  pnpm db:generate    # regenerate @prisma/client
  ```
  In a non-interactive shell `migrate dev` fails. Generate the SQL instead:
  ```bash
  cd packages/db
  npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script \
    > prisma/migrations/20260911120000_add_x/migration.sql   # strip the dotenv banner line
  npx prisma migrate deploy
  ```
- **Failure modes:** `prisma`'s `latest` dist-tag is an 8.x RC, so pin
  `7.10.0` exactly. Node 25 produces Prisma warnings; use Node 24.
- **Dependencies:** Postgres. Only `packages/db` may import `@prisma/client`.

---

## A6 `pnpm verify:nodes`

- **Purpose:** checks every configured credential against the real provider.
  It isn't a health check. It opens each credential from the vault and makes
  a real authenticated request, the cheapest one that provider offers. For AI
  providers it also lists the account's models and compares them with the ids
  the repo seeds, which catches a stale model id before a workflow fails on
  it.
- **When to use:** after adding or rotating a key, after
  `sync-integrations.sh`, or when a node fails with an auth or model error.
- **How to run:**
  ```bash
  pnpm verify:nodes                 # every configured credential
  pnpm verify:nodes groq cloudflare # only these credential types
  ```
- **Inputs and outputs:** reads credential rows (Postgres) and
  `CREDENTIAL_MASTER_KEYS`, and prints one result per credential. It's
  read-only and writes nothing to any provider.
- **Failure modes:** a gateway on loopback fails unless
  `HTTP_ALLOWED_HOSTS="127.0.0.1"`. Also, the script passes the SSRF policy as
  `{ policy }`, and passing it positionally once left every probe on the
  default policy that refuses private addresses. A missing or wrong master key
  means the vault can't open a row.
- **Dependencies:** Postgres, the vault key, and network access to each
  provider.

---

## A7 `pnpm kaggle:probe`

- **Purpose:** runs **one** Kaggle notebook template end to end against the
  real Kaggle API with **no Postgres, Redis, or worker**. It exists because
  unit tests against a mocked client can't reveal wrong Python inside a
  notebook; only a GPU run can.
- **When to use:** after adding or changing a Kaggle model adapter
  (`packages/kaggle/src/adapters`), before offering the model in
  `kaggle.image`, `kaggle.video`, `kaggle.audio`, or `kaggle.music`. Check the
  Jobs page first: a probe takes no pool slot, so it collides with a running
  workflow on the same account.
- **How to run:**
  ```bash
  pnpm kaggle:probe <image|video|tts|music> <model-id> [--prompt ...] [--text ...] [--steps N] [--seconds N] [--timeout MIN]
  ```
  Credentials come from `KAGGLE_USERNAME`/`KAGGLE_KEY`, then
  `~/.kaggle/kaggle.json`. `--timeout` defaults to 90 minutes.
- **Inputs and outputs:** it pushes a version of the stable kernel
  `homelab-<kind>`, polls `kernels/status`, and downloads `kernels/output`
  into **`.kaggle-probe/`** in the current directory. It doesn't exercise
  `ctx.saveArtifact`.
- **Examples** (from the script header):
  ```bash
  pnpm kaggle:probe tts kokoro-82m --text "The lab is back online."
  pnpm kaggle:probe video animatediff-lightning --prompt "a lighthouse in fog"
  pnpm kaggle:probe image sdxl-turbo --prompt "a paper boat" --steps 2
  pnpm kaggle:probe music musicgen-stereo-medium --seconds 40
  ```
- **Failure modes:**

  | Symptom | Cause / fix |
  |---|---|
  | Ctrl-C, but quota keeps draining | Kaggle has **no cancel endpoint**. Killing the probe only stops the polling. Read the result back with `kernels/status` and `kernels/output`; don't re-run. |
  | "Kaggle did not start this run" / waits for its run marker | Another push to the same `homelab-<kind>` slug (a workflow, or another probe) superseded it. Probe when the lab is idle. |
  | "Cannot send a request, as the client has been closed" / DNS error inside `huggingface_hub` | The Kaggle account isn't phone-verified, so outbound network is silently blocked. |
  | `cudaErrorNoKernelImageForDevice` | P100 (sm_60) isn't supported by the default image. Use `NvidiaTeslaT4`. |
  | Fails after weights download | bf16 or flash-attention-2 on a T4 (use `float16` + `sdpa`), `/kaggle/working` (20 GB) too small (point `HF_HOME` at `/kaggle/tmp`), or a missing `pipInstall`. |
- **Dependencies:** a Kaggle account and key, and phone verification for
  internet-enabled notebooks.

---

## A8 gateway:contract

- **Purpose:** refreshes the committed copy of the api-wrapper gateway's
  OpenAPI document. `contract.test.ts` then asserts every route, field, and
  enum the gateway nodes send against it. The gateway is a moving contract,
  and FastAPI silently discards fields it doesn't recognise, so this is how a
  silent break becomes a failing test.
- **When to use:** whenever the gateway (`../api-wrapper`) changes, and
  **before** changing any gateway node.
- **How to run:**
  ```bash
  pnpm --filter @homelab/gateway-providers gateway:contract
  # = cp ../../../gateway/openapi.json gateway/openapi.json
  pnpm --filter @homelab/gateway-providers test
  ```
- **Inputs and outputs:** reads `../gateway/openapi.json` (a sibling
  checkout) and writes `packages/apiwrapper-providers/gateway/openapi.json`.
- **Example:** after the gateway removed `download_quality`, the refreshed
  document made the Flow body test fail. That failure was the to-do item.
- **Failure modes:** `cp: cannot stat` means the sibling repo isn't at
  `../api-wrapper`. Every test that fails afterwards is a node speaking last
  year's shape.
- **Dependencies:** the api-wrapper repo checked out next to this one.

---

## A9 gateway:record

- **Purpose:** calls every gateway route the nodes use against the
  **running** gateway, using plain `fetch` (no Postgres, no worker), and
  writes what came back as sanitised fixtures. `fixtures.test.ts` replays
  them: every 2xx body must carry every property its response schema
  declares, and every error must classify the way the gateway's guide says.
- **When to use:** after a gateway upgrade, to prove the *gateway's* side of
  the contract with real responses.
- **How to run:**
  ```bash
  pnpm --filter @homelab/gateway-providers gateway:record
  pnpm --filter @homelab/gateway-providers gateway:record --only flow,gemini
  pnpm --filter @homelab/gateway-providers gateway:record --skip video,music
  ```
  `WRAPPER_BASE_URL` defaults to `http://127.0.0.1:8000`, and
  `WRAPPER_API_KEY` defaults to the key in `../gateway/.env`.
- **Inputs and outputs:** writes
  `fixtures/<wrapper>/<name>.json`, each with the shape
  `{ request, response, durationMs, recordedAt }`. Keys, e-mails, profile
  paths, and base64 are stripped. Assets under 2 MB are saved beside the JSON
  (e.g. `flow/video.mp4`), and `fixtures/_meta.json` lists everything.
- **Example** (a real recorded fixture, `fixtures/flow/video.bad-params.json`):
  ```json
  {
    "request": { "method": "POST", "path": "/flow/v1/video",
                 "body": { "prompt": "x", "duration": 7, "output_count": 1, "mode": "direct" } },
    "response": { "status": 422, "body": { "detail": [ {
      "type": "literal_error", "loc": ["body", "duration"],
      "msg": "Input should be 4, 6, 8 or 10", "input": 7 } ] } },
    "durationMs": 2,
    "recordedAt": "2026-09-10T22:00:47.536Z"
  }
  ```
- **Failure modes:** it **spends real quota**, one call per media route. The
  2026-09-11 run was 105 calls in six minutes. A `401 signed_out` is recorded
  as a fixture too, because the nodes have to classify it.
- **Dependencies:** a running gateway with signed-in providers.

---

## A10 `pnpm verify:gateway`

- **Purpose:** runs every gateway node **through the real worker** exactly
  once and prints a table. It proves the lab's side of the seam: node code,
  credential vault, pool lane, poll loop, and artifact write. It writes Job
  rows the way `POST /jobs` does and lets the scheduler admit them.
- **When to use:** after changing a gateway node or `apiwrapper-providers`,
  after `gateway-tunnel.sh`, and as a deploy check for the gateway path.
- **How to run:**
  ```bash
  pnpm verify:gateway              # every gateway node
  pnpm verify:gateway chat image   # only node ids containing one of these words
  ```
  The worker must be running (`pnpm dev`, or `tsx src/main.ts` in
  `apps/worker` for a long run), and an api-wrapper credential must exist.
- **Inputs and outputs:** phase 1 runs the independent nodes. Phase 2 runs
  the nodes that consume phase 1's output: image-to-video (takes a stored
  image), ffmpeg `fitToAudio` (clip + track), and a conversation follow-up.
  The output is a markdown table plus `N/M completed.`
- **Example** (illustrative: the line formats come from the script, and the
  outcomes mirror the 2026-09-11 run recorded in `docs/tools/gateway.md`;
  the ids and timings are made up):
  ```text
  Phase 1 — independent nodes

    queued Flow text to video                           cmf0…
    ✓ Flow text to video                               74s (utsj5yh1-profile-2)
    ✓ Qwen chat                                        38s

  Phase 2 — nodes that consume phase 1

    ✓ ffmpeg fitToAudio                                9s

  | Node | Result | Time | Account | Note |
  | --- | --- | --- | --- | --- |
  | Qwen chat | COMPLETED (2 attempts) | 38 s |  | |

  25/25 completed.
  ```
- **Failure modes:** a job stuck `QUEUED` means the worker isn't running or
  the lane has 0 slots (press **Test** on the credential). A connect failure
  means the gateway is down or `HTTP_ALLOWED_HOSTS` is missing for a loopback
  gateway. Every media node spends real quota or credits.
- **Dependencies:** Postgres, Redis, the running worker, the gateway, and an
  api-wrapper credential.

---

## A11 `pnpm storage:migrate`

- **Purpose:** moves artifact bytes from the local filesystem
  (`STORAGE_PROVIDER=local`, `STORAGE_ROOT`) into the configured S3-compatible
  store. It's idempotent, verifies each copy before repointing the row, and
  never deletes the source.
- **When to use:** once, when moving a lab from local storage to MinIO, S3,
  R2, B2, and so on.
- **How to run:**
  ```bash
  pnpm storage:migrate --dry-run         # list what would move
  pnpm storage:migrate                   # copy, read back, verify, repoint rows
  pnpm storage:migrate --prune-source    # later: delete source files already verified on the new backend
  ```
- **Inputs and outputs:** reads artifact rows plus files under
  `STORAGE_ROOT`, and writes objects to `S3_*`. Each object prints a line:
  ```text
    ✓ <artifactId> <old storageKey> → <new object key> (<bytes>B)
  ```
  That's the format of the line the script prints
  (`scripts/storage-migrate.ts:136`). The dry run prints the same with `→`
  instead of `✓`.
- **Failure modes:** an interrupted run resumes when you re-run it, because
  every object is checked before it's written. A size or checksum mismatch
  means the row is **not** repointed.
- **Dependencies:** Postgres, both storage backends reachable, and the `S3_*`
  variables.

---

## A12 `pnpm credentials:rotate`

- **Purpose:** re-seals every stored credential (AES-256-GCM) under the
  newest master key.
- **When to use:** when rotating `CREDENTIAL_MASTER_KEYS`.
- **How to run:**
  ```bash
  # 1. new key first, old key kept
  CREDENTIAL_MASTER_KEYS="v2:$(openssl rand -base64 32),v1:<old base64>"
  # 2. re-seal
  pnpm credentials:rotate
  # 3. only after it reports zero remaining, drop v1
  ```
- **Example output:**
  ```text
    Credential rotation
    Active key: v2
    Loaded keys: v2, v1
    Credentials stored: 14

    ✓ Re-sealed 14 credential(s) with v2.
    You can now remove the older key(s) from CREDENTIAL_MASTER_KEYS.
  ```
- **Failure modes:** removing the old key before `remaining: 0` is **not
  recoverable**, because every row still sealed with it becomes unreadable.
  An interrupted run is safe to re-run.
- **Dependencies:** Postgres and both keys loaded.

---

## A13 `scripts/deploy.sh` (and the `homelab` shortcut)

- **Purpose:** deploys and operates the lab on an Ubuntu host behind nginx
  and a Let's Encrypt certificate. It's idempotent: it detects state rather
  than assuming it, and it never overwrites a value you set. The full
  deployment story is in [`workflow.md` → Deployment](workflow.md#deployment).
- **When to use:** first install (`bootstrap`), every release (`deploy`), and
  health checks (`doctor`).
- **How to run:**

  | Command | What it does |
  |---|---|
  | `./scripts/deploy.sh bootstrap --domain nova.example.com --email you@example.com` | Installs Docker/nginx/certbot, writes `.env` with generated secrets, sets up TLS, installs the systemd units and `/usr/local/bin/homelab`, creates the operator account, then closes sign-up. |
  | `homelab deploy` | Starts `homelab-deploy.service`, which runs `deploy.sh deploy --yes` under systemd so it survives an SSH drop, and follows the journal. Steps: `git pull --ff-only` → `backfill_env` → `docker compose build` → `up -d --remove-orphans` (reruns the `migrate` and `minio-init` one-shots) → `image prune` → `doctor`. |
  | `homelab status` / `logs [svc]` / `restart` | `compose ps`; `compose logs -f --tail 200`; `systemctl restart homelab`. |
  | `homelab backup` | `pg_dump` (gzipped), a mirror of the object store, and `.env` into `/var/backups/homelab/<YYYYmmdd-HHMMSS>/`, keeping the last seven. |
  | `homelab doctor` | Checks every invariant: TLS, the SSE route unbuffered, `/api/auth/` not rewritten, `API_PUBLIC_URL` carrying `/api`, the OAuth callback resolving, and so on. |

  Every mutating command honours `--dry-run`.
- **Example:**
  ```text
  $ ssh homelab
  $ homelab backup && homelab deploy
  Deploy started. Following the log — Ctrl-C is safe, it keeps going.

  ▸ Deploying
    ✓ a9f2aa0 → a23caf1
    ✓ Deployed

  ▸ Doctor
    ✓ …
  ```
- **Failure modes:** see the troubleshooting table in
  [`workflow.md`](workflow.md#monitoring-and-logging). The one most often hit:
  `homelab deploy` exits at once with only "Deploying". Read
  `sudo journalctl -u homelab-deploy -n 30`. Historically this was a git
  ownership, `$HOME`, or host-key error from the unit running as the wrong
  user.
- **Dependencies:** Ubuntu, sudo, a DNS A record that is **not**
  Cloudflare-proxied, and SSH access to the private Git remote from the host.

---

## A14 `scripts/smoke-test.sh`

- **Purpose:** exercises a deployed lab **from outside**, over its public
  URL, checking things only a real client can see. `doctor` checks from
  inside.
- **When to use:** right after a deploy, from your laptop.
- **How to run:** `./scripts/smoke-test.sh https://nova.example.com`. It
  prompts for the operator e-mail and password and needs `jq`.
- **What it checks, in order:** TLS and the http→https redirect, the API
  through the proxy, sign-in, the registry, the job stream (SSE), a real echo
  job end to end (cleaned up afterwards), purge-preview being read-only, and
  the gateway if one is configured.
- **Example output:** `✓ dashboard answers 200`, `✓ http redirects (301)`, …
  ending with the pass and fail counts.
- **Failure modes:** a hanging SSE check means `proxy_buffering` is on for
  `/api/jobs/stream`. Auth 404s mean `/api/auth/` is being rewritten.
- **Dependencies:** `curl`, `jq`, and a deployed lab.

---

## A15 `scripts/gateway-tunnel.sh`

- **Purpose:** publishes the local api-wrapper gateway to the deployed lab
  over a **Cloudflare Tunnel** (inbound only). The gateway can't move to the
  server: its sessions are tied to the desktop's browsers and residential IP.
- **When to use:** once on the desktop, and again after a reboot, a pull, or
  a hostname change (it's idempotent).
- **How to run:** `./scripts/gateway-tunnel.sh` **on the desktop**, not the
  server.
- **What it does:** creates the tunnel, routes `gateway.<domain>`, writes
  ingress rules from `deploy/local/cloudflared-config.yml.template` with
  `^/agent` answered 404 **first**, checks that the gateway's `.env` has
  `WRAPPER_API_KEY` and `PUBLIC_BASE_URL`, installs the user services
  `api-wrapper.service` and `cloudflared-gateway.service`, and proves the
  result by calling `/health` through the tunnel.
- **Failure modes:** the script refuses to leave the tunnel up if `/agent`
  doesn't return 404. If `PUBLIC_BASE_URL` is missing, Flow asset URLs point
  at `127.0.0.1` and the server can't fetch them.
- **Dependencies:** `cloudflared`, a Cloudflare-managed domain, and the
  gateway repo.

---

## A16 `scripts/sync-integrations.sh`

- **Purpose:** copies the credentials from Settings → Integrations (Groq,
  Kaggle, Discord, AI gateway, stock media, …) from one lab to another using
  the lab's own `POST /settings/export` and `POST /settings/import`.
- **When to use:** when bringing up a fresh deployment.
- **How to run:**
  ```bash
  ./scripts/sync-integrations.sh                    # local → server
  ./scripts/sync-integrations.sh --from A --to B    # anywhere → anywhere
  ./scripts/sync-integrations.sh --overwrite        # replace existing values (default: merge)
  ```
  It shows a dry run and applies it after you confirm.
- **Failure modes and limits:** it can't carry **pool slots** (they describe
  the machine) or the **gateway base URL** (it differs by definition). The
  exported document holds secrets, so it lives only in a 0600 temp file that
  is removed on exit.
- **Dependencies:** both labs reachable, and operator logins for both.

---

## A17 `scripts/minio-init.sh`

- **Purpose:** prepares the artifact bucket: creates it, turns on versioning,
  applies a lifecycle rule that expires only *non-current* versions and delete
  markers, and mints the least-privilege app user.
- **When to use:** you don't run it by hand. It runs as the `minio-init`
  one-shot on every `compose up`.
- **Failure modes:** none destructive. Object locking is deliberately
  **not** enabled (`docs/adr/0010`).
- **Dependencies:** `minio/mc:RELEASE.2025-08-13T08-35-41Z`.

---

## A18 Claude Code skills

These live in `.claude/skills/`, and you can ask Claude Code for them by
name.

| Skill | Use it when |
|---|---|
| `stack-versions` | Before adding or upgrading any dependency. It resolves the real version and dist-tag traps. |
| `add-tool` | Adding a tool node: scaffold, schemas, registry line, verification. |
| `homelab-ops` | Running or debugging the lab: logs, queue, stuck jobs, ports. |
| `db-migrate` | Any Prisma schema change. |

---

# Part B: Tool nodes

## What every tool node shares

Every node is one `ToolDefinition` (`packages/tool-sdk/src/tool.ts`),
registered once in `packages/tool-registry/src/index.ts`. From that one
definition come:

- **The run form** on the Tools page, generated from the Zod `inputSchema`.
  `.describe()` becomes the label and help text.
- **The workflow node:** palette entry, config panel, and binding picker, all
  computed from `GET /tools`. There is no per-tool node component
  (`docs/adr/0008`).
- **An API capability:** `POST /jobs { toolId, input }`.
- **A resource reservation:** `resources: { vramMb, cpuCores, memoryMb }`, or
  `{ pool, lane }` for account-bound tools.
- **Retries and a timeout:** `retry: { attempts, backoffMs }`, `timeoutMs`.
  Retries go back **through admission**, never BullMQ `attempts`.
- **Logs, progress, and history:** `ctx.logger`, `ctx.reportProgress`, and
  the Job row.

A tool reaches the outside only through `ToolContext`: `ctx.http` (the
guarded client), `ctx.credentials` (the vault), `ctx.saveArtifact` /
`ctx.readArtifact` (object storage), `ctx.checkpoint`, and `ctx.signal`.

## How to run any tool node

This part is the same for all 46 tools, which is the point of the design.

**From the dashboard:** Tools → pick a tool → fill in the generated form →
Run. Or drop it on the Automation canvas as a node.

**From the API** (with an API key from Settings, sent as
`Authorization: Bearer <key>`):

```bash
export LAB=http://localhost:3001
export KEY=hl_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX   # Settings → API keys; format hl_<base64url> (redacted)

curl -s -X POST "$LAB/jobs" \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{ "toolId": "weather.current",
        "input": { "mode": "city", "location": "Pune" },
        "priority": 5,
        "idempotencyKey": "weather-pune-2026-09-11" }'
# → 201, the job DTO: { "id": "cmf…", "toolId": "weather.current", "status": "QUEUED", … }

curl -s "$LAB/jobs/cmf…" -H "Authorization: Bearer $KEY" | jq '{status, progress, output}'
```

`idempotencyKey` is optional. Sending the same key twice returns the original
job instead of running the tool again, which guards tools with side effects
(email, YouTube upload). `POST /jobs/:id/cancel` and `POST /jobs/:id/retry`
do what their names say. `GET /tools` lists every manifest along with its
JSON Schema.

> `weather.current` takes `mode: "city" | "coordinates"` (default `city`)
> with `location`, or `latitude`/`longitude`. For any tool,
> `GET /tools/<id>` returns the full JSON Schema.

**Job lifecycle:** `QUEUED` → (scheduler reserves resources) `RESERVED` →
`RUNNING` → `COMPLETED`, `FAILED`, or `CANCELLED`. A transient failure goes
back to `QUEUED` and through admission again.

**Output shape:** each tool's `outputSchema`. Files are always a
**reference**, never bytes:

```json
{ "type": "file", "artifactId": "cmf8…", "filename": "clip.mp4",
  "mimeType": "video/mp4", "size": 752113, "previewable": true }
```

**Common failure modes (all tools):**

| Error | Meaning / fix |
|---|---|
| Validation error at submit | The input doesn't match the tool's Zod schema. It's validated at submit, again in the orchestrator, and again in the worker. |
| `QUEUED` with a `blockedReason` like "waiting for 8,000 MB VRAM (4,000 MB free)" | The resource budget is full. It starts when capacity frees. `GET /system/resources` → `.blocked`. |
| "this lab has no GPU configured" | `RESOURCE_VRAM_MB=0`. That's correct on a GPU-less host, and Kaggle and gateway nodes are unaffected. |
| "No … credential was available" | Add one in Settings → Integrations and give it `poolSlots > 0` if it's pooled. |
| "blocked by SSRF policy" | A private or loopback target. Add its host to `HTTP_ALLOWED_HOSTS` (an exemption list for **private** addresses only). |
| `ToolPermanentError` with a `remediation` | Not retried. The remediation text says what to change. |

## The catalogue (all 46)

Generated from the live registry (`toolRegistry.list()`). **Resources** is
what the scheduler reserves: "none" means no reservation, and `pool:lane`
means one slot on a credential pool lane. **Credential** is the vault type
the node asks for. When a tool declares no retry policy or timeout, the
defaults from `packages/tool-sdk/src/manifest.ts` apply: 3 attempts with a
2 s backoff, and a 5 minute timeout.

### Triggers and utilities

| Id | Name | Purpose | Credential | Resources | Retries / timeout |
|---|---|---|---|---|---|
| `trigger.webhook` | Webhook | Starts a workflow when an HTTP request hits its URL, and returns the payload as output. | none (endpoint secret) | none | 1 / <1 m |
| `approval.request` | Human Approval | Pauses the run and asks a person (dashboard or Discord) to approve, reject, regenerate, or request changes. | `discord` (optional) | none | 1 / 1 m |
| `echo` | Echo | Repeats a message with simulated progress, used to verify the job pipeline. | none | none | default 3 / default 5 m |
| `logger` | Logger | Records the value passing through and passes it on unchanged. Use it for debugging bindings. | none | none | 1 / 10 s |
| `time.current` | Current Time | The current instant in any IANA timezone. | none | none | default 3 / 5 s |
| `weather.current` | Weather | Current conditions plus hourly and daily forecast (Open-Meteo, no key). | none | none | 3 / 1 m |

### Network, research, and search

| Id | Name | Purpose | Credential | Resources | Retries / timeout |
|---|---|---|---|---|---|
| `http.request` | HTTP Request | Calls any HTTP API. Binary responses are stored as a file. | `http-basic` / `http-bearer` (optional) | none | 3 / 5 m |
| `search.web` | Web Search | Structured web search results (Serper or Tavily). | provider id (`serper`, `tavily`) | none | 3 / 1 m |
| `web.reader` | Web Reader | A page as clean markdown, boilerplate removed. | `jina` (optional) | none | 3 / 4 m |
| `rss.read` | RSS Reader | RSS, Atom, or JSON feed items, normalised (parsed with `fast-xml-parser`, fetched via `ctx.http`). | none | none | 3 / 1 m |
| `url.metadata` | URL Metadata | Title, description, canonical URL, favicon, and social tags. | none | none | 3 / 2 m |
| `youtube.research` | YouTube Research | Searches videos and channels, or reads one, with stats. | `google-api-key` / `google-youtube` | none | 3 / 2 m |

### AI (keyed APIs)

| Id | Name | Purpose | Credential | Resources | Retries / timeout |
|---|---|---|---|---|---|
| `ai.groq` | Groq | Text generation. Free models only unless `allowPaid`. | `groq` | none | 3 / 3 m |
| `ai.cloudflare` | Cloudflare Workers AI | Text generation. Free models only unless `allowPaid`. | `cloudflare` | none | 3 / 3 m |
| `ai.summarize` | AI Summarize | Summarises text with configurable length, style, and language. | `groq` | none | 3 / 3 m |
| `stt.transcribe` | Speech to Text | Transcribes audio or video to text with timings. | `groq` | none | 3 / 10 m |

### AI gateway (api-wrapper): personal web accounts, no public API

All of these go through `packages/apiwrapper-providers`. See
[`gateway.md`](gateway.md).

| Id | Name | Purpose | Lane | Retries / timeout |
|---|---|---|---|---|
| `apiwrapper.health` | AI Gateway Check | Which providers are usable right now. Fails a run up front if a `require`d one isn't. | `api-wrapper:health` | 3 / 4 m |
| `idea.generate` | Content Idea | One theme in, and out come title, script, lyrics, caption, tags, and a prompt for every downstream generator (video, song, or story in scenes). | `api-wrapper:gemini` | 3 / 6 m |
| `apiwrapper.flow.text-to-video` | Flow Text to Video | Prompt to MP4 via Google Flow (Veo). | `api-wrapper:flow` | 3 / 30 m |
| `apiwrapper.flow.image-to-video` | Flow Image to Video | Animates a still via Flow. | `api-wrapper:flow` | 3 / 30 m |
| `apiwrapper.qwen.text-to-video` | Qwen Text to Video | Prompt to MP4 via Qwen (Wan). | `api-wrapper:qwen` | 3 / 30 m |
| `apiwrapper.qwen.image-to-video` | Qwen Image to Video | Animates a still via Qwen. | `api-wrapper:qwen` | 3 / 30 m |
| `apiwrapper.gemini.text-to-video` | Gemini Text to Video | Prompt to MP4 with Veo via a Gemini account. | `api-wrapper:gemini` | 2 / 30 m |
| `apiwrapper.gemini.image-to-video` | Gemini Image to Video | Animates a still via Gemini. | `api-wrapper:gemini` | 2 / 30 m |
| `apiwrapper.image` | Text to Image | Prompt to image via Gemini, Flow, ChatGPT, or Qwen; Gemini and ChatGPT also edit a source image. | `api-wrapper:<provider>` | 2 / 15 m |
| `apiwrapper.music` | Text to Music | A track from a description (and optional lyrics) via Gemini. The gateway call is synchronous and can block for about 15 min. | `api-wrapper:gemini` | 2 / 30 m |
| `apiwrapper.research` | Deep Research | Gemini's real async deep research. | `api-wrapper:gemini` | 2 / 75 m |

### Kaggle GPU generation (`packages/kaggle`)

| Id | Name | Purpose | Credential | Resources | Retries / timeout |
|---|---|---|---|---|---|
| `kaggle.image` | Kaggle Image Generation | Stable Diffusion on a Kaggle T4 notebook. | `kaggle` | `pool: kaggle` | 2 / 60 m |
| `kaggle.video` | Kaggle Video Generation | Wan, CogVideoX, or AnimateDiff clips (frame counts checked at submit). | `kaggle` | `pool: kaggle` | 2 / 90 m |
| `kaggle.audio` | Kaggle Audio/TTS | Kokoro, Chatterbox, or Qwen3-TTS speech. | `kaggle` | `pool: kaggle` | 2 / 45 m |
| `kaggle.music` | Kaggle Music | A long instrumental in stitched segments. | `kaggle` | `pool: kaggle` | 2 / 300 m |

### Media, documents, and browser

| Id | Name | Purpose | Credential | Resources | Retries / timeout |
|---|---|---|---|---|---|
| `ffmpeg` | FFmpeg | Trim, crop, resize, convert, concat, `replaceAudio`, `fitToAudio` (loop video to a track), `lastFrame`, and more. Runs locally. | none | 2 CPU, 1000 MB | 2 / 16 m |
| `thumbnail.build` | Thumbnail Builder | Resize, crop, caption, and add a logo to an image. | none | 1 CPU, 500 MB | 2 / 2 m |
| `pexels` | Pexels | Searches and downloads stock photos and video. | `pexels` | none | 3 / 5 m |
| `unsplash` | Unsplash | Searches and downloads stock photos (pings `download_location` as the terms require). | `unsplash` | none | 3 / 5 m |
| `browser.screenshot` | Screenshot | Captures a web page as an image (one pooled Chromium). | none | 1 CPU, 700 MB | 2 / 3 m |
| `pdf.create` | PDF | Renders a URL or HTML to PDF, or merges PDFs. | none | 1 CPU, 700 MB | 2 / 3 m |

### Communication and publishing

| Id | Name | Purpose | Credential | Resources | Retries / timeout |
|---|---|---|---|---|---|
| `email.smtp` | Send Email (SMTP) | Sends through your own mailbox. | `smtp` | none | 3 / 3 m |
| `email.maileroo` | Send Email (Maileroo) | Transactional email. | `maileroo` | none | 3 / 3 m |
| `youtube.publish` | YouTube Publisher | Uploads a video with metadata, thumbnail, playlist, and schedule. | `google-youtube` (OAuth) | none | 1 / 240 m |
| `youtube.analytics` | YouTube Analytics | Views, watch time, traffic, and audience. | `google-youtube` | none | 3 / 2 m |

Per-tool deep references (every input field, rate limits, security notes) are
in the repo's `docs/tools/*.md` (AI, audio, api-wrapper, kaggle, media,
publishing, research, weather) and `docs/nodes.md` (the early nodes).

## Domain notes: when to use, failure modes, examples

### Triggers (`trigger.webhook`)

- **When to use:** as the root node of a workflow that should start when
  something outside posts to it. A trigger is an ordinary tool
  (`docs/adr/0013`): it runs as a no-op Job whose output is the payload, so
  "what did the webhook send" is visible on the job page, and re-running the
  job replays it. A *schedule* is not a node: it is a setting on the workflow
  (the clock button in the editor header) that starts the whole graph from
  its roots at the chosen time.
- **Example (webhook):**
  ```bash
  curl -s -X POST "$LAB/workflows/$WF/webhooks" -H "Authorization: Bearer $KEY" \
    -H 'content-type: application/json' -d '{"nodeId":"hook","authMode":"BEARER"}'
  # → { "url": "/webhooks/842cd8…", "secret": "ADCnY3z8…" }   (secret shown once)

  curl -s -X POST "$LAB/webhooks/842cd8…?wait=1" \
    -H "Authorization: Bearer ADCnY3z8…" -H 'content-type: application/json' \
    -d '{"text":"Summarise me"}'
  # → 200 { "runId": "…", "status": "COMPLETED", "durationMs": 2140, "outputs": {…} }
  ```
- **Failure modes:** every refusal is `401` with the same message (unknown
  token, disabled, bad signature), so the route can't be used as an oracle.
  It's rate-limited to 60 requests per minute per token. `?wait=1` returns
  `202`, not `504`, on timeout, so the caller doesn't retry and fire the
  workflow twice.

### Human approval (`approval.request`)

- **When to use:** before anything irreversible, such as publishing. Waiting
  is an engine state (`WAITING`), not a blocking job, so it holds **no worker
  slot and no reservation** (`docs/adr/0016`).
- **Outputs:** `decision` (`APPROVED`, `REJECTED`, `REGENERATE`, or
  `CHANGES_REQUESTED`) and `feedback`. Outgoing edges can carry
  `when: ['APPROVED']` to route the graph (`docs/adr/0019`).
- **Failure modes:** Discord buttons do nothing when the bot's `login()`
  fails. Don't enable the privileged `GuildMembers` or `MessageContent`
  intents; they aren't needed. `onTimeout: 'fail'` is the safe default.

### AI gateway nodes (`apiwrapper.*`, `idea.generate`)

- **When to use:** for generation or chat from Gemini, Flow, Qwen, ChatGPT,
  or AI Mode. Start content workflows with `apiwrapper.health` and a
  `require` list so a signed-out provider fails the run in seconds instead of
  fifteen minutes in.
- **Example output** (Flow text to video):
  ```json
  { "success": true,
    "video": { "type": "file", "artifactId": "cmf8…", "filename": "47e805255fea4c4784320935ea12ba40.mp4",
               "mimeType": "video/mp4", "size": 752113, "previewable": true },
    "artifactId": "cmf8…", "provider": "flow",
    "prompt": "A paper boat drifting down a rain gutter, close up, slow push in.",
    "gatewayJobId": "d3a197b1-63af-40e5-b3af-2fffddcaa196" }
  ```
- **Failure modes:** see the error table in
  [`gateway.md`](gateway.md#error-handling). The top three are a
  loopback gateway without `HTTP_ALLOWED_HOSTS="127.0.0.1"`,
  `401 signed_out` (sign in on the gateway machine), and Flow producing a
  still instead of a clip (name a Veo model, e.g. `Veo 3.1 - Fast`).

### Kaggle nodes (`kaggle.*`)

- **When to use:** for open-weight generation on a free T4 GPU when no local
  GPU is available. Each credential with `poolSlots > 0` is one "worker"
  (`docs/adr/0018`).
- **Failure modes:** see [A7](#a7-pnpm-kaggleprobe). Also, a `.default()` on
  a capability-gated field defeats the gate, so defaults belong in `execute`.
  The notebook body is Python inside a TypeScript template literal, so a
  backtick in a comment silently truncates it.

### Keyed AI (`ai.groq`, `ai.cloudflare`, `ai.summarize`)

- **When to use:** fast, cheap text steps (summaries, titles, JSON
  extraction).
- **The free-model rule:** a model is chosen automatically only if its
  `ModelTier` is `free`. `paid` needs `allowPaid`, and `unknown` is always
  refused. This is enforced in `execute`, not just the dropdown. Some
  Cloudflare models need Workers Paid, `@cf/zai-org/glm-5.3-flash` among
  them.

### Media (`ffmpeg`, `thumbnail.build`, `pexels`, `unsplash`)

- **Input order matters:** `replaceAudio` and `fitToAudio` take
  `files: [video, audio]`, in that order. Swapped, the result is a silent
  video, not an error.
- **Example:** the lofi template's `fitToAudio` looped a 4 s clip under a
  74 s track into a 73.9 s video.
- **Failure modes:** Pexels expects its key as a bare `Authorization` header
  (no `Bearer`). Unsplash answers 403 for both a bad key and a spent limit;
  `x-ratelimit-remaining` tells them apart.

### Publishing (`youtube.publish`, `youtube.analytics`)

- **When to use:** at the end of a content pipeline, after
  `approval.request`. The templates upload as `private`.
- **Failure modes:** an OAuth callback that never completes on a deployed
  lab usually means `API_PUBLIC_URL` is missing its `/api` prefix. Quota in
  2026: `videos.insert` and `search.list` each have their own
  100-per-day bucket, and **search is the scarce one**.

## Adding a tool

Use the `add-tool` skill, or do it by hand:

```ts
// tools/my-tool/src/index.ts
import { z } from 'zod';
import { defineTool } from '@homelab/tool-sdk';

export const myTool = defineTool({
  id: 'my.tool',
  name: 'My Tool',
  version: '1.0.0',
  description: 'One line. It shows on the card and under the node title.',
  category: 'image',
  inputSchema: z.object({ prompt: z.string().describe('What to generate') }),
  outputSchema: z.object({ artifactId: z.string() }),
  resources: { vramMb: 8000, cpuCores: 4 },     // reserved before it may start
  timeoutMs: 10 * 60_000,
  retry: { attempts: 2, backoffMs: 5000 },
  node: { icon: 'Image' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const res = await ctx.http.request('https://example.com/api', { method: 'POST',
      body: JSON.stringify({ prompt: input.prompt }), signal: ctx.signal });
    const stored = await ctx.saveArtifact(res.body!, { filename: 'out.png', kind: 'IMAGE', mimeType: 'image/png' });
    return { artifactId: stored.id };
  },
});
```

Then add one line to `packages/tool-registry/src/index.ts`, run
`pnpm tools:init`, and the tool is listable, runnable, schedulable, and
available as a node. Rules: never call global `fetch` (use `ctx.http`); never
put a secret in the input schema (use `credential('<type>')`); never import
`db`, `queue`, `storage`, or `http-client` from a tool.

---

## Related

- [`00-overview.md`](00-overview.md): what the lab is and why it exists.
- [`workflow.md`](workflow.md): how these tools are composed, triggered,
  scheduled, and deployed.
- [`gateway.md`](gateway.md): the provider clients the gateway,
  Kaggle, AI, and search nodes are built on.
