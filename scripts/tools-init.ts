import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createPrismaClient, type PrismaClient } from '@homelab/db';
import { toolRegistry } from '@homelab/tool-registry';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { detectResources, loadCapacity } from '@homelab/scheduler';
import { createStorageAdapter, loadStorageConfig } from '@homelab/storage';
import { generateMasterKey } from '@homelab/credentials';
import type { ToolHealth } from '@homelab/shared';

const execFileAsync = promisify(execFile);

/**
 * `pnpm tools:init` — bring a checkout to a state where every registered tool
 * is runnable.
 *
 * Idempotent throughout: it detects rather than assumes, never overwrites a
 * value someone already configured, and can be run after every `git pull`
 * without doing damage (docs/tools-init.md).
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENV_PATH = `${ROOT}.env`;

/**
 * `--no-env`: run only the steps that are meaningful inside a container.
 *
 * The production image runs this to populate the tool registry, and the four
 * steps it skips would all be wrong there — writing `.env` into a layer that
 * is discarded, detecting the *container's* CPU and RAM rather than the
 * operator's declared budget, rewriting storage config that compose already
 * supplies, and shelling out to `prisma migrate deploy` through a CLI the
 * `--prod` install removed (the `migrate` service has already run it anyway).
 */
const CONTAINER_MODE = process.argv.includes('--no-env');

interface StepResult {
  name: string;
  ok: boolean;
  detail: string;
}

async function main(): Promise<void> {
  console.log('\n  AI Home Lab — tool initialisation\n');

  const results: StepResult[] = [];
  results.push(await validateManifests());
  if (!CONTAINER_MODE) {
    results.push(await ensureEnvFile());
    results.push(await ensureCredentialKey());
    results.push(await ensureInternalToken());
    results.push(await detectAndRecordResources());
    results.push(await ensureStorageConfig());
    results.push(await ensureLocalServiceAccess());
  }
  const migrations = CONTAINER_MODE
    ? { name: 'Database', ok: true, detail: 'Applied by the migrate service' }
    : await applyMigrations();
  results.push(migrations);
  results.push(await probeStorage());
  results.push(await ensureVoiceModel());

  // Everything below needs the database, so stop if it is not reachable rather
  // than emitting a wall of identical connection errors. Keyed on the
  // migration step by name: `results.at(-1)` used to read this, which was
  // `probeStorage` — a step that deliberately never fails — so the guard was
  // always true and a database outage produced the wall of errors anyway.
  if (migrations.ok) {
    const prisma = createPrismaClient();
    try {
      results.push(await syncRegistry(prisma));
      results.push(...(await probeHealth(prisma)));
    } finally {
      await prisma.$disconnect();
    }
  } else {
    console.log('  Skipping registry sync and health checks — the database is not reachable.\n');
  }

  report(results);
  process.exit(results.every((result) => result.ok) ? 0 : 1);
}

/**
 * The registry validates ids, versions and required fields at registration, so
 * importing it is the check. Reporting the resolved manifest as well makes a
 * mis-declared resource obvious before it reaches the scheduler.
 */
async function validateManifests(): Promise<StepResult> {
  const tools = toolRegistry.list();
  if (tools.length === 0) {
    return {
      name: 'Manifests',
      ok: false,
      detail: 'No tools are registered — check packages/tool-registry',
    };
  }

  for (const tool of tools) {
    const manifest = resolveToolManifest(tool);
    const cost =
      manifest.resources.vramMb > 0
        ? `${manifest.resources.vramMb} MB VRAM`
        : manifest.resources.memoryMb > 0
          ? `${manifest.resources.memoryMb} MB RAM`
          : 'no reservation';
    console.log(
      `    ${manifest.id.padEnd(20)} v${manifest.version.padEnd(8)} ${manifest.category.padEnd(10)} ${cost}`,
    );
  }
  console.log('');

  return { name: 'Manifests', ok: true, detail: `${tools.length} tools valid` };
}

