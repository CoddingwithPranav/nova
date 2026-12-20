/**
 * Runs one Kaggle notebook template end to end, against the real API.
 *
 *     pnpm kaggle:probe tts kokoro-82m --text "The lab is back online."
 *     pnpm kaggle:probe video animatediff-lightning --prompt "a lighthouse in fog"
 *     pnpm kaggle:probe image sdxl-turbo --prompt "a paper boat" --steps 2
 *     pnpm kaggle:probe music musicgen-stereo-medium --seconds 40
 *
 * **Killing the probe does not stop the notebook.** Kaggle has no cancel
 * endpoint, so a Ctrl-C, a shell `timeout`, or a closed terminal only ends the
 * *polling* — the run continues, spends its quota and eventually writes its
 * output. If that happens, read the outcome back with
 * `kernels/status` and `kernels/output` rather than re-running and paying for
 * it twice.
 *
 * **It takes no pool slot.** Needing neither Postgres nor Redis is the point,
 * and the cost is that the scheduler cannot see it: a probe and a running
 * workflow will contend for the same Kaggle account, and the loser waits for
 * the run marker until it times out. That surfaces as "Kaggle did not start
 * this run", which is transient and retried — but it wastes the wait. Check
 * `GET /system/workers`, or just the Jobs page, before probing a busy lab.
 *
 * This exists because there was no way to run a Kaggle node without Postgres,
 * Redis and the worker — which is why two of the three templates shipped having
 * never executed once. Their unit tests pass against a mocked client; the
 * Python inside them was wrong in ways only a GPU could reveal.
 *
 * It drives `executeNotebook` directly with a console logger and writes output
 * files to disk instead of object storage, so it needs nothing running. That
 * also means it does *not* exercise `ctx.saveArtifact` — run the node once from
 * the dashboard to cover that half.
 *
 * Credentials come from KAGGLE_USERNAME/KAGGLE_KEY, then `~/.kaggle/kaggle.json`,
 * then the lab's own vault — the same row the node opens, resolved the same way
 * the worker resolves it, so a credential that works here works there.
 * Every run costs GPU quota against the account's ~30 hours a week.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { CredentialVault, loadKeyring } from '@homelab/credentials';
import { createPrismaClient } from '@homelab/db';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';
import {
  executeNotebook,
  imageAdapter,
  musicAdapter,
  repoOf,
  ttsAdapter,
  videoAdapter,
  findModel,
  IMAGE_MODELS,
  MUSIC_MODELS,
  TTS_MODELS,
  VIDEO_MODELS,
  VIDEO_SHAPES,
  type KaggleCredentials,
  type NotebookAdapter,
} from '@homelab/kaggle';

const KINDS = ['image', 'video', 'tts', 'music'] as const;
type Kind = (typeof KINDS)[number];

const OUTPUT_DIR = join(process.cwd(), '.kaggle-probe');

async function main(): Promise<void> {
  const [kind, modelId, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  if (!kind || !modelId || !KINDS.includes(kind as Kind)) {
    usage();
    process.exitCode = 1;
    return;
  }

  const credentials = await loadCredentials();
  const { adapter, params, label } = build(kind as Kind, modelId, flags);

  await mkdir(OUTPUT_DIR, { recursive: true });

  console.log(`\n${label}`);
  console.log(`  accelerator ${adapter.accelerator}`);
  console.log(`  installs    ${(adapter.pipInstall ?? []).join(' ') || 'nothing'}`);
  console.log(`  as          ${credentials.username}\n`);

  const http = new GuardedHttpClient(loadSsrfPolicy(process.env));
  const controller = new AbortController();
  // Kaggle has no cancel endpoint, so Ctrl-C only stops watching. Say so
  // rather than leaving the impression the run was stopped.
  process.on('SIGINT', () => {
    console.log('\nStopping the watch. The notebook keeps running on Kaggle.');
    controller.abort();
  });

  const written: string[] = [];
  const timeoutMinutes = Number(flags['timeout'] ?? 90);

  try {
    const result = await executeNotebook({
      adapter,
      params,
      credentials,
      http,
      logger: consoleLogger(),
      signal: controller.signal,
      timeoutMs: timeoutMinutes * 60_000,
      reportProgress: async (percent, message) => {
        console.log(`  ${String(percent).padStart(3)}%  ${message ?? ''}`);
      },
      onFile: async (file, body) => {
        const path = join(OUTPUT_DIR, file.fileName);
        await pipeline(body, createWriteStream(path));
        written.push(path);
      },
    });

    console.log(`\n  kernel   ${result.kernelUrl}`);
    console.log(`  took     ${Math.round(result.durationMs / 1000)}s`);
    for (const path of written) console.log(`  wrote    ${path}`);
    console.log('\n  ok\n');
  } catch (error) {
    console.error(`\n  failed: ${error instanceof Error ? error.message : String(error)}`);
    // The notebook's traceback is attached to the error as remediation or
    // detail by `errors.ts`; print whatever came with it rather than a stack
    // from this process, which says nothing useful.
    const detail = (error as { remediation?: string; detail?: unknown }).remediation;
    if (detail) console.error(`\n  ${detail}`);
    process.exitCode = 1;
  }
}

/** Builds the adapter and the PARAMS the node would have sent. */
function build(
  kind: Kind,
  modelId: string,
  flags: Record<string, string>,
): { adapter: NotebookAdapter; params: Record<string, unknown>; label: string } {
  if (kind === 'video') {
    const model = require_(findModel(VIDEO_MODELS, modelId), 'video', VIDEO_MODELS);
    const shape = VIDEO_SHAPES[modelId]!;
    return {
      adapter: videoAdapter(modelId),
      label: `${model.label} — ${model.coldRunMinutes} min cold`,
      params: {
        repo: repoOf(model),
        prompt: flags['prompt'] ?? 'a paper boat drifting down a rain gutter',
        negative_prompt: flags['negative'] ?? null,
        num_frames: Number(flags['frames'] ?? shape.frames),
        fps: Number(flags['fps'] ?? shape.fps),
        num_inference_steps: Number(flags['steps'] ?? shape.steps),
        guidance_scale: Number(flags['guidance'] ?? shape.guidanceScale),
        seed: flags['seed'] ? Number(flags['seed']) : null,
      },
    };
  }

  if (kind === 'music') {
    const model = require_(findModel(MUSIC_MODELS, modelId), 'music', MUSIC_MODELS);
    // Deliberately short by default. A twenty-minute probe is forty segments
    // and most of an hour of GPU quota to learn whether the template loads at
    // all; the segment arithmetic is the same at 40 seconds as at 1200.
    const target = Number(flags['seconds'] ?? 40);
    const segment = Number(flags['segment'] ?? 20);
    return {
      adapter: musicAdapter(modelId),
      label: `${model.label} — ${model.coldRunMinutes} min cold`,
      params: {
        repo: repoOf(model),
        prompt:
          flags['prompt'] ??
          'slow lofi hip hop instrumental, 72 bpm, warm rhodes chords, brushed drums, vinyl crackle',
        lyrics: flags['lyrics'] ?? null,
        instrumental: flags['lyrics'] === undefined,
        target_seconds: target,
        segment_seconds: segment,
        crossfade_seconds: Number(flags['crossfade'] ?? 2),
        guidance_scale: flags['guidance'] ? Number(flags['guidance']) : null,
        seed: flags['seed'] ? Number(flags['seed']) : null,
      },
    };
  }

  if (kind === 'tts') {
    const model = require_(findModel(TTS_MODELS, modelId), 'tts', TTS_MODELS);
    return {
      adapter: ttsAdapter(modelId),
      label: `${model.label} — ${model.coldRunMinutes} min cold`,
      params: {
        repo: repoOf(model),
        text: flags['text'] ?? 'The lab is back online, and this is what it sounds like.',
        voice: flags['voice'] ?? null,
        language: flags['language'] ?? null,
        speed: flags['speed'] ? Number(flags['speed']) : null,
        emotion: flags['emotion'] ?? null,
        seed: flags['seed'] ? Number(flags['seed']) : null,
      },
    };
  }

  const model = require_(findModel(IMAGE_MODELS, modelId), 'image', IMAGE_MODELS);
  return {
    adapter: imageAdapter(modelId),
    label: `${model.label} — ${model.coldRunMinutes} min cold`,
    params: {
      repo: repoOf(model),
      prompt: flags['prompt'] ?? 'a paper boat drifting down a rain gutter',
      negative_prompt: flags['negative'] ?? null,
      width: flags['width'] ? Number(flags['width']) : null,
      height: flags['height'] ? Number(flags['height']) : null,
      num_inference_steps: flags['steps'] ? Number(flags['steps']) : null,
      guidance_scale: flags['guidance'] ? Number(flags['guidance']) : null,
      seed: flags['seed'] ? Number(flags['seed']) : null,
      count: Number(flags['count'] ?? 1),
    },
  };
}

