import { z } from 'zod';
import { defineTool, fileReference, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { artifactAsDataUri } from '@homelab/gateway-providers';
import { antigravityCredentialField } from '@homelab/antigravity';
import { reasonAboutGrowth } from './reasoning.js';

/**
 * The first stage of rating a video, cheap and fast: Gemini looks at the
 * thumbnail (or any representative still) and the title/caption, and writes
 * a plain-language description — what's in frame, the visual style, whether
 * the title and the image actually match, anything that reads as generic or
 * low-effort. `insights.rate-video` reads this text rather than the image
 * again, so the claude-code sandbox gets a second opinion already pointed at
 * what to look for, not a blank slate.
 *
 * A separate node, not a step inside `rate-video`, for the reason given in
 * `docs/adr/0032` for Antigravity generally and restated in the research for
 * this plan: a tool declares one resource pool for its run. This one is
 * `antigravity`; `rate-video`'s is `claude-code`. Chaining two nodes is how
 * one piece of work uses two pools without either lying about which one it
 * is reserving.
 */

const inputSchema = z.object({
  thumbnail: fileReference({ kinds: ['IMAGE'], label: 'Thumbnail or still' }).describe(
    "The video's thumbnail, or any single representative frame.",
  ),
  title: z.string().max(200).describe('The video or draft title.'),
  caption: z.string().max(2000).optional().describe('The caption or description text, if there is one yet.'),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), {
    control: 'searchable-select',
    optionsSource: 'antigravity-models',
  }),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  description: z.string(),
  account: z.string().nullable(),
});

function describePrompt(input: { title: string; caption: string }): string {
  return [
    "Look at this image — a short video's thumbnail or opening frame — alongside its title and caption.",
    `Title: "${input.title}"`,
    input.caption ? `Caption: "${input.caption}"` : 'No caption yet.',
    '',
    'Describe, in plain sentences (no JSON, no markdown):',
    '- What is actually in the frame: subject, setting, composition.',
    '- The visual style and apparent production quality (polished, amateur, obviously AI-generated, stock-footage-like, etc.) — say plainly if it looks generic or low-effort.',
    '- Whether the title and the image actually match, or whether the image undersells or oversells what the title promises.',
    '- What a viewer would feel scrolling past it in under a second: curious, confused, indifferent.',
    'Four to eight sentences. Be specific and critical — this is read by someone deciding whether to post, not someone being reassured.',
  ].join('\n');
}

async function describe(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(10, 'Reading the thumbnail');
  const artifactId = requireArtifact(input.thumbnail);
  const dataUri = await artifactAsDataUri(ctx, artifactId);

  await ctx.reportProgress(40, 'Describing it');
  const result = await reasonAboutGrowth(ctx, {
    prompt: describePrompt({ title: input.title, caption: input.caption ?? '' }),
    model: input.model,
    credentialId: input.credentialId,
    webSearch: false,
    images: [dataUri],
  });

  await ctx.reportProgress(100, 'Ready');
  return toolResult({ description: result.text.trim().slice(0, 4000), account: result.accountId });
}

function requireArtifact(value: unknown): string {
  const id =
    typeof value === 'string'
      ? value
      : ((value as Record<string, unknown> | null)?.['artifactId'] ?? (value as Record<string, unknown> | null)?.['id']);
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error('The thumbnail input is not a file reference.');
  }
  return id;
}

export const insightsDescribeVideoTool = defineTool({
  id: 'insights.describe-video',
  name: 'Describe a Video',
  version: '1.0.0',
  description:
    "Asks Gemini to look at a video's thumbnail or a representative still and describe it plainly — content, visual quality, whether the title matches, what a viewer would feel scrolling past it. Feeds `insights.rate-video`'s second opinion.",
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 3 * 60_000,
  retry: { attempts: 2, backoffMs: 15_000 },
  idempotent: false,
  resources: { pool: 'antigravity' },
  node: { icon: 'Eye', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => describe(input, ctx),
});