/** Creates .env from the example. Never touches an existing one. */
async function ensureEnvFile(): Promise<StepResult> {
  if (existsSync(ENV_PATH)) {
    return { name: 'Environment', ok: true, detail: '.env already exists — left untouched' };
  }

  const examplePath = `${ROOT}.env.example`;
  if (!existsSync(examplePath)) {
    return { name: 'Environment', ok: false, detail: 'No .env.example to copy from' };
  }

  let contents = await readFile(examplePath, 'utf8');
  // A predictable secret is worse than no secret, so one is generated rather
  // than shipping the placeholder into a running lab.
  contents = contents.replace(
    'change-me-openssl-rand-base64-32',
    Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
  );
  await writeFile(ENV_PATH, contents, 'utf8');

  return { name: 'Environment', ok: true, detail: 'Created .env with a generated auth secret' };
}

/**
 * Generates the master key that seals credential secrets, if there is not one.
 *
 * Generated, never a well-known default: unlike the dev S3 credentials, this
 * key protects real secrets an operator pasted in, and a predictable one would
 * make the whole vault decorative.
 *
 * Only ever *adds*. Rewriting an existing key would make every stored
 * credential permanently undecryptable — there is no recovery from that, so
 * the append-if-absent rule is doing real work here rather than being politeness.
 */
async function ensureCredentialKey(): Promise<StepResult> {
  const existing = existsSync(ENV_PATH) ? await readFile(ENV_PATH, 'utf8') : '';
  if (/^\s*CREDENTIAL_MASTER_KEYS\s*=/m.test(existing)) {
    return {
      name: 'Credential key',
      ok: true,
      detail: 'CREDENTIAL_MASTER_KEYS already set — left untouched',
    };
  }

  const block = [
    '',
    '# ─── Credential vault ────────────────────────────────────────────────────────',
    '# Seals the secrets stored in Settings → Integrations (AES-256-GCM).',
    '# Newest key first: "v2:...,v1:..." lets `pnpm credentials:rotate` re-seal row',
    '# by row while both keys still open. NEVER remove a key before rotating off it',
    '# — every credential sealed with it becomes unreadable. See docs/credentials.md.',
    `CREDENTIAL_MASTER_KEYS="${generateMasterKey()}"`,
    '',
  ].join('\n');

  await writeFile(ENV_PATH, existing + block, 'utf8');
  return { name: 'Credential key', ok: true, detail: 'Generated a new master key' };
}

/**
 * Generates the token the worker presents to the API when it posts a Discord
 * approval decision, if there is not one.
 *
 * Without it every click in Discord is a 401 that only the worker log records,
 * and the run stays parked. Only ever adds, like the vault key.
 */
async function ensureInternalToken(): Promise<StepResult> {
  const existing = existsSync(ENV_PATH) ? await readFile(ENV_PATH, 'utf8') : '';
  const current = /^\s*INTERNAL_API_TOKEN\s*=\s*"?([^"\n]*)"?/m.exec(existing)?.[1]?.trim();
  if (current) {
    return { name: 'Internal token', ok: true, detail: 'INTERNAL_API_TOKEN already set — left untouched' };
  }

  const value = randomBytes(32).toString('hex');
  const next = /^\s*INTERNAL_API_TOKEN\s*=.*$/m.test(existing)
    ? existing.replace(/^\s*INTERNAL_API_TOKEN\s*=.*$/m, `INTERNAL_API_TOKEN="${value}"`)
    : `${existing}\n# How the worker authenticates to the API's @Internal() routes (Discord decisions).\nINTERNAL_API_TOKEN="${value}"\n`;
  await writeFile(ENV_PATH, next, 'utf8');
  return { name: 'Internal token', ok: true, detail: 'Generated INTERNAL_API_TOKEN' };
}

/**
 * Writes the resource budget the scheduler admits against.
 *
 * Only variables that are absent are added — a budget someone deliberately
 * lowered must survive a re-run, which is the whole difference between this
 * being safe to run repeatedly and being a footgun.
 */
