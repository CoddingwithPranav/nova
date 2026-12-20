import { z } from 'zod';
import { defineTool, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import { contentSafetyRules, TOPIC_ORIGINALITY, toolResult } from '@homelab/shared';
import { antigravityCredentialField, askAntigravity, extractJsonFrom } from '@homelab/antigravity';

/**
 * Fresh ideas for one topic, researched on its cadence and kept for a person to read
 * (docs/growth-loop.md, "Trending ideas").
 *
 * Not the idea node. That one invents *the* episode a run is about to make;
 * this one asks Antigravity — web search on, so it has read this week first —
 * for a list of concepts an operator can browse on the Overview page, save
 * the ones worth making, and dismiss the rest. Nothing downstream binds to it
 * yet; the worker's sweep runs it per topic on its cadence and records its list
 * (`ideas-ingest.ts`), the way the earnings pass records revenue.
 */

const inputSchema = z.object({
  nicheKey: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe('The topic\'s key on the Ideas page, which the stored ideas are filed under.'),
  niche: ui(
    z
      .string()
      .min(3)
      .max(500)
      .describe('What to research, in a line or two — any subject: "new AI tools small businesses can use", "cute miniature character with oversized food, for Reels".'),
    { control: 'textarea' },
  ),
  direction: ui(
    z
      .string()
      .max(6000)
      .optional()
      .describe('An optional standing brief every idea follows.'),
    { control: 'textarea' },
  ),
  count: z.number().int().min(3).max(20).default(10).describe('How many concepts to bring back.'),
  region: z.string().length(2).default('IN').describe('ISO country code the research is scoped to.'),
  language: z.string().max(40).default('English').describe('The language the titles and hooks are written in.'),
  avoid: ui(
    z.string().max(2000).optional().describe('Concepts already made or already saved — titles, one per line — so today\'s list is new.'),
    { control: 'textarea' },
  ),
  examples: ui(
    z
      .string()
      .max(3000)
      .optional()
      .describe('Example ideas to follow — "Title — prompt", one per line. The new concepts match their kind, tone and format without repeating them.'),
    { control: 'textarea' },
  ),
  originality: z.enum(TOPIC_ORIGINALITY).optional().describe('fan-art: the topic may name existing characters. Original when unset.'),
  model: ui(
    z
      .string()
      .min(1)
      .optional()
      .describe('Leave empty for the account default. Model ids are not a stable contract.'),
    { control: 'searchable-select', optionsSource: 'antigravity-models' },
  ),
  credentialId: antigravityCredentialField,
});

const ideaSchema = z.object({
  title: z.string(),
  hook: z.string(),
  story: z.string(),
  emotion: z.string(),
  food: z.string(),
  payoff: z.string(),
  loop: z.string(),
  videoPrompt: z.string(),
});
export type ResearchedIdea = z.infer<typeof ideaSchema>;

const outputSchema = z.object({
  nicheKey: z.string(),
  ideas: z.array(ideaSchema),
  /** What the model found was working this week, in its own words. */
  researched: z.array(z.string()),
  researchedAt: z.string(),
  model: z.string().nullable(),
});

export const ideasSystem =
  'You are a viral short-form video creative director for Instagram Reels, YouTube Shorts and TikTok. You research what is working right now for the topic you are given — formats, hooks, sounds, moods — and then invent original concepts, in the standing brief\'s formula when there is one. You never copy a specific existing video, creator, story or scene; you use the general format and emotional language of what is viral and create a new situation each time. A story concept is a complete story a viewer can follow with the sound off — a clear problem, cause and effect, and an ending that resolves it. Every concept has a hook in its first second, an escalation and a satisfying payoff that can loop; when the topic is visual, it works with no words.';

export function ideasPrompt(request: { niche: string; direction?: string | undefined; count: number; region: string; language: string; avoid?: string | undefined; examples?: string | undefined; originality?: 'original' | 'fan-art' | undefined }): string {
  return [
    `Research what is working this week for short vertical videos about this topic, in ${request.region}, then create ${request.count} fresh concepts for it.`,
    `The topic: ${request.niche}`,
    request.direction?.trim() ? `The standing brief — every concept follows it:\n${request.direction.trim()}` : null,
    request.examples?.trim() ? `The operator's own examples of what they want — match their kind, tone and format, but never repeat them or anything close:\n${request.examples.trim()}` : null,
    contentSafetyRules(request.originality),
    request.avoid?.trim() ? `Already made or already chosen — do not repeat any of these, or anything close:\n${request.avoid.trim()}` : null,
    '',
    `Make every concept visually different from the others — a different food or object, a different setting, a different emotion, a different kind of payoff. Avoid generic scenes. Prefer concepts that read in the first second and end on a strong visual payoff. Titles and hooks in ${request.language}.`,
    '',
    'Reply with ONLY a JSON object, no prose before or after it and no markdown fence:',
    '{"researched": [three to six short strings — what you found is working this week, each naming its kind of source], "ideas": [exactly ' +
      String(request.count) +
      ' objects, each {"title": a curiosity-driven title under 60 characters, "hook": what the viewer sees in the first second, one sentence, "story": the whole ~40-second video as four numbered parts, one per 10-second scene — for a story the beats (hook, build, turn, a payoff that resolves it on screen), for a showcase the four different subjects, "emotion": one word — cute, funny, wholesome, satisfying, surprising, heartwarming, cozy, adventurous, "food": the food in it or an empty string, "payoff": the final visual moment, "loop": how the last shot reconnects to the first, "videoPrompt": one production-ready prompt for an AI video model — character, environment, action, camera, lighting, sound, ending — as a single paragraph}]}',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

/**
 * Every idea object in the reply, in order, deduplicated by title.
 *
 * Not `extractJson`: that picks the *one* candidate with the most idea-shaped
 * fields, and in a reply that is a list of ideas that is one of the ideas,
 * never the list. This walks every object start instead and keeps the ones
 * that are ideas — which also reads a bare array, and a reply whose wrapper
 * object never closed.
 */
export function parseIdeas(reply: string): { ideas: ResearchedIdea[]; researched: string[] } | null {
  const starts: number[] = [];
  for (const match of reply.matchAll(/\{\s*"/g)) starts.push(match.index);
  if (starts.length === 0) return null;

  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const ideas: ResearchedIdea[] = [];
  const seen = new Set<string>();
  let researched: string[] = [];
  for (const start of starts.slice(0, 64)) {
    const candidate = extractJsonFrom(reply, start);
    if (!candidate) continue;
    if (Array.isArray(candidate['researched']) && researched.length === 0) {
      researched = (candidate['researched'] as unknown[]).filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim().slice(0, 300)).slice(0, 8);
    }
    if (Array.isArray(candidate['ideas'])) continue; // the wrapper; its ideas are found at their own starts
    const title = text(candidate['title']).slice(0, 120);
    const hook = text(candidate['hook']).slice(0, 400);
    if (!title || !hook) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ideas.push({
      title,
      hook,
      story: text(candidate['story']).slice(0, 2000),
      emotion: text(candidate['emotion']).slice(0, 40),
      food: text(candidate['food']).slice(0, 200),
      payoff: text(candidate['payoff']).slice(0, 600),
      loop: text(candidate['loop']).slice(0, 600),
      videoPrompt: text(candidate['videoPrompt'] ?? candidate['prompt']).slice(0, 4000),
    });
  }
  return ideas.length > 0 ? { ideas, researched } : null;
}

async function research(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(10, `Researching ${input.nicheKey}`);
  const answer = await askAntigravity(ctx, {
    system: ideasSystem,
    prompt: ideasPrompt(input),
    model: input.model,
    // Grounded: the point is what is working *this week*.
    webSearch: true,
    credentialId: input.credentialId,
    onProgress: (percent, message) => ctx.reportProgress(10 + Math.round(percent * 0.7), message),
  });
  ctx.logger.debug(`Antigravity's raw reply: ${answer.text}`);
  const parsed = parseIdeas(answer.text);
  if (!parsed || parsed.ideas.length < 3) {
    // Transient: the model is not deterministic and a malformed or thin
    // reply is routinely a full one on the next attempt.
    throw new ToolTransientError(
      parsed ? `Only ${parsed.ideas.length} idea(s) could be read from the reply.` : `The model did not answer with a list of ideas. It said: ${answer.text.slice(0, 200)}`,
      undefined,
      { remediation: 'A retry usually resolves this. If it keeps happening, make the topic more concrete or pick a more capable model on the node.' },
    );
  }
  await ctx.reportProgress(100, `${parsed.ideas.length} ideas`);
  return toolResult(
    { nicheKey: input.nicheKey, ideas: parsed.ideas.slice(0, input.count), researched: parsed.researched, researchedAt: new Date().toISOString(), model: answer.effectiveModel ?? null },
    {
      metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel, niche: input.niche, rawReply: { text: answer.text.slice(0, 16_000) } },
      metrics: { ideas: parsed.ideas.length },
    },
  );
}

export const ideasResearchTool = defineTool({
  id: 'ideas.research',
  name: 'Trending Ideas',
  version: '1.0.0',
  description:
    'Researches what is working this week for one topic — Antigravity with web search on — and brings back a list of original, visually distinct short-video concepts for the Ideas page, each with a hook, a story, a payoff, a loop and a ready video prompt.',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 10 * 60_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  // A question with nothing spent but a minute; the same question again is
  // the same list, near enough — safe for the run-level auto-retry.
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'Sparkles', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => research(input, ctx),
});