function require_<T extends { id: string }>(
  model: T | undefined,
  kind: string,
  all: readonly T[],
): T {
  if (model) return model;
  console.error(`Unknown ${kind} model. Choose one of: ${all.map((m) => m.id).join(', ')}`);
  process.exit(1);
}

/**
 * `kaggle.json` is where the CLI puts it, and it is the file the operator
 * already has. The environment overrides it so this works in a shell where the
 * lab's own `.env` is loaded.
 */
async function loadCredentials(): Promise<KaggleCredentials> {
  const username = process.env['KAGGLE_USERNAME'];
  const key = process.env['KAGGLE_KEY'];
  if (username && key) return { username, key };

  const path = join(homedir(), '.kaggle', 'kaggle.json');
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { username: string; key: string };
    if (parsed.username && parsed.key) return { username: parsed.username, key: parsed.key };
  } catch {
    // No kaggle.json is the normal case here — the lab keeps the credential in
    // its vault rather than on disk. Fall through.
  }

  const fromVault = await loadFromVault();
  if (fromVault) return fromVault;

  console.error(
    'No Kaggle credentials. Set KAGGLE_USERNAME and KAGGLE_KEY, put a kaggle.json ' +
      `at ${path}, or start the lab's Postgres so the vault row can be opened ` +
      '(Settings → Integrations → Kaggle).',
  );
  process.exit(1);
}