async function detectAndRecordResources(): Promise<StepResult> {
  const detected = await detectResources();
  const existing = existsSync(ENV_PATH) ? await readFile(ENV_PATH, 'utf8') : '';

  const wanted: Record<string, number> = {
    RESOURCE_CPU_CORES: detected.cpuCores,
    RESOURCE_MEMORY_MB: detected.memoryMb,
    RESOURCE_VRAM_MB: detected.vramMb,
    RESOURCE_GPU_SLOTS: detected.vramMb > 0 ? 1 : 0,
  };

  const missing = Object.entries(wanted).filter(
    ([key]) => !new RegExp(`^\\s*${key}\\s*=`, 'm').test(existing),
  );

  if (missing.length === 0) {
    const capacity = loadCapacity();
    return {
      name: 'Resources',
      ok: true,
      detail: `Budget already configured: ${capacity.vramMb} MB VRAM, ${capacity.cpuCores} cores`,
    };
  }

  const block = [
    '',
    '# ─── Resource budget (scheduler) ─────────────────────────────────────────────',
    '# What the lab may spend, not what the machine has. Admission reserves against',
    '# these numbers; see docs/resource-scheduler.md.',
    ...missing.map(([key, value]) => `${key}=${value}`),
    '',
  ].join('\n');

  await writeFile(ENV_PATH, existing + block, 'utf8');

  const gpu = detected.gpuNames.length > 0 ? detected.gpuNames.join(', ') : 'no GPU detected';
  return {
    name: 'Resources',
    ok: true,
    detail: `Wrote ${missing.length} value(s) — ${gpu}`,
  };
}

/**
 * Adds storage variables that are absent. Never overwrites — a lab pointed at a
 * real S3 bucket must survive a re-run.
 *
 * These are the same well-known development values that docker/compose.dev.yml
 * falls back to, and deliberately not generated ones. `docker compose -f
 * docker/compose.dev.yml` resolves variables against `docker/.env`, not the
 * repository root `.env`, so a secret generated here would never reach the
 * container and the application would fail to authenticate against a store it
 * had itself just configured.
 *
 * That makes these credentials local-development credentials, in the same way
 * POSTGRES_PASSWORD already defaults to `homelab`. A deployment that is
 * reachable by anything but this machine must supply real ones — compose.yml
 * requires them with no default. See docs/storage.md.
 */
async function ensureStorageConfig(): Promise<StepResult> {
  const existing = existsSync(ENV_PATH) ? await readFile(ENV_PATH, 'utf8') : '';
  const has = (key: string) => new RegExp(`^\\s*${key}\\s*=`, 'm').test(existing);

  const wanted: Record<string, string> = {
    STORAGE_PROVIDER: 's3',
    S3_ENDPOINT: 'http://localhost:9100',
    S3_BUCKET: 'homelab-artifacts',
    S3_ACCESS_KEY_ID: 'homelab-app',
    S3_SECRET_ACCESS_KEY: 'homelab-app-dev-secret',
    S3_FORCE_PATH_STYLE: 'true',
    MINIO_ROOT_USER: 'homelab',
    MINIO_ROOT_PASSWORD: 'homelab-dev-secret',
  };

  const missing = Object.entries(wanted).filter(([key]) => !has(key));
  if (missing.length === 0) {
    return { name: 'Storage', ok: true, detail: 'Already configured' };
  }

  const block = [
    '',
    '# ─── Storage (object store) ──────────────────────────────────────────────────',
    '# Named for the S3 protocol, not for MinIO: switching provider changes these',
    '# values and nothing in the application. See docs/storage.md.',
    '# Development credentials, matching docker/compose.dev.yml. Replace them for',
    '# any deployment reachable beyond this machine.',
    ...missing.map(([key, value]) => `${key}="${value}"`),
    '',
  ].join('\n');

  await writeFile(ENV_PATH, existing + block, 'utf8');
  return { name: 'Storage', ok: true, detail: `Wrote ${missing.length} value(s)` };
}

/**
 * Lets the worker reach the lab's own services.
 *
 * `ctx.http` refuses private addresses by design — that is the whole point of
 * the SSRF guard, and the compose network is a private address range. So a
 * self-hosted service the nodes are *meant* to reach has to be named.
 *
 * The narrow escape hatch, never `HTTP_ALLOW_PRIVATE_NETWORKS=true`: naming one
 * host is a far smaller grant than opening the LAN, this machine's loopback and
 * every Docker network to any workflow a webhook can trigger
 * (docs/http-safety.md).
 *
 * Appends only when the variable is absent, so an operator who has curated
 * their own list keeps it.
 */
