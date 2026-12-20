import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineTool, fileReferenceList, ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { chapterLines, LOFI_CROSSFADE_SECONDS, normaliseUploadKit, toolResult, uploadKitSchema, withChapters } from '@homelab/shared';
import { downloadInputs, probeDuration } from './ffmpeg.js';

/**
 * Chapters for a mix, from what was actually generated (docs/lofi.md).
 *
 * A music model decides each track's length, so chapter stamps cannot be
 * written in advance: this reads every track's real duration, takes off the
 * crossfades the join will overlap, and writes "00:00 Title" lines into the
 * YouTube entry of the upload kit — the same lines the description shows as
 * chapters in the player.
 */

const inputSchema = z.object({
  files: fileReferenceList({ kinds: ['AUDIO'], label: 'Tracks', describe: 'The tracks, in the order they play.', min: 1, max: 30 }),
  titles: z.array(z.string().trim().min(1).max(100)).min(1).max(30).describe('One title per track, in the same order.'),
  crossfadeSeconds: z.number().min(0).max(30).default(LOFI_CROSSFADE_SECONDS).describe('How much each join overlaps — the same as the crossfade node.'),
  kit: uploadKitSchema.optional().describe('The post to add the chapters to; its YouTube description gains them.'),
});

const outputSchema = z.object({
  chapters: z.string().describe('"00:00 Title" lines, one per track.'),
  totalSeconds: z.number(),
  kit: uploadKitSchema.describe('The post with the chapters in its YouTube description — bind it to the review.'),
});

async function chapter(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  if (input.titles.length !== input.files.length) {
    throw new ToolPermanentError(`${input.files.length} tracks but ${input.titles.length} titles.`, undefined, {
      remediation: 'Bind one title per track, in the same order.',
    });
  }
  const workspace = await mkdtemp(join(tmpdir(), 'homelab-chapters-'));
  try {
    const files = await downloadInputs(input.files, workspace, ctx);
    const tracks: Array<{ title: string; seconds: number }> = [];
    for (const [index, file] of files.entries()) {
      const seconds = await probeDuration(file.path, ctx);
      if (seconds === null || seconds <= 0) {
        throw new ToolPermanentError(`Track ${index + 1} has no readable length.`, undefined, { remediation: 'Check that the track generated an audio file.' });
      }
      tracks.push({ title: input.titles[index]!, seconds });
    }
    const lines = chapterLines(tracks, input.crossfadeSeconds);
    const totalSeconds = tracks.reduce((sum, track) => sum + track.seconds, 0) - input.crossfadeSeconds * (tracks.length - 1);
    const chapters = lines.join('\n');
    await ctx.reportProgress(100, `${tracks.length} chapters, ${Math.round(totalSeconds / 60)} min`);
    const kit = withRealLength(withChapters(normaliseUploadKit(input.kit ?? []), chapters, 'Tracklist'), totalSeconds);
    return toolResult({ chapters, totalSeconds, kit }, { metrics: { tracks: tracks.length, seconds: Math.round(totalSeconds) } });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

export const mediaChaptersTool = defineTool({
  id: 'media.chapters',
  name: 'Chapters from tracks',
  version: '1.0.0',
  description: "Reads each track's real length and writes YouTube chapter lines — the crossfades taken off — into the post's description.",
  category: 'media',
  inputSchema,
  outputSchema,
  timeoutMs: 5 * 60_000,
  retry: { attempts: 2, backoffMs: 5_000 },
  idempotent: true,
  node: { icon: 'ListOrdered' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => chapter(input, ctx),
});

/**
 * The plan names a length — "(21 min)" — before a single track exists; the
 * tracks then decide it (a 19-minute mix went out titled 21, nova
 * 2026-10-03). Here the lengths are known, so the title says what is true.
 */
export function withRealLength<T extends { title?: string | undefined }>(kit: T[], seconds: number): T[] {
  const minutes = Math.round(seconds / 60);
  return kit.map((entry) => (entry.title ? { ...entry, title: entry.title.replace(/\((\d+)\s*min\)/i, `(${minutes} min)`) } : entry));
}
