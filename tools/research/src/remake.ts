import { z } from 'zod';
import { defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { CONTENT_SAFETY_RULES, REMAKE_SONGS, toolResult, uploadKitSchema, type UploadKit } from '@homelab/shared';
import { antigravityCredentialField, askAntigravity, extractJsonBy } from '@homelab/antigravity';

/**
 * The post for a remake mix (docs/remake-mix.md): one title, description,
 * tags and thumbnail words for about forty minutes of original songs, written
 * from the **new** songs' titles and themes — `music.inspire` has already
 * stripped every original song's and artist's name, and nothing here puts one
 * back. The chapters are added afterwards from the real track lengths.
 *
 * A post is never worth failing a forty-minute run over: when the model's
 * answer is unusable, a plain post is written by code instead.
 */

const inputSchema = z.object({
  titles: z.array(z.string().trim().min(1).max(120)).min(1).max(30).describe("The new songs' titles, in play order."),
  themes: z.array(z.string().trim().max(400)).max(30).default([]).describe('What each new song is about, in the same order.'),
  language: z.string().trim().max(40).default('Hindi').describe('The language the songs are sung in.'),
  minutes: z.number().int().min(1).max(180).default(40).describe('About how long the mix runs.'),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  title: z.string(),
  thumbnailText: z.string(),
  kit: uploadKitSchema.describe('The post, before chapters — bind it into the chapter node.'),
});

const postShape = z.object({
  title: z.string().trim().min(10).max(100),
  description: z.string().trim().min(40).max(3000),
  tags: z.array(z.string().trim().min(2).max(40)).min(3).max(15),
  thumbnailText: z.string().trim().min(2).max(40),
});
type Post = z.infer<typeof postShape>;

export const remakeSystem = [
  'You write YouTube posts for a music channel of original AI-made songs. Warm, specific, never clickbait, no emoji spam. Never name another artist, song, film or brand, and never claim a song is a cover or by anyone real. Answer with one JSON object and nothing else.',
  CONTENT_SAFETY_RULES,
].join('\n');

export function remakePrompt(input: Pick<z.infer<typeof inputSchema>, 'titles' | 'themes' | 'language' | 'minutes'>): string {
  // One song: the daily song (docs/remake-mix.md, A song a day), posted on its own.
  if (input.titles.length === 1) {
    return [
      `One original ${input.language} song: ${input.titles[0]}${input.themes[0] ? ` — ${input.themes[0]}` : ''}.`,
      '',
      `- "title": under 90 characters — the song's title, then "| Original ${input.language} Song".`,
      '- "description": three warm sentences about what the song is about and how it feels.',
      '- "tags": 8–12 phrases listeners search for.',
      '- "thumbnailText": two to four words, the mood.',
      'Answer as {"title": string, "description": string, "tags": [string], "thumbnailText": string}.',
    ].join('\n');
  }
  const songs = input.titles.map((title, index) => `${index + 1}. ${title}${input.themes[index] ? ` — ${input.themes[index]}` : ''}`).join('\n');
  return [
    `A ${input.minutes}-minute mix of ${input.titles.length} original ${input.language} songs, in this order:`,
    songs,
    '',
    `- "title": under 90 characters, names the mood of the mix and says "${input.minutes} min", e.g. "Late-Night ${input.language} Love Songs — ${input.titles.length} Original Songs (${input.minutes} min)".`,
    '- "description": three warm sentences about the journey of the mix; no tracklist (it is added from the real lengths).',
    '- "tags": 8–12 phrases listeners search for.',
    '- "thumbnailText": two to four words, the mood.',
    'Answer as {"title": string, "description": string, "tags": [string], "thumbnailText": string}.',
  ].join('\n');
}

/** The post a mix gets when the model's answer cannot be used. */
export function plainPost(input: Pick<z.infer<typeof inputSchema>, 'titles' | 'language' | 'minutes'>): Post {
  if (input.titles.length === 1) {
    return {
      title: `${input.titles[0]} | Original ${input.language} Song`.slice(0, 100),
      description: `${input.titles[0]} — a new original ${input.language} song, written and made for this channel.`,
      tags: [`${input.language.toLowerCase()} song`, 'original song', 'new song', `${input.language.toLowerCase()} music`],
      thumbnailText: input.titles[0]!.split(/\s+/).slice(0, 3).join(' '),
    };
  }
  return {
    title: `${input.titles.length} Original ${input.language} Songs — ${input.minutes} min Mix`,
    description: `${input.titles.length} original ${input.language} songs, one after another, for about ${input.minutes} minutes. Each one is a new song with its own story.`,
    tags: [`${input.language.toLowerCase()} songs`, 'original songs', 'music mix', 'new songs', `${input.minutes} minute mix`],
    thumbnailText: `${input.language} songs`,
  };
}

export function remakeKit(post: Post): UploadKit {
  return [
    {
      platform: 'youtube',
      title: post.title,
      description: `${post.description}\n\nEvery song here is original — new words and new music, written for this channel. Music and visuals made with AI.`,
      tags: post.tags,
      settings: { Format: 'Video (16:9)', Audience: 'Not made for kids', 'Altered content': 'Yes — AI-generated music and visuals', Category: 'Music' },
    },
  ];
}

async function write(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(10, 'Writing the post');
  let post: Post | null = null;
  try {
    const answer = await askAntigravity(ctx, { system: remakeSystem, prompt: remakePrompt(input), model: input.model, credentialId: input.credentialId });
    const parsed = postShape.safeParse(extractJsonBy(answer.text, ['title', 'description', 'tags']));
    if (parsed.success) post = parsed.data;
    else ctx.logger.warn(`Post unusable (${parsed.error.issues.slice(0, 3).map((issue) => issue.path.join('.')).join(', ')}); writing a plain one`);
  } catch (cause) {
    ctx.logger.warn(`Post not written (${(cause as Error).message}); writing a plain one`);
  }
  const used = post ?? plainPost(input);
  await ctx.reportProgress(100, used.title);
  return toolResult({ title: used.title, thumbnailText: used.thumbnailText, kit: remakeKit(used) }, { metadata: { plain: post === null } });
}

export const remakePostTool = defineTool({
  id: 'remake.post',
  name: 'Write a song mix post',
  version: '1.0.0',
  description: `The title, description, tags and thumbnail words for a mix of original songs (about ${REMAKE_SONGS} songs, forty minutes), from the new songs' own titles and themes — a plain post when the model's answer is unusable.`,
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 4 * 60_000,
  retry: { attempts: 2, backoffMs: 10_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'FileText', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => write(input, ctx),
});