/**
 * The vault row, opened exactly as the worker opens it.
 *
 * Best effort: this script's whole point is running without the stack, so a
 * database that is not up is a fall-through, not an error.
 */
async function loadFromVault(): Promise<KaggleCredentials | null> {
  const prisma = createPrismaClient();
  try {
    await prisma.$connect();
    const row = await prisma.credential.findFirst({
      where: { type: 'kaggle' },
      select: { id: true },
    });
    if (!row) return null;

    const secrets = await new CredentialVault(prisma, loadKeyring()).resolve(row.id, 'kaggle');
    const username = secrets['username'];
    const key = secrets['key'];
    return username && key ? { username, key } : null;
  } catch {
    return null;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

function parseFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith('--')) continue;
    const next = argv[index + 1];
    flags[arg.slice(2)] = next && !next.startsWith('--') ? next : 'true';
    if (next && !next.startsWith('--')) index += 1;
  }
  return flags;
}

function consoleLogger() {
  const write =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      console.log(`  [${level}] ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}`);
    };
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') };
}

function usage(): void {
  console.error(
    [
      'Usage: pnpm kaggle:probe <image|video|tts|music> <model-id> [--flag value]',
      '',
      `  image  ${IMAGE_MODELS.map((m) => m.id).join(', ')}`,
      `  video  ${VIDEO_MODELS.map((m) => m.id).join(', ')}`,
      `  tts    ${TTS_MODELS.map((m) => m.id).join(', ')}`,
      '',
      '  --prompt/--text  what to generate',
      '  --frames --fps --steps --guidance --seed --voice --language --speed --emotion',
      '  --timeout <minutes>, default 90',
      '',
      `Output is written to ${OUTPUT_DIR}.`,
    ].join('\n'),
  );
}

await main();