async function ensureLocalServiceAccess(): Promise<StepResult> {
  const existing = existsSync(ENV_PATH) ? await readFile(ENV_PATH, 'utf8') : '';
  if (/^\s*HTTP_ALLOWED_HOSTS\s*=/m.test(existing)) {
    return { name: 'Local services', ok: true, detail: 'Allowlist already set' };
  }

  const block = [
    '',
    '# ─── Outbound allowlist ──────────────────────────────────────────────────────',
    "# Requests to private addresses are refused by default. These are the lab's own",
    '# services that nodes are meant to reach. Add a host here rather than setting',
    '# HTTP_ALLOW_PRIVATE_NETWORKS, which opens your whole LAN. See docs/http-safety.md.',
    'HTTP_ALLOWED_HOSTS="localhost"',
    '',
  ].join('\n');

  await writeFile(ENV_PATH, existing + block, 'utf8');
  return { name: 'Local services', ok: true, detail: 'Allowlisted localhost' };
}

/**
 * Makes sure the transcriber holds the model `stt.local` offers first.
 *
 * `speaches` does not download a model because an environment variable names
 * one — in this version `WHISPER__MODEL` is not even a field on its config —
 * it fetches on an explicit `POST /v1/models/<id>` and answers **404** to any
 * transcription naming a model it does not hold. Without this, voice works
 * perfectly in development and fails on a fresh deployment with "Model ... is
 * not installed locally", which reads as a broken feature rather than a cold
 * cache. The compose files preload it too; this is the belt that runs before
 * the first job.
 *
 * **A download that failed is reported as a failure.** Every branch here used
 * to answer `ok: true`, including "could not reach the transcriber at all", so
 * a fresh box printed a tick and then could not hear. Being unreachable is
 * still not a failure — the container may simply not be up on a laptop — but
 * being reachable and refusing to fetch the model is.
 */
