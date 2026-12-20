import { z } from 'zod';
import { credential, defineTool, ui, type PostPerformance, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';

/**
 * The parts of an arc, gathered from what the lab has published, so the run
 * that publishes the last part can join them into one film (docs/adr/0036).
 *
 * The parts were published by four different runs, and a tool reads the lab's
 * own history through `ctx.performance` alone (ADR 0031) — read-only, each
 * live post with the idea that made it. This node asks for the series' posts,
 * keeps the ones in this episode's arc, and answers with a **decision**:
 * `COMPILE` when this is the arc's last part and every part is there,
 * `WAIT` otherwise. The template's compile-and-publish branch hangs off an
 * edge carrying `when: ['COMPILE']`, so on every other run the branch is
 * SKIPPED and the run completes — one workflow, no second schedule to keep in
 * step with the first (ADR 0019 routes the graph on a decision; this is the
 * second tool to make one).
 *
 * Never a failure. A missing part is a fact about history — a part whose run
 * failed, a post the operator hid — not an error in this run, and failing
 * here would fail a run whose own short has already gone out.
 */

const PLATFORMS = ['youtube', 'instagram', 'facebook', 'tiktok'] as const;

const inputSchema = z.object({
  series: ui(
    z.string().trim().min(1).max(80).describe('The series whose parts to gather — the idea node\'s Series name.'),
    { placeholder: 'Sabzi Squad' },
  ),
  arcLength: ui(
    z.number().int().min(2).max(6).default(4).describe('How many parts make one story. The idea node\'s arc length.'),
    { control: 'select' },
  ),
  episode: z
    .number()
    .int()
    .min(1)
    .describe('This run\'s episode number — bind the idea node\'s `episode`. Decides which arc is looked at and whether this is its last part.'),
  platform: ui(
    z.enum(PLATFORMS).default('youtube').describe('Which platform\'s posts count as the parts. The compilation goes to the same one.'),
    { control: 'select' },
  ),
  credentialId: credential('google-youtube', { optional: true, label: 'Channel' }).describe(
    'Only parts published on this channel. Empty: any account on the platform.',
  ),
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
  /** Routes the graph: an edge with `when: ['COMPILE']` is live only on the run that publishes the arc's last part. */
  decision: z.enum(['COMPILE', 'WAIT']),
  /** Why it waited, in a sentence; empty on COMPILE. */
  reason: z.string(),
  /** The parts' videos in part order — bind into an ffmpeg node's `files`. Empty on WAIT. */
  files: z.array(fileSchema),
  /** The first part's thumbnail, for the compilation's upload. */
  thumbnail: fileSchema.nullable(),
  title: z.string(),
  description: z.string(),
  tags: z.string(),
  arc: z.number(),
  arcLength: z.number(),
  found: z.number(),
  /** Part numbers (1-based within the arc) with no usable post. */
  missing: z.array(z.number()),
  /** The parts' YouTube links, in order, for whoever wants them. */
  parts: z.array(z.object({ part: z.number(), episode: z.number(), title: z.string(), url: z.string().nullable() })),
});

type Output = z.infer<typeof outputSchema>;

/** What the compilation's video is called: the arc's name when a part recorded one, a plain label when none did. */
export function compilationTitle(series: string, arc: number, arcTitle: string | null): string {
  return arcTitle ? `${arcTitle} — ${series}, the full story` : `${series} — story ${arc}, the full story`;
}

/** The parts, in order, with a link each — a viewer who liked the film can find the shorts. */
export function compilationDescription(parts: { part: number; title: string; url: string | null }[], series: string): string {
  const lines = parts.map((part) => [`Part ${part.part}: ${part.title}`, part.url].filter(Boolean).join('\n'));
  return [`Every part of this ${series} story, back to back.`, '', ...lines, '', 'Made with AI.'].join('\n');
}

/**
 * A part's file, or why it cannot be used.
 *
 * `archived` is worth telling apart from `gone`: the bytes are safe in the
 * archive tier and the fix is a setting, where a deleted file's fix is
 * re-running the episode. A published post's own files are archived to Drive
 * after `Settings → Storage → archive after` days, and the worker holds no
 * Drive credential on purpose (`docs/storage.md`) — so an arc that takes
 * longer than that to publish cannot be cut together unless the setting is
 * raised above the arc's span.
 */
async function fileOf(ctx: ToolContext, artifactId: string): Promise<{ file: Output['files'][number] } | { missing: 'archived' | 'gone' }> {
  try {
    const opened = await ctx.readArtifact(artifactId);
    opened.stream.destroy();
    return { file: { type: 'file', artifactId, filename: opened.filename, mimeType: opened.mimeType, size: opened.bytes, previewable: true } };
  } catch (cause) {
    return { missing: /archived/i.test((cause as Error).message) ? 'archived' : 'gone' };
  }
}

async function collect(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const arc = Math.ceil(input.episode / input.arcLength);
  const position = ((input.episode - 1) % input.arcLength) + 1;
  const firstEpisode = (arc - 1) * input.arcLength + 1;
  const partOf = (episode: number) => episode - firstEpisode + 1;

  const wait = (reason: string, facts: Partial<Output> = {}) =>
    toolResult(
      {
        decision: 'WAIT' as const,
        reason,
        files: [],
        thumbnail: null,
        title: '',
        description: '',
        tags: '',
        arc,
        arcLength: input.arcLength,
        found: 0,
        missing: [],
        parts: [],
        ...facts,
      },
      { metadata: { series: input.series, arc, position, episode: input.episode } },
    );

  if (position !== input.arcLength) {
    ctx.logger.info(`Episode ${input.episode} is part ${position} of ${input.arcLength} of arc ${arc}; nothing to compile yet`);
    return wait(`Episode ${input.episode} is part ${position} of ${input.arcLength} of story ${arc}; the film is cut after part ${input.arcLength}.`);
  }

  // Every post of the series on this platform, a year back: an arc that
  // paused for a month is still an arc. Newest first, as the reader answers.
  const posts = await ctx.performance.posts({
    series: input.series,
    platforms: [input.platform.toUpperCase()],
    ...(input.credentialId ? { credentialIds: [input.credentialId] } : {}),
    sinceDays: 365,
    limit: 200,
  });

  // One post per episode of this arc — the newest, when a part was published
  // twice (a retry after the first upload was taken down, say).
  const byEpisode = new Map<number, PostPerformance>();
  for (const post of posts) {
    const episode = post.idea?.episode ?? null;
    if (episode === null || episode < firstEpisode || episode >= firstEpisode + input.arcLength) continue;
    const held = byEpisode.get(episode);
    if (!held || held.publishedAt < post.publishedAt) byEpisode.set(episode, post);
  }

  const missing: number[] = [];
  const unpublished: number[] = [];
  const archived: number[] = [];
  const deleted: number[] = [];
  const files: Output['files'] = [];
  const parts: Output['parts'] = [];
  let arcTitle: string | null = null;
  let thumbnail: Output['thumbnail'] = null;
  for (let episode = firstEpisode; episode < firstEpisode + input.arcLength; episode += 1) {
    const post = byEpisode.get(episode);
    const part = partOf(episode);
    if (!post) {
      missing.push(part);
      unpublished.push(part);
      continue;
    }
    const found = post.videoArtifactId ? await fileOf(ctx, post.videoArtifactId) : { missing: 'gone' as const };
    if ('missing' in found) {
      ctx.logger.warn(`Part ${part} (episode ${episode}, post ${post.postId}) has no usable video file: ${found.missing}`);
      missing.push(part);
      (found.missing === 'archived' ? archived : deleted).push(part);
      continue;
    }
    files.push(found.file);
    parts.push({ part, episode, title: post.idea?.title ?? post.title, url: post.url });
    arcTitle ??= post.idea?.arcTitle ?? null;
    if (part === 1 && post.thumbnailArtifactId) {
      const poster = await fileOf(ctx, post.thumbnailArtifactId);
      if ('file' in poster) thumbnail = poster.file;
    }
  }

  if (missing.length > 0) {
    const reason =
      archived.length > 0
        ? `Part ${archived.join(', ')} of story ${arc} has been archived to the cold tier, which a tool cannot read. Raise Settings → Storage → "archive after" above the days this series takes to publish an arc, and re-run this node.`
        : deleted.length > 0
          ? `The file of part ${deleted.join(', ')} of story ${arc} is no longer in storage, so it cannot be cut together.`
          : `Part ${unpublished.join(', ')} of story ${arc} has no published post yet.`;
    ctx.logger.warn(reason);
    return wait(reason, { found: files.length, missing, parts });
  }

  await ctx.reportProgress(100, `Every part of story ${arc} is published`);
  return toolResult(
    {
      decision: 'COMPILE' as const,
      reason: '',
      files,
      thumbnail,
      title: compilationTitle(input.series, arc, arcTitle),
      description: compilationDescription(parts, input.series),
      tags: [input.series, 'full story', 'compilation', ...(arcTitle ? [arcTitle] : [])].join(', '),
      arc,
      arcLength: input.arcLength,
      found: files.length,
      missing,
      parts,
    },
    { metadata: { series: input.series, arc, episodes: parts.map((part) => part.episode), arcTitle } },
  );
}

export const collectTool = defineTool({
  id: 'series.collect',
  name: 'Collect the parts of a story',
  version: '1.0.0',
  description:
    "Gathers the published parts of a series' current story from the lab's own history and decides whether they are all there — COMPILE on the run that publishes the last part, WAIT otherwise — with the videos in order for the compilation.",
  category: 'utility',
  inputSchema,
  outputSchema,
  timeoutMs: 60_000,
  retry: { attempts: 2, backoffMs: 5_000 },
  // Reads and decides; nothing is spent, nothing is changed.
  idempotent: true,
  node: { icon: 'Layers' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => collect(input, ctx),
});
