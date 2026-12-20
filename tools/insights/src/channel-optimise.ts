import { z } from 'zod';
import { credential, defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { antigravityCredentialField, extractJsonBy } from '@homelab/antigravity';
import { scorePosts } from './score.js';
import { reasonAboutGrowth } from './reasoning.js';

/**
 * Proposes changes to a YouTube channel's own profile — never applies
 * anything itself (ADR-style separation kept deliberately strict here): a
 * workflow binds `proposal.description` into `apiwrapper.youtube.channel`'s
 * `update` operation and `proposal.retitle` into `apiwrapper.youtube.edit`,
 * each behind its own approval gate (ADR 0016) — a model's words never reach
 * the real, public channel without a yes, description included; "safe"
 * here means *reversible*, not *unreviewed*.
 *
 * The output schema has no `name`/`handle` fields at all — there is nothing
 * for a workflow to bind even if a future prompt change asked the model for
 * one, which is the actual enforcement of "never rename a channel without
 * asking," not just an instruction in the prompt text.
 */

const inputSchema = z.object({
  channelCredentialId: credential('youtube-studio', { label: 'YouTube channel' }),
  currentDescription: z.string().max(1000).optional().describe("The channel's current description — bind apiwrapper.youtube.channel's settings.description."),
  currentTags: z.string().max(500).optional().describe('Current channel keywords, comma-separated. The gateway does not read these back today, so this is usually left empty.'),
  currentPlaylists: z
    .array(z.object({ title: z.string().optional() }).passthrough())
    .optional()
    .describe("The channel's current playlists — bind apiwrapper.youtube.channel's settings.playlists directly."),
  lookbackDays: z.number().int().min(7).max(180).default(30),
  cooldownDays: z.number().int().min(1).max(30).default(7).describe('Skip proposing again within this many days of the last proposal.'),
  minAgeHours: z.number().int().min(1).max(168).default(48).describe('Only consider retitling a video at least this old.'),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const retitleSchema = z.object({ videoId: z.string(), currentTitle: z.string(), proposedTitle: z.string(), reason: z.string() });

const outputSchema = z.object({
  cooldownActive: z.boolean(),
  proposal: z
    .object({
      description: z.string().nullable(),
      tags: z.string().nullable(),
      playlists: z.string().nullable(),
      retitle: z.array(retitleSchema),
    })
    .nullable(),
  judged: z.number(),
  source: z.enum(['model', 'rules', 'none']),
});

function proposalPrompt(options: {
  description: string;
  tags: string;
  playlists: string;
  losers: Array<{ title: string; vsMedian: number }>;
}): string {
  return [
    "You are optimising a YouTube channel's own profile to earn more reach — never its identity.",
    `Current description: "${options.description || '(empty)'}"`,
    `Current channel keywords: "${options.tags || '(empty)'}"`,
    `Current playlists: ${options.playlists || '(none)'}`,
    options.losers.length
      ? `Videos doing well below the channel's own median (candidates to retitle, not to re-shoot):\n${options.losers.map((l) => `- "${l.title}" at ${l.vsMedian}× median`).join('\n')}`
      : 'No video is currently a clear loser.',
    '',
    'Reply with ONLY a JSON object, no prose, no markdown fence, with these keys:',
    '"description" — an improved channel description (or null to leave it), under 1000 characters, describing what the channel actually makes, with searchable terms a viewer would type.',
    '"tags" — improved comma-separated channel keywords (or null to leave them), under 500 characters.',
    '"playlists" — comma-separated playlist names worth having (or null to leave them), under 500 characters.',
    '"retitle" — an array of {title, proposedTitle, reason}, matching only titles from the list above, proposing a sharper, more specific title for each — omit any you would not change. Never invent a video not in the list.',
    'Never propose a channel name or handle change — there is nowhere in this reply for one; do not put identity changes in "description".',
  ].join('\n');
}

interface ParsedProposal {
  description: string | null;
  tags: string | null;
  playlists: string | null;
  retitle: Array<{ title: string; proposedTitle: string; reason: string }>;
}

export function parseChannelProposal(reply: string): ParsedProposal | null {
  const json = extractJsonBy(reply, ['description', 'tags', 'playlists', 'retitle']);
  if (!json) return null;
  const str = (value: unknown) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null);
  const retitle = Array.isArray(json['retitle'])
    ? json['retitle']
        .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
        .map((entry) => ({
          title: str(entry['title']) ?? '',
          proposedTitle: str(entry['proposedTitle']) ?? '',
          reason: str(entry['reason']) ?? '',
        }))
        .filter((entry) => entry.title && entry.proposedTitle)
    : [];
  return {
    description: str(json['description'])?.slice(0, 1000) ?? null,
    tags: str(json['tags'])?.slice(0, 500) ?? null,
    playlists: str(json['playlists'])?.slice(0, 500) ?? null,
    retitle,
  };
}

async function optimise(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const now = new Date();
  const scope = `channel-optimise:${input.channelCredentialId}`;
  const recent = await ctx.memory.recent(scope, 1);
  const last = recent[0];
  const cooldownMs = input.cooldownDays * 24 * 3_600_000;
  if (last && now.getTime() - new Date(last.createdAt).getTime() < cooldownMs) {
    await ctx.reportProgress(100, 'Within cooldown — nothing proposed');
    return toolResult({ cooldownActive: true, proposal: null, judged: 0, source: 'none' as const });
  }

  await ctx.reportProgress(10, 'Reading how this channel is doing');
  const posts = await ctx.performance.posts({ credentialIds: [input.channelCredentialId], sinceDays: input.lookbackDays, limit: 100 });
  const board = scorePosts(posts, { now, minAgeHours: input.minAgeHours });

  await ctx.reportProgress(40, 'Asking what would earn more reach');
  let parsed: ParsedProposal | null = null;
  let source: 'model' | 'rules' | 'none' = 'rules';
  try {
    const result = await reasonAboutGrowth(ctx, {
      prompt: proposalPrompt({
        description: input.currentDescription ?? '',
        tags: input.currentTags ?? '',
        playlists: (input.currentPlaylists ?? []).map((p) => p.title).filter((title): title is string => Boolean(title)).join(', '),
        losers: board.losers.map((post) => ({ title: post.title, vsMedian: post.vsMedian })),
      }),
      model: input.model,
      credentialId: input.credentialId,
    });
    parsed = parseChannelProposal(result.text);
    if (parsed) source = 'model';
  } catch (cause) {
    ctx.logger.warn(`Could not ask the model for a channel proposal (${(cause as Error).message})`);
  }

  // Loser titles the model did not name, matched back to real video ids —
  // the model only ever sees titles, never ids, so a hallucinated title
  // simply matches nothing and is dropped here, not applied anywhere.
  const loserExternalIds = new Set(board.losers.map((post) => post.postId));
  const externalIdByPostId = new Map(posts.map((post) => [post.postId, post.externalId]));
  const titleByPostId = new Map(board.losers.map((post) => [post.postId, post.title]));
  const byTitle = new Map(
    [...loserExternalIds].map((postId) => [titleByPostId.get(postId) ?? '', externalIdByPostId.get(postId) ?? '']),
  );
  const retitle = (parsed?.retitle ?? [])
    .map((entry) => {
      const videoId = byTitle.get(entry.title);
      return videoId ? { videoId, currentTitle: entry.title, proposedTitle: entry.proposedTitle, reason: entry.reason } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const proposal = parsed ? { description: parsed.description, tags: parsed.tags, playlists: parsed.playlists, retitle } : null;

  await ctx.memory.append(scope, { proposal: proposal as unknown as Record<string, unknown>, judged: board.posts.length, source });
  await ctx.reportProgress(100, 'Ready');
  return toolResult({ cooldownActive: false, proposal, judged: board.posts.length, source });
}

export const insightsOptimiseChannelTool = defineTool({
  id: 'insights.optimise-channel',
  name: 'Optimise Channel',
  version: '1.0.0',
  description:
    "Reads a YouTube channel's own results and proposes a better description, tags and playlists, plus retitles for videos doing worst against the channel's own median. Only proposes — a workflow applies the safe fields and gates any retitle on approval. Never proposes a name or handle change.",
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 6 * 60_000,
  retry: { attempts: 2, backoffMs: 15_000 },
  idempotent: false,
  resources: { pool: 'antigravity' },
  node: { icon: 'Settings2', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => optimise(input, ctx),
});
