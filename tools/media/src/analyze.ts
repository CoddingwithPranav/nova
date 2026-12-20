import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { MEDIA_ANALYZE_TOOL_ID, parseProbe, toolResult } from '@homelab/shared';
import { artifactIdOf, defineTool, fileReference, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { ffmpegPath } from './ffmpeg.js';
import { detectBeats, keepRanges, parseSceneCuts, parseSilences, pcmToFloat } from './analysis.js';

/**
 * Reads a clip for the editor (docs/editor.md): where it is silent, where
 * its shots change, where its beat falls, and how long it is. It changes no
 * file — it answers times, and the editor turns them into cuts, splits and
 * markers. A Job like any other, so a long song is analysed behind the
 * machine's capacity rather than inside the API.
 */

const OPERATIONS = ['silence', 'scenes', 'beats', 'probe'] as const;
const BEAT_RATE = 22050;
/** Decoded beats audio is capped: ten minutes of 16-bit mono at 22 kHz is ~26 MB. */
const BEAT_MAX_SECONDS = 600;

const inputSchema = z.object({
  file: fileReference({ kinds: ['VIDEO', 'AUDIO'], describe: 'The clip or track to read' }),
  operation: ui(z.enum(OPERATIONS).default('silence').describe('What to find'), {
    control: 'select',
    options: [
      { value: 'silence', label: 'Silences (and what to keep)' },
      { value: 'scenes', label: 'Shot changes' },
      { value: 'beats', label: 'Beats and tempo' },
      { value: 'probe', label: 'Length and streams' },
    ],
  }),
  thresholdDb: z.number().min(-90).max(-5).default(-35).describe('Silence: anything quieter than this counts as silent'),
  minSilenceSeconds: z.number().min(0.1).max(10).default(0.5).describe('Silence: the shortest pause worth cutting'),
  paddingSeconds: z.number().min(0).max(1).default(0.12).describe('Silence: air left either side of each cut'),
  sceneThreshold: z.number().min(0.05).max(0.95).default(0.3).describe('Scenes: how different two frames must be to count as a cut'),
});

const range = z.object({ start: z.number(), end: z.number() });
const outputSchema = z.object({
  operation: z.enum(OPERATIONS),
  durationSeconds: z.number().nullable(),
  silences: z.array(range).optional(),
  keep: z.array(range).optional(),
  cuts: z.array(z.number()).optional(),
  bpm: z.number().optional(),
  beats: z.array(z.number()).optional(),
  hasAudio: z.boolean(),
  hasVideo: z.boolean(),
});

async function ffmpeg(args: string[], ctx: ToolContext, capture: 'stdout' | 'stderr'): Promise<Buffer | string> {
  const { execa } = await import('execa');
  const result = await execa(await ffmpegPath(), args, {
    cancelSignal: ctx.signal,
    forceKillAfterDelay: 5000,
    timeout: 20 * 60_000,
    reject: false,
    encoding: capture === 'stdout' ? 'buffer' : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (capture === 'stdout') {
    if (result.exitCode !== 0) throw new Error(String(result.stderr).slice(-500) || `ffmpeg exited ${result.exitCode}`);
    return Buffer.from(result.stdout as unknown as Uint8Array);
  }
  return String(result.stderr);
}

export const mediaAnalyzeTool = defineTool({
  id: MEDIA_ANALYZE_TOOL_ID,
  name: 'Analyze Media',
  description: 'Finds the silences, shot changes or beats in a clip, for cutting. Changes no file.',
  version: '1.0.0',
  category: 'media',
  inputSchema,
  outputSchema,
  timeoutMs: 20 * 60_000,
  retry: { attempts: 2, backoffMs: 5_000 },
  idempotent: true,
  resources: { cpuCores: 1, memoryMb: 512 },
  healthCheck: async () => {
    const checkedAt = new Date().toISOString();
    try {
      await ffmpegPath();
      return { status: 'HEALTHY', checkedAt };
    } catch (error) {
      return { status: 'UNAVAILABLE', checkedAt, message: (error as Error).message };
    }
  },
  node: { icon: 'ScanSearch' },
  execute: async (raw, ctx: ToolContext) => {
    const input = inputSchema.parse(raw);
    const artifactId = artifactIdOf(input.file);
    if (!artifactId) throw new ToolPermanentError('Pick a file to analyse.');
    const dir = await mkdtemp(join(tmpdir(), 'media-analyze-'));
    try {
      const opened = await ctx.readArtifact(artifactId);
      const path = join(dir, 'source');
      await pipeline(opened.stream, createWriteStream(path));
      await ctx.reportProgress(15, 'Reading');
      const probe = parseProbe(String(await ffmpeg(['-hide_banner', '-nostdin', '-i', path], ctx, 'stderr')));
      const duration = probe.durationSeconds ?? 0;
      const base = { operation: input.operation, durationSeconds: probe.durationSeconds, hasAudio: probe.hasAudio, hasVideo: probe.hasVideo };

      if (input.operation === 'probe') return toolResult(base);

      if (input.operation === 'silence') {
        if (!probe.hasAudio) throw new ToolPermanentError('This file has no sound to find silences in.');
        const stderr = String(await ffmpeg(['-hide_banner', '-nostdin', '-i', path, '-vn', '-af', `silencedetect=noise=${input.thresholdDb}dB:d=${input.minSilenceSeconds}`, '-f', 'null', '-'], ctx, 'stderr'));
        const silences = parseSilences(stderr, duration);
        const keep = keepRanges(silences, duration, input.paddingSeconds);
        await ctx.reportProgress(100, `${silences.length} silences`);
        return toolResult({ ...base, silences, keep }, { metrics: { silences: silences.length } });
      }

      if (input.operation === 'scenes') {
        if (!probe.hasVideo) throw new ToolPermanentError('This file has no picture to find shot changes in.');
        const stderr = String(await ffmpeg(['-hide_banner', '-nostdin', '-i', path, '-an', '-vf', `select='gt(scene,${input.sceneThreshold})',showinfo`, '-f', 'null', '-'], ctx, 'stderr'));
        const cuts = parseSceneCuts(stderr).filter((t) => t > 0.2 && t < duration - 0.2);
        await ctx.reportProgress(100, `${cuts.length} shot changes`);
        return toolResult({ ...base, cuts }, { metrics: { cuts: cuts.length } });
      }

      if (!probe.hasAudio) throw new ToolPermanentError('This file has no sound to find a beat in.');
      const pcm = (await ffmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', path, '-t', String(BEAT_MAX_SECONDS), '-vn', '-ac', '1', '-ar', String(BEAT_RATE), '-f', 's16le', 'pipe:1'], ctx, 'stdout')) as Buffer;
      await ctx.reportProgress(60, 'Finding the beat');
      const { bpm, beats } = detectBeats(pcmToFloat(pcm), BEAT_RATE);
      await ctx.reportProgress(100, bpm ? `${bpm} BPM` : 'No steady beat');
      return toolResult({ ...base, bpm, beats }, { metrics: { bpm, beats: beats.length } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
});
