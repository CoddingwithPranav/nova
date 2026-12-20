/**
 * Measures how many Flow videos the lab can actually finish in an hour.
 *
 *     pnpm flow:probe                       # 12 clips, 9:16, Veo 3.1 - Fast
 *     pnpm flow:probe --count 18 --aspect 16:9
 *     pnpm flow:probe --count 6 --label "batch=2 baseline"
 *
 * The gateway paces Flow itself — per account, a batch of
 * `FLOW_VIDEOS_PER_BATCH` renders one at a time with a random pause between
 * them, then the account rests about ten minutes (integration.md, 2026-09-11).
 * The lab's side of that is the `flow` lane on the api-wrapper credential: one
 * video in flight per usable account. This script submits N text-to-video
 * Jobs the way `POST /jobs` does — a row each, admitted by the scheduler,
 * run by the worker — and reads `GET /flow/v1/limits` alongside, so the
 * number it reports is the lab's throughput, not the gateway's promise.
 *
 * It spends real Flow credits: N clips' worth. The worker must be running,
 * started with plain `tsx` for anything this long (a rebuild under `pnpm dev`
 * orphans the job and the retry pays for the clip again).
 *
 * Takes the gateway's key the way the recorder does: `WRAPPER_API_KEY`, or
 * the sibling checkout's `.env`.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrismaClient } from '@homelab/db';
import { toolRegistry } from '@homelab/tool-registry';

const here = dirname(fileURLToPath(import.meta.url));
const GATEWAY_REPO = join(here, '..', '..', 'api-wrapper');
const BASE = (process.env['WRAPPER_BASE_URL'] ?? 'http://127.0.0.1:8000').replace(/\/+$/, '');

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const COUNT = Number(flag('--count') ?? 12);
const ASPECT = flag('--aspect') ?? '9:16';
const MODEL = flag('--model') ?? 'Veo 3.1 - Fast';
const LABEL = flag('--label') ?? '';
const TOOL_ID = 'apiwrapper.flow.text-to-video';
const POLL_MS = 5_000;
const LIMITS_MS = 30_000;

// Distinct, short, harmless. Flow decides image-or-video from the wording on
// its default model; naming a Veo model settles it, but the prompts still
// describe motion so nothing about them reads as a still.
const PROMPTS = [
  'a paper boat drifting down a rain-filled gutter, low angle, slow push in',
  'a cat stretching in a sunbeam on a wooden floor, dust drifting, handheld',
  'wind moving through tall grass on a hill at golden hour, wide, slow pan',
  'a kettle coming to the boil on a stove, steam curling, close, static',
  'a bicycle bell on a handlebar, the bike rolling past a brick wall, tracking',
  'snow falling past a streetlamp at night, slow, soft focus, static',
  'a red balloon rising past apartment balconies, tilt up, daytime',
  'waves washing over pebbles on a beach, the foam pulling back, close',
  'a dog shaking off water on a jetty, droplets in the sun, slow motion',
  'a candle flame in a draught, the shadow moving on the wall behind, close',
  'a train crossing an iron bridge over a river, seen from the bank, wide',
  'leaves spinning in a courtyard on an autumn afternoon, low, slow motion',
  'a tram turning a corner in an old town, cobbles wet, tracking',
  'a kite tugging on its string above a field, the tail streaming, tilt up',
  'coffee poured into a glass cup, the crema swirling, top down, slow',
  'a fox crossing a snowy field at dawn, wide, slow pan',
  'rain on a café window, a neon sign bleeding through, close, static',
  'a windmill turning against clouds, low angle, time-lapse feel',
  'a child’s swing moving on its own in a quiet park, wide, static',
  'a hot-air balloon lifting off a field at sunrise, wide, slow tilt',
  'a ferry leaving a harbour, gulls following, from the pier, wide',
  'a fountain in a square, pigeons scattering, slow motion, medium',
  'a lighthouse beam sweeping over a dark sea, wide, static',
  'a market awning flapping in wind, fruit stacked beneath it, medium',
];

interface AccountBudget {
  account: string;
  used: number;
  limit: number;
  remaining: number;
  state: string;
  resting_until: string | null;
  usable: boolean;
}
interface Limits {
  per_account: number;
  rest_seconds: number;
  gap_seconds: [number, number];
  usable_accounts: number;
  total_per_batch: number;
  queued: number;
  /** The accounts rendering right now, one entry each; older builds sent a count. */
  rendering: string[] | number;
  accounts: AccountBudget[];
}
const renderingCount = (limits: Limits): number => (Array.isArray(limits.rendering) ? limits.rendering.length : limits.rendering);

interface Sample {
  at: Date;
  queued: number;
  rendering: number;
  accounts: AccountBudget[];
}

interface JobRow {
  id: string;
  prompt: string;
  status: string;
  attempts: number;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  account: string | null;
  gatewayMs: number | null;
  submitMs: number | null;
  error: string | null;
  code: string | null;
}