async function ensureVoiceModel(): Promise<StepResult> {
  const baseUrl = (process.env['STT_URL'] ?? defaultSttUrl()).replace(/\/+$/, '');
  const model = process.env['STT_MODEL'] ?? 'Systran/faster-whisper-tiny.en';

  try {
    const installed = await fetch(`${baseUrl}/v1/models`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (installed.ok) {
      const body = (await installed.json()) as { data?: Array<{ id?: string }> };
      if ((body.data ?? []).some((entry) => entry.id === model)) {
        return { name: 'Transcriber model', ok: true, detail: `${model} already installed` };
      }
    }

    // First pull of a small model is well under a minute; a larger one is not,
    // which is why the timeout is generous rather than the usual few seconds.
    const download = await fetch(`${baseUrl}/v1/models/${encodeURIComponent(model)}`, {
      method: 'POST',
      signal: AbortSignal.timeout(900_000),
    });
    // A model already present answers 409 rather than 200.
    return download.ok || download.status === 409
      ? { name: 'Transcriber model', ok: true, detail: `Downloaded ${model}` }
      : {
          name: 'Transcriber model',
          ok: false,
          detail: `Transcriber at ${baseUrl} answered ${download.status} to a pull of ${model} — stt.local will pull it on its first run`,
        };
  } catch (error) {
    // Not reachable is not a failure: `stt` is not running on every laptop,
    // and only the `stt.local` node uses it.
    return {
      name: 'Transcriber model',
      ok: true,
      detail: `Transcriber not reachable at ${baseUrl} (${describe(error)}) — only stt.local uses it`,
    };
  }
}

/**
 * Where the transcriber is, when `STT_URL` does not say.
 *
 * This used to default to `localhost:8890` unconditionally — the **dev**
 * compose's published port. Production publishes none, so running
 * `pnpm tools:init` on the deployed host connected to nothing, reported
 * success, and left the model unfetched. Inside the compose network the
 * service answers on its own name.
 */
function defaultSttUrl(): string {
  return process.env['NODE_ENV'] === 'production' ? 'http://stt:8000' : 'http://localhost:8890';
}

/**
 * Confirms the configured store is actually reachable and writable.
 *
 * Never fails the run, for the same reason the tool health probes do not: a lab
 * whose object store is down should still start and say so, rather than refuse
 * to initialise.
 */
async function probeStorage(): Promise<StepResult> {
  try {
    const config = loadStorageConfig();
    const adapter = createStorageAdapter(config);
    const key = `artifacts/_probe/${Date.now().toString(36)}/probe.txt`;

    await adapter.write(key, Buffer.from('probe'), { contentType: 'text/plain' });
    const stored = await adapter.stat(key);
    await adapter.delete(key);

    if (!stored || stored.bytes !== 5) throw new Error('wrote a probe object but could not read it back');
    const where =
      config.STORAGE_PROVIDER === 's3'
        ? `${config.S3_ENDPOINT ?? 'aws'}/${config.S3_BUCKET}`
        : config.STORAGE_ROOT;
    return { name: 'Storage probe', ok: true, detail: `Read and wrote ${where}` };
  } catch (cause) {
    return {
      name: 'Storage probe',
      ok: true,
      detail: `Not reachable (${cause instanceof Error ? cause.message : String(cause)})`,
    };
  }
}

async function applyMigrations(): Promise<StepResult> {
  try {
    await execFileAsync('pnpm', ['--filter', '@homelab/db', 'migrate:deploy'], {
      cwd: ROOT,
      timeout: 120_000,
    });
    return { name: 'Database', ok: true, detail: 'Migrations applied' };
  } catch (error) {
    return {
      name: 'Database',
      ok: false,
      detail: `Migration failed — is Postgres up? Try \`pnpm infra:up\`. (${describe(error)})`,
    };
  }
}

/** Gives every registered tool its operational row, without disturbing flags. */
async function syncRegistry(prisma: PrismaClient): Promise<StepResult> {
  try {
    for (const tool of toolRegistry.list()) {
      await prisma.tool.upsert({ where: { id: tool.id }, create: { id: tool.id }, update: {} });
    }
    return {
      name: 'Registry',
      ok: true,
      detail: `${toolRegistry.ids().length} tools registered in the database`,
    };
  } catch (error) {
    return { name: 'Registry', ok: false, detail: describe(error) };
  }
}

/**
 * An unhealthy tool is reported but does not fail the run: a lab where one
 * external service is down should still start.
 */
async function probeHealth(prisma: PrismaClient): Promise<StepResult[]> {
  console.log('  Health\n');

  const results = await Promise.all(
    toolRegistry.list().map(async (tool) => {
      const health: ToolHealth = await tool.healthCheck().catch((error: unknown) => ({
        status: 'UNAVAILABLE' as const,
        message: describe(error),
        checkedAt: new Date().toISOString(),
      }));

      await prisma.tool
        .update({
          where: { id: tool.id },
          data: {
            healthStatus: health.status,
            healthMessage: health.message ?? null,
            healthCheckedAt: new Date(health.checkedAt),
          },
        })
        .catch(() => undefined);

      const mark = health.status === 'HEALTHY' ? '✓' : health.status === 'DEGRADED' ? '!' : '×';
      console.log(
        `    ${mark} ${tool.id.padEnd(20)} ${health.status.padEnd(12)} ${health.message ?? ''}`,
      );

      return { tool: tool.id, status: health.status };
    }),
  );
  console.log('');

  const unhealthy = results.filter((result) => result.status === 'UNAVAILABLE');
  return [
    {
      name: 'Health',
      ok: true,
      detail:
        unhealthy.length === 0
          ? 'All tools reachable'
          : `${unhealthy.length} unreachable: ${unhealthy.map((r) => r.tool).join(', ')}`,
    },
  ];
}

function report(results: StepResult[]): void {
  console.log('  Summary\n');
  for (const result of results) {
    console.log(`    ${result.ok ? '✓' : '×'} ${result.name.padEnd(14)} ${result.detail}`);
  }

  const failed = results.filter((result) => !result.ok);
  console.log(
    failed.length === 0
      ? '\n  Ready. Run `pnpm dev` and open http://localhost:3000\n'
      : `\n  ${failed.length} step(s) failed. Fix the above and run this again — it is safe to repeat.\n`,
  );
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message.split('\n')[0] ?? error.message;
  return String(error);
}

await main();
