/**
 * Runs every gateway node through the real worker, once, and reports.
 *
 *     pnpm verify:gateway                 # every node
 *     pnpm verify:gateway chat image      # only nodes whose id contains one of these
 *
 * Not the recorder (`pnpm --filter @homelab/gateway-providers gateway:record`),
 * which proves the *gateway's* contract with plain fetch. This proves the
 * lab's side of the seam — the node code, the credential vault, the pool lane,
 * the poll loop, the artifact write — by doing what `POST /jobs` does: writing
 * a Job row per node and letting the scheduler admit it. The worker must be
 * running (`pnpm dev`, or `tsx src/main.ts` in apps/worker for a long run).
 *
 * Two phases, because some nodes consume what others produce: the
 * image-to-video nodes take an image an image node stored, the ffmpeg
 * `fitToAudio` check takes a clip and a track, and the conversation follow-up
 * takes the id the first turn returned.
 *
 * Every media node here spends real quota or credits.
 */
import { createPrismaClient } from '@homelab/db';
import { toolRegistry } from '@homelab/tool-registry';

const prisma = createPrismaClient();
const only = process.argv.slice(2);
const POLL_MS = 3_000;

interface Outcome {
  toolId: string;
  label: string;
  jobId: string;
  status: string;
  seconds: number;
  attempts: number;
  account: string | null;
  route: string | null;
  note: string;
  output: unknown;
}

function wanted(toolId: string): boolean {
  return only.length === 0 || only.some((part) => toolId.includes(part));
}

async function submit(toolId: string, label: string, input: unknown): Promise<string | null> {
  if (!wanted(toolId)) return null;
  const validated = toolRegistry.validateInput(toolId, input);
  const job = await prisma.job.create({
    data: {
      toolId,
      input: validated as object,
      priority: 5,
      events: { create: { level: 'INFO', message: `Queued by verify-gateway-nodes: ${label}`, progress: 0 } },
    },
    select: { id: true },
  });
  console.log(`  queued ${label.padEnd(44)} ${job.id}`);
  return job.id;
}