async function keyFromGatewayEnv(): Promise<string> {
  try {
    const env = await readFile(join(GATEWAY_REPO, '.env'), 'utf8');
    const line = env.split('\n').find((entry) => /^WRAPPER_API_KEY=/.test(entry));
    return line ? line.slice('WRAPPER_API_KEY='.length).trim().replace(/^"|"$/g, '') : '';
  } catch {
    return '';
  }
}

async function readLimits(key: string): Promise<Limits | null> {
  try {
    const response = await fetch(`${BASE}/flow/v1/limits`, {
      headers: { 'X-API-Key': key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return null;
    return (await response.json()) as Limits;
  } catch {
    return null;
  }
}

const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;
const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

async function main(): Promise<void> {
  if (!Number.isInteger(COUNT) || COUNT < 1 || COUNT > PROMPTS.length) {
    throw new Error(`--count must be 1..${PROMPTS.length}`);
  }
  const key = process.env['WRAPPER_API_KEY'] ?? (await keyFromGatewayEnv());
  const prisma = createPrismaClient();
  await prisma.$connect();

  const before = await readLimits(key);
  console.log(`\nFlow throughput probe${LABEL ? ` — ${LABEL}` : ''}`);
  console.log(`  ${COUNT} × ${TOOL_ID} · ${MODEL} · ${ASPECT} · gateway ${BASE}`);
  if (before) {
    console.log(
      `  gateway: per_account=${before.per_account} rest=${before.rest_seconds}s gap=${before.gap_seconds.join('–')}s usable=${before.usable_accounts} queued=${before.queued} rendering=${renderingCount(before)}`,
    );
    for (const account of before.accounts) {
      console.log(`    ${account.account.padEnd(24)} ${account.state.padEnd(8)} used ${account.used}/${account.limit}${account.usable ? '' : '  NOT USABLE'}`);
    }
  } else {
    console.log('  gateway: /flow/v1/limits could not be read — samples will be empty');
  }
  if (before && before.queued + renderingCount(before) > 0) {
    console.log('\n  The gateway is not idle: the lab or something else has Flow work in flight. The number\n  measured here would be theirs and yours mixed. Wait, or pass --force.');
    if (!args.includes('--force')) process.exit(2);
  }

  // Submit everything at once. Admission is the lab's, and the lane holds it
  // to one in flight per account; the rest wait QUEUED here rather than in
  // the gateway's queue, which is what the measurement is about.
  const ids = new Map<string, string>();
  const t0 = Date.now();
  for (let index = 0; index < COUNT; index += 1) {
    const prompt = PROMPTS[index]!;
    const input = toolRegistry.validateInput(TOOL_ID, { prompt, model: MODEL, aspectRatio: ASPECT, outputCount: 1 });
    const job = await prisma.job.create({
      data: {
        toolId: TOOL_ID,
        input: input as object,
        priority: 5,
        events: { create: { level: 'INFO', message: `Queued by flow-throughput #${index + 1}`, progress: 0 } },
      },
      select: { id: true },
    });
    ids.set(job.id, prompt);
  }
  console.log(`\n  ${COUNT} jobs written at ${new Date(t0).toISOString()}\n`);

  const samples: Sample[] = [];
  const benched = new Map<string, Date>();
  const finished = new Map<string, JobRow>();
  let lastLimits = 0;
  let lastLine = '';

  while (finished.size < COUNT) {
    const rows = await prisma.job.findMany({
      where: { id: { in: [...ids.keys()] } },
      select: { id: true, status: true, attempts: true, createdAt: true, startedAt: true, finishedAt: true, error: true, metadata: true, blockedReason: true },
    });
    for (const row of rows) {
      if (finished.has(row.id) || !['COMPLETED', 'FAILED', 'CANCELLED'].includes(row.status)) continue;
      const meta = (row.metadata ?? {}) as Record<string, unknown>;
      const metrics = (meta['metrics'] ?? {}) as Record<string, unknown>;
      const job: JobRow = {
        id: row.id,
        prompt: ids.get(row.id)!,
        status: row.status,
        attempts: row.attempts,
        createdAt: row.createdAt,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        account: typeof meta['account'] === 'string' ? (meta['account'] as string) : null,
        gatewayMs: typeof metrics['gatewayMs'] === 'number' ? (metrics['gatewayMs'] as number) : null,
        submitMs: typeof metrics['submitMs'] === 'number' ? (metrics['submitMs'] as number) : null,
        error: row.error,
        code: row.error?.match(/\b(blocked|rate_limited|busy|timeout|upstream_error|signed_out|provider_unavailable|no_account)\b/)?.[1] ?? null,
      };
      finished.set(row.id, job);
      const mark = row.status === 'COMPLETED' ? 'ok  ' : 'FAIL';
      const took = job.finishedAt && job.startedAt ? seconds(job.finishedAt.getTime() - job.startedAt.getTime()) : '?';
      console.log(
        `  ${mark} ${new Date().toISOString().slice(11, 19)} #${finished.size}/${COUNT} ${took.padStart(6)} ${(job.account ?? '-').padEnd(24)} ${job.prompt.slice(0, 40)}${job.error ? `\n       ${job.error.slice(0, 200)}` : ''}`,
      );
    }

    if (Date.now() - lastLimits >= LIMITS_MS) {
      lastLimits = Date.now();
      const limits = await readLimits(key);
      if (limits) {
        samples.push({ at: new Date(), queued: limits.queued, rendering: renderingCount(limits), accounts: limits.accounts });
        for (const account of limits.accounts) {
          if (!account.usable && !benched.has(account.account)) {
            benched.set(account.account, new Date());
            console.log(`  !! ${account.account} is no longer usable at ${new Date().toISOString()} — Google pushed back`);
          }
        }
        const line = limits.accounts.map((a) => `${a.account.slice(0, 12)}:${a.state}${a.usable ? '' : '!'} ${a.used}/${a.limit}`).join(' · ');
        if (line !== lastLine) {
          lastLine = line;
          const live = rows.filter((row) => !finished.has(row.id));
          const states = live.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row.status]: (acc[row.status] ?? 0) + 1 }), {});
          console.log(`     ${new Date().toISOString().slice(11, 19)} lab ${JSON.stringify(states)} · gateway queued=${limits.queued} rendering=${renderingCount(limits)} · ${line}`);
        }
      }
    }
    if (finished.size < COUNT) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  const jobs = [...finished.values()];
  const done = jobs.filter((job) => job.status === 'COMPLETED' && job.finishedAt);
  const lastFinish = Math.max(...done.map((job) => job.finishedAt!.getTime()));
  const wallMs = lastFinish - t0;
  const perHour = wallMs > 0 ? (done.length / wallMs) * 3_600_000 : 0;

  console.log('\n| # | account | status | attempts | queued→start | render | submit | error |');
  console.log('|---|---|---|---|---|---|---|---|');
  jobs
    .sort((a, b) => (a.finishedAt?.getTime() ?? 0) - (b.finishedAt?.getTime() ?? 0))
    .forEach((job, index) => {
      const wait = job.startedAt ? seconds(job.startedAt.getTime() - job.createdAt.getTime()) : '-';
      const render = job.gatewayMs !== null ? seconds(job.gatewayMs) : job.finishedAt && job.startedAt ? seconds(job.finishedAt.getTime() - job.startedAt.getTime()) : '-';
      console.log(`| ${index + 1} | ${job.account ?? '-'} | ${job.status} | ${job.attempts} | ${wait} | ${render} | ${job.submitMs !== null ? seconds(job.submitMs) : '-'} | ${job.code ?? (job.error ? job.error.slice(0, 60) : '')} |`);
    });

  const byAccount = new Map<string, JobRow[]>();
  for (const job of done) byAccount.set(job.account ?? '?', [...(byAccount.get(job.account ?? '?') ?? []), job]);

  console.log(`\n${LABEL ? `${LABEL}\n` : ''}${done.length}/${COUNT} completed in ${minutes(wallMs)} → **${perHour.toFixed(1)} videos/hour**` +
    (before ? ` (per_account=${before.per_account}, rest=${before.rest_seconds}s, usable=${before.usable_accounts})` : ''));
  for (const [account, list] of byAccount) {
    const renders = list.map((job) => job.gatewayMs ?? 0).filter(Boolean);
    console.log(`  ${account.padEnd(24)} ${String(list.length).padStart(2)} clips · mean gateway ${seconds(mean(renders))}`);
  }
  if (benched.size) {
    for (const [account, at] of benched) console.log(`  BENCHED ${account} at ${at.toISOString()}`);
  } else {
    console.log('  no account was benched');
  }
  const failures = jobs.filter((job) => job.status !== 'COMPLETED');
  if (failures.length) {
    console.log(`\n${failures.length} failed:`);
    for (const job of failures) console.log(`  ${job.id} [${job.code ?? '?'}] ${job.error?.slice(0, 300) ?? ''}`);
  }

  // The per-30 s samples, so a rest/gap histogram can be drawn from them later.
  if (samples.length) {
    const transitions: Record<string, number> = {};
    let previous: Sample | null = null;
    for (const sample of samples) {
      if (previous) {
        for (const account of sample.accounts) {
          const was = previous.accounts.find((a) => a.account === account.account)?.state;
          if (was && was !== account.state) transitions[`${was}→${account.state}`] = (transitions[`${was}→${account.state}`] ?? 0) + 1;
        }
      }
      previous = sample;
    }
    console.log(`\nstate transitions seen (${samples.length} samples): ${JSON.stringify(transitions)}`);
  }

  await prisma.$disconnect();
  const unexpected = failures.filter((job) => job.code !== 'blocked' && job.code !== 'rate_limited');
  process.exit(unexpected.length ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
