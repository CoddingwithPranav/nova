import { z } from 'zod';
import { artifactIdOf, defineTool, fileReference, type MemoryEntry, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';

/**
 * The daily songs, gathered until they make a mix (docs/remake-mix.md, A song
 * a day).
 *
 * The operator's call (2026-10-04): a remade song every day, each sent to the
 * phone on its own, and "when the 45 min long song is ready then combine all
 * of them". Each day's run hands this node its song; it remembers the song
 * through `ctx.memory` (ADR 0029) and answers with a **decision**, like
 * `series.collect`: `WAIT` until the songs since the last mix reach the
 * target, then `COMPILE` with all of them in order. The mix branch hangs off
 * an edge carrying `when: ['COMPILE']` (ADR 0019), so on every other day it
 * is SKIPPED and the run completes.
 *
 * A song's sound and its 10-second loop are **copied** into files marked
 * `kept` before they are remembered: a run's own files go to the Bin a day
 * after it completes (ADR 0027), and the mix is cut two weeks later. Only the
 * sound and the loop — the mix is the joined sound with one loop under it, so
 * forty-five minutes of 1080p is never re-encoded on a two-core server.
 *
 * The mix's marker is its own scope, because `append` keeps one entry per
 * scope per run and the run that compiles also brings a song. A marker from a
 * run that failed is not read back (`recent` skips failed runs), so a mix
 * that failed to build is simply built again by the next day's run.
 */

const PARTS = 'songs:mix';
const MIXED = 'songs:mix:compiled';

const inputSchema = z.object({
  audio: fileReference({ kinds: ['AUDIO'], label: 'Song', describe: "Today's song, mastered — bind the master's file." }),
  loop: fileReference({ kinds: ['VIDEO'], label: 'Loop', describe: "Today's 10-second picture loop — bind the particles node's file." }),
  title: z.string().trim().min(1).max(120).describe("Today's song's title."),
  theme: z.string().trim().max(400).default('').describe('What it is about, for the mix\'s post.'),
  seconds: z.number().min(0).max(3_600).nullable().default(null).describe("The song's length — bind the finished video's durationSeconds. Three minutes when unknown."),
  targetMinutes: z.number().min(1).max(180).default(45).describe('The mix is made once the songs since the last one reach this long.'),
});

const fileSchema = z.object({
  type: z.literal('file'),
  artifactId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
  previewable: z.boolean(),
});

const outputSchema = z.object({
  /** Routes the graph: an edge with `when: ['COMPILE']` is live only on the day the songs reach the target. */
  decision: z.enum(['COMPILE', 'WAIT']),
  reason: z.string(),
  /** Every song's sound, oldest first — bind into an ffmpeg concat and the chapters. Empty on WAIT. */
  audios: z.array(fileSchema),
  /** The loop under the whole mix: the first song's. Null on WAIT. */
  loop: fileSchema.nullable(),
  titles: z.array(z.string()),
  themes: z.array(z.string()),
  songs: z.number(),
  minutes: z.number(),
  /** Songs whose files were gone, by title — left out, never padded. */
  missing: z.array(z.string()),
});

export interface SongPart {
  title: string;
  theme: string;
  seconds: number;
  audio: string;
  loop: string;
  at: string;
}

const DEFAULT_SECONDS = 180;

/** The songs remembered since the last mix, oldest first. */
export function partsSince(parts: readonly MemoryEntry[], mixes: readonly MemoryEntry[]): SongPart[] {
  const last = mixes.reduce((latest, entry) => Math.max(latest, Date.parse(entry.createdAt) || 0), 0);
  return parts
    .filter((entry) => (Date.parse(entry.createdAt) || 0) > last)
    .map((entry) => ({
      title: String(entry.value['title'] ?? ''),
      theme: String(entry.value['theme'] ?? ''),
      seconds: Number(entry.value['seconds']) || DEFAULT_SECONDS,
      audio: String(entry.value['audio'] ?? ''),
      loop: String(entry.value['loop'] ?? ''),
      at: entry.createdAt,
    }))
    .filter((part) => part.audio && part.loop)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** COMPILE once the songs reach the target; WAIT, saying how far there is to go, otherwise. */
export function decide(parts: readonly SongPart[], targetMinutes: number): { decision: 'COMPILE' | 'WAIT'; minutes: number; reason: string } {
  const minutes = Math.round((parts.reduce((total, part) => total + part.seconds, 0) / 60) * 10) / 10;
  return minutes >= targetMinutes
    ? { decision: 'COMPILE', minutes, reason: '' }
    : { decision: 'WAIT', minutes, reason: `${parts.length} song${parts.length === 1 ? '' : 's'}, ${minutes} of ${targetMinutes} minutes — the mix is made at ${targetMinutes}.` };
}

/** A copy of a run's file, marked kept so the Bin never takes it before the mix. */
async function keep(ctx: ToolContext, reference: unknown, name: string): Promise<string> {
  const artifactId = artifactIdOf(reference);
  if (!artifactId) throw new Error(`${name} is not a file reference.`);
  const source = await ctx.readArtifact(artifactId);
  const saved = await ctx.saveArtifact(source.stream, {
    filename: source.filename,
    mimeType: source.mimeType,
    kind: source.mimeType.startsWith('video/') ? 'VIDEO' : 'AUDIO',
    metadata: { kept: true, keptAt: new Date().toISOString(), keptFor: 'songs:mix' },
  });
  return saved.id;
}

/** A remembered file, or null when the lab no longer has it. */
async function fileOf(ctx: ToolContext, artifactId: string): Promise<z.infer<typeof fileSchema> | null> {
  try {
    const opened = await ctx.readArtifact(artifactId);
    opened.stream.destroy();
    return { type: 'file', artifactId, filename: opened.filename, mimeType: opened.mimeType, size: opened.bytes, previewable: true };
  } catch {
    return null;
  }
}

async function collect(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(10, 'Keeping today\'s song for the mix');
  const today: Omit<SongPart, 'at'> = {
    title: input.title,
    theme: input.theme,
    seconds: input.seconds ?? DEFAULT_SECONDS,
    audio: await keep(ctx, input.audio, 'The song'),
    loop: await keep(ctx, input.loop, 'The loop'),
  };
  await ctx.memory.append(PARTS, { ...today });

  // `recent` never returns this run's own entry, so today's song is added by hand.
  const earlier = partsSince(await ctx.memory.recent(PARTS, 200), await ctx.memory.recent(MIXED, 5));
  const parts = [...earlier, { ...today, at: new Date().toISOString() }];
  const verdict = decide(parts, input.targetMinutes);
  if (verdict.decision === 'WAIT') {
    await ctx.reportProgress(100, verdict.reason);
    return toolResult(
      { decision: 'WAIT' as const, reason: verdict.reason, audios: [], loop: null, titles: [], themes: [], songs: parts.length, minutes: verdict.minutes, missing: [] },
      { metadata: { songs: parts.length, minutes: verdict.minutes } },
    );
  }

  await ctx.reportProgress(60, `${parts.length} songs, ${verdict.minutes} minutes — gathering the mix`);
  const found: Array<{ part: SongPart | Omit<SongPart, 'at'>; audio: z.infer<typeof fileSchema>; loop: z.infer<typeof fileSchema> | null }> = [];
  const missing: string[] = [];
  for (const part of parts) {
    const audio = await fileOf(ctx, part.audio);
    if (!audio) {
      missing.push(part.title);
      continue;
    }
    found.push({ part, audio, loop: await fileOf(ctx, part.loop) });
  }
  const loop = found.find((entry) => entry.loop)?.loop ?? null;
  const kept = found.map((entry) => entry.part);
  const after = decide(kept.map((part) => ({ ...part, at: '' })), input.targetMinutes);
  if (after.decision === 'WAIT' || !loop) {
    const reason = !loop ? 'No song\'s loop is left to put under the mix.' : `${missing.length} song${missing.length === 1 ? '' : 's'} gone (${missing.join(', ')}); ${after.reason}`;
    await ctx.reportProgress(100, reason);
    return toolResult(
      { decision: 'WAIT' as const, reason, audios: [], loop: null, titles: [], themes: [], songs: kept.length, minutes: after.minutes, missing },
      { metadata: { songs: kept.length, minutes: after.minutes, missing: missing.length } },
    );
  }

  await ctx.memory.append(MIXED, { songs: kept.length, minutes: after.minutes, titles: kept.map((part) => part.title) });
  await ctx.reportProgress(100, `Mixing ${kept.length} songs, ${after.minutes} minutes`);
  return toolResult(
    {
      decision: 'COMPILE' as const,
      reason: '',
      audios: found.map((entry) => entry.audio),
      loop,
      titles: kept.map((part) => part.title),
      themes: kept.map((part) => part.theme),
      songs: kept.length,
      minutes: Math.round(after.minutes),
      missing,
    },
    { metadata: { songs: kept.length, minutes: after.minutes, missing: missing.length } },
  );
}

export const songsCollectTool = defineTool({
  id: 'songs.collect',
  name: 'Gather the daily songs into a mix',
  version: '1.0.0',
  description:
    "Keeps today's song for the mix and answers COMPILE once the songs since the last mix reach the target length (45 minutes), with every song's sound in order; WAIT otherwise. Route the mix on `decision`.",
  category: 'media',
  inputSchema,
  outputSchema,
  timeoutMs: 5 * 60_000,
  retry: { attempts: 2, backoffMs: 10_000 },
  idempotent: true,
  node: { icon: 'ListMusic' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => collect(input, ctx),
});