async function settle(jobs: Map<string, { toolId: string; label: string }>): Promise<Outcome[]> {
  const outcomes = new Map<string, Outcome>();
  const started = Date.now();
  while (outcomes.size < jobs.size) {
    const rows = await prisma.job.findMany({
      where: { id: { in: [...jobs.keys()] } },
      select: { id: true, status: true, attempts: true, error: true, remediation: true, output: true, metadata: true, createdAt: true, finishedAt: true, blockedReason: true, progress: true },
    });
    for (const row of rows) {
      if (outcomes.has(row.id)) continue;
      if (!['COMPLETED', 'FAILED', 'CANCELLED'].includes(row.status)) continue;
      const meta = (row.metadata ?? {}) as Record<string, unknown>;
      const who = jobs.get(row.id)!;
      const outcome: Outcome = {
        toolId: who.toolId,
        label: who.label,
        jobId: row.id,
        status: row.status,
        seconds: Math.round(((row.finishedAt ?? new Date()).getTime() - row.createdAt.getTime()) / 1000),
        attempts: row.attempts,
        account: typeof meta['account'] === 'string' ? (meta['account'] as string) : null,
        route: typeof meta['route'] === 'string' ? (meta['route'] as string) : null,
        note: row.status === 'COMPLETED' ? '' : `${row.error ?? ''}${row.remediation ? ` — ${row.remediation}` : ''}`,
        output: row.output,
      };
      outcomes.set(row.id, outcome);
      const mark = row.status === 'COMPLETED' ? 'ok  ' : 'FAIL';
      console.log(`  ${mark} ${who.label.padEnd(44)} ${outcome.seconds}s${outcome.account ? ` (${outcome.account})` : ''}${outcome.note ? `\n       ${outcome.note.slice(0, 300)}` : ''}`);
    }
    if (outcomes.size < jobs.size) {
      const waiting = rows.filter((row) => !outcomes.has(row.id));
      if ((Date.now() - started) % 60_000 < POLL_MS) {
        console.log(`  … ${waiting.length} still running: ${waiting.map((row) => `${jobs.get(row.id)!.label} [${row.status}${row.blockedReason ? `: ${row.blockedReason}` : ''} ${row.progress}%]`).join(' · ')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
  return [...outcomes.values()];
}

const artifactOf = (outcome: Outcome | undefined, field: string): string | null => {
  const output = outcome?.output as Record<string, { artifactId?: string }> | null;
  return outcome?.status === 'COMPLETED' ? (output?.[field]?.artifactId ?? null) : null;
};

async function main(): Promise<void> {
  await prisma.$connect();
  const all: Outcome[] = [];

  console.log('\nPhase 1 — independent nodes\n');
  const phase1 = new Map<string, { toolId: string; label: string }>();
  const add = async (toolId: string, label: string, input: unknown) => {
    const id = await submit(toolId, label, input);
    if (id) phase1.set(id, { toolId, label });
    return id;
  };

  await add('apiwrapper.health', 'health (require gemini, flow)', { require: ['gemini', 'flow'] });
  await add('idea.generate', 'idea: video', { theme: 'weird deep-sea creatures, in 30 seconds', tone: 'curious', durationSeconds: 30, aspect: '9:16' });
  await add('idea.generate', 'idea: song', { theme: 'an indie-folk song about leaving a small town at dawn', tone: 'calm', format: 'song', durationSeconds: 120, aspect: '16:9' });
  await add('idea.generate', 'idea: story (4 scenes)', { theme: 'a shy little cloud who learns to make its first rainbow, for ages 3 to 6', tone: 'funny', format: 'story', sceneCount: 4, durationSeconds: 32, aspect: '9:16' });
  await add('apiwrapper.research', 'research (gemini deep, 6 min)', { topic: 'What changed in the EU battery passport rules in 2026? Two paragraphs.', researchTimeout: 6 });
  await add('apiwrapper.image', 'image (gemini)', { provider: 'gemini', prompt: 'A single red paper boat on a still grey pond, top-down, soft light.' });
  const flowImage = await add('apiwrapper.image', 'image (flow 9:16)', { provider: 'flow', prompt: 'A red paper boat on a still grey pond, top-down, soft light.', aspectRatio: '9:16', outputCount: 1 });
  await add('apiwrapper.image', 'image (chatgpt)', { provider: 'chatgpt', prompt: 'A single red paper boat on a still grey pond, top-down, soft light.' });
  await add('apiwrapper.image', 'image (qwen)', { provider: 'qwen', prompt: 'A single red paper boat on a still grey pond, top-down, soft light.' });
  const music = await add('apiwrapper.music', 'music (30 s, with lyrics)', { prompt: 'A gentle acoustic folk song, soft female voice, guitar.', lyrics: '[Verse 1]\nRain on the window, tea going cold\nA small town morning, a story half told\n[Chorus]\nLeaving at dawn, leaving at dawn', pro: false });
  const flowVideo = await add('apiwrapper.flow.text-to-video', 'flow.text-to-video (4 s, 360p)', { prompt: 'A paper boat drifting down a rain gutter, close up, slow push in.', duration: 4, resolution: '360p', aspectRatio: '16:9', outputCount: 1 });
  await add('apiwrapper.qwen.text-to-video', 'qwen.text-to-video', { prompt: 'A paper boat drifting down a rain gutter, close up.' });
  await add('apiwrapper.gemini.text-to-video', 'gemini.text-to-video', { prompt: 'A paper boat drifting down a rain gutter, close up.' });

  const first = await settle(phase1);
  all.push(...first);
  const by = (id: string | null) => first.find((outcome) => outcome.jobId === id);

  console.log('\nPhase 2 — nodes that consume phase 1\n');
  const phase2 = new Map<string, { toolId: string; label: string }>();
  const add2 = async (toolId: string, label: string, input: unknown) => {
    const id = await submit(toolId, label, input);
    if (id) phase2.set(id, { toolId, label });
  };

  const image = artifactOf(by(flowImage), 'image');
  if (image) {
    await add2('apiwrapper.flow.image-to-video', 'flow.image-to-video (4 s)', { image, prompt: 'The boat drifts slowly to the left, ripples spread.', duration: 4, resolution: '360p', aspectRatio: '9:16', outputCount: 1 });
    await add2('apiwrapper.qwen.image-to-video', 'qwen.image-to-video', { image, prompt: 'The boat drifts slowly to the left, ripples spread.' });
    await add2('apiwrapper.gemini.image-to-video', 'gemini.image-to-video', { image, prompt: 'The boat drifts slowly to the left, ripples spread.' });
  } else {
    console.log('  (no Flow image — image-to-video nodes skipped)');
  }


  const clip = artifactOf(by(flowVideo), 'video');
  const track = artifactOf(by(music), 'audio');
  if (clip && track) {
    await add2('ffmpeg', 'ffmpeg fitToAudio (clip looped to the track)', { operation: 'fitToAudio', files: [clip, track], filename: 'verify-fit', format: 'mp4' });
  } else {
    console.log('  (no clip + track pair — fitToAudio skipped)');
  }

  if (phase2.size > 0) all.push(...(await settle(phase2)));

  console.log('\n| Node | Result | Time | Account | Note |\n| --- | --- | --- | --- | --- |');
  for (const outcome of all) {
    console.log(`| ${outcome.label} | ${outcome.status}${outcome.attempts > 1 ? ` (${outcome.attempts} attempts)` : ''} | ${outcome.seconds} s | ${outcome.account ?? ''} | ${outcome.note.replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 200)} |`);
  }
  const failed = all.filter((outcome) => outcome.status !== 'COMPLETED');
  console.log(`\n${all.length - failed.length}/${all.length} completed.`);
  await prisma.$disconnect();
  process.exitCode = failed.length > 0 ? 1 : 0;
}

await main();
