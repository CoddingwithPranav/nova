import { z } from 'zod';
import { defineTool, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import {
  CONTENT_SAFETY_RULES,
  LOFI_BPM_RANGE,
  LOFI_TRACKS,
  lofiMixProblems,
  lofiMixSchema,
  toolResult,
  uploadKitSchema,
  type LofiMix,
  type UploadKit,
} from '@homelab/shared';
import { antigravityCredentialField, askAntigravity, extractJsonBy, LONG_REPLY_TOKENS } from '@homelab/antigravity';

/**
 * A lofi mix, planned (docs/lofi.md): the mood, the tempo band and keys every
 * track shares, an energy arc, and seven distinct tracks — each with its own
 * lead instrument and its own prompt — plus the scene the channel's character
 * sits in and the words to post it with.
 *
 * Planned as one document so the music and the picture are one idea rather
 * than eight guesses, and checked (`lofiMixProblems`) before a minute of music
 * is generated. The channel's last mixes are read back through `ctx.memory`
 * so a mood, a title or a lead instrument does not come round again.
 */

/** The channel's recurring character when none is given — original, plainly adult, drawn once as a sheet. */
export const LOFI_CHARACTER =
  'Soft anime-inspired illustration with warm, muted colours and gentle film grain. The lofi listener: an adult woman in her mid-twenties with shoulder-length dark brown hair, round tortoiseshell glasses, a calm focused expression, an oversized cream knit sweater and large over-ear headphones; a small orange tabby cat is often nearby.';

const MIXES_REMEMBERED = 8;

const inputSchema = z.object({
  channel: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .default('lofi')
    .describe('The channel this mix is for — its past mixes are remembered under this name so nothing repeats.'),
  theme: ui(
    z.string().max(300).optional().describe('Optional: a mood or scene to build this mix around ("first snow, a quiet library"). Chosen fresh when empty.'),
    { control: 'textarea' },
  ),
  trackCount: z.number().int().min(3).max(12).default(LOFI_TRACKS).describe('How many tracks. About 3 minutes each, so 7 makes about 20 minutes.'),
  character: ui(z.string().max(1500).default(LOFI_CHARACTER).describe("The channel's recurring character and art style, word for word."), { control: 'textarea' }),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  mix: lofiMixSchema,
  title: z.string(),
  mood: z.string(),
  trackPrompts: z.array(z.string()).describe('One prompt per track, in play order — bind track N to `trackPrompts.N-1`.'),
  trackTitles: z.array(z.string()),
  scenePrompt: z.string(),
  loopPrompt: z.string(),
  thumbnailText: z.string(),
  cast: z.string().describe("The channel's character, word for word — bind into the character sheet."),
  kit: uploadKitSchema.describe('The post, before chapters — bind into the chapter node.'),
  model: z.string().nullable(),
});

export const lofiSystem = [
  'You are the music director and art director of a calm, original lofi YouTube channel. You plan one mix at a time: one mood, several distinct instrumental tracks that flow into each other, and one scene for the channel\'s recurring character. Every plan is specific and intentional, never generic filler — the channel must read as curated, not mass-produced. Answer with one JSON object and nothing else.',
  CONTENT_SAFETY_RULES,
].join('\n');

export function lofiPrompt(input: { theme?: string | undefined; trackCount: number; character: string }, past: readonly Record<string, unknown>[]): string {
  const recent = past
    .map((entry) => `- ${String(entry['title'] ?? '')} (mood: ${String(entry['mood'] ?? '')}; leads: ${Array.isArray(entry['leads']) ? entry['leads'].join(', ') : ''})`)
    .join('\n');
  return [
    `Plan one peaceful lofi mix of ${input.trackCount} tracks, about 3 minutes each (about ${input.trackCount * 3} minutes in all). Look up what is resonating with lofi study and relaxation listeners this season first.`,
    input.theme?.trim() ? `Build it around: ${input.theme.trim()}` : 'Choose a fresh, specific mood and scene yourself.',
    recent ? `The channel's last mixes — choose a different mood and scene, and do not reuse their titles:\n${recent}` : '',
    '',
    'The sound of the whole mix:',
    `- One mood, one tempo band no wider than 8 BPM inside ${LOFI_BPM_RANGE[0]}–${LOFI_BPM_RANGE[1]} (around 72–80 is the heart of lofi), and a family of related keys so each track flows into the next.`,
    '- Shared signature in every track: jazzy harmony (major sevenths, minor ninths, suspended chords), soft dusty boom-bap or swung drums with a gentle kick, a warm round bass, tape warmth, light vinyl crackle, and the same ambience (rain, café murmur, night insects…) quietly underneath.',
    '- An energy arc across the order: settle in (energy 1–2), a focused plateau (2–3), wind down (1–2). Peaceful throughout — nothing sudden.',
    `- Each track has its OWN lead instrument (Rhodes, nylon guitar, muted trumpet, kalimba, vibraphone, flute, cello, celesta, soft synth pad…) — no lead on more than ${Math.ceil(input.trackCount / 3)} tracks — and its own small idea, so a listener hears ${input.trackCount} pieces, not one loop.`,
    '- Each track\'s "prompt" is the complete instruction for a music model: the mood, its BPM and key, the lead, the chords, the drums, the bass, the textures and the ambience, and it ends with "Strictly instrumental: no vocals, no singing, no humming, no spoken words."',
    '',
    'The picture:',
    `- The channel's recurring character, exactly as described: ${input.character}`,
    '- "scenePrompt": a still of that character in this mix\'s scene, wide 16:9, cozy and calm, the character doing something quiet (studying, reading, sketching, looking out of a window).',
    '- "loopPrompt": one small, endlessly repeatable motion for a 10-second loop that starts and ends on the same frame — rain trickling down the glass, steam from a cup, a page lifting, the cat\'s tail swaying. The camera does not move.',
    '- "thumbnailText": two to four words naming the mood, lower case.',
    '',
    'The post:',
    '- "title": "[mood] lofi — [activity] (20 min)" style, under 90 characters, no emoji spam.',
    '- "description": two warm sentences about the mood, then one line inviting the listener to study, read or rest. No chapters — they are added from the real track lengths.',
    '- "tags": 8–12 search phrases listeners use ("rainy lofi", "study music", "chill beats").',
    '',
    'Answer as {"mood": string, "scene": string, "bpmLow": number, "bpmHigh": number, "keys": string, "ambience": string, "tracks": [{"title": string, "key": string, "bpm": number, "lead": string, "texture": string, "energy": number, "prompt": string}], "scenePrompt": string, "loopPrompt": string, "thumbnailText": string, "title": string, "description": string, "tags": [string]}.',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** The reply's mix, or why it is not one — the schema first, then what a listener would hear. */
export function parseLofiMix(reply: string, trackCount: number): { mix: LofiMix } | { problem: string } {
  const found = extractJsonBy(reply, ['mood', 'tracks', 'scenePrompt', 'loopPrompt', 'title', 'tags']);
  if (!found) return { problem: 'no mix in the reply' };
  const parsed = lofiMixSchema.safeParse(found);
  if (!parsed.success) return { problem: parsed.error.issues.slice(0, 3).map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') };
  const problems = lofiMixProblems(parsed.data, trackCount);
  return problems.length ? { problem: problems.join('; ') } : { mix: parsed.data };
}

/** What the operator pastes on YouTube. The disclosure line is what keeps an AI mix on the right side of the 2025 policy. */
export function lofiKit(mix: LofiMix): UploadKit {
  return [
    {
      platform: 'youtube',
      title: mix.title,
      description: `${mix.description}\n\nMusic and visuals generated with AI, composed and curated for this channel.`,
      tags: mix.tags,
      settings: {
        Format: 'Video (16:9)',
        Audience: 'Not made for kids',
        'Altered content': 'Yes — AI-generated music and visuals',
        Category: 'Music',
      },
    },
  ];
}

async function plan(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const scope = `lofi:${input.channel.trim().toLowerCase()}`;
  const past = (await ctx.memory.recent(scope, MIXES_REMEMBERED)).map((entry) => entry.value);
  await ctx.reportProgress(10, `Planning a ${input.trackCount}-track mix`);
  const ask = (webSearch: boolean, prompt = lofiPrompt(input, past)) =>
    askAntigravity(ctx, {
      system: lofiSystem,
      prompt,
      // What lofi listeners are reaching for this season is a search.
      webSearch,
      maxTokens: LONG_REPLY_TOKENS,
      model: input.model,
      credentialId: input.credentialId,
      onProgress: (percent, message) => ctx.reportProgress(10 + Math.round(percent * 0.8), message),
    });
  // A grounded answer comes back empty, or cut short of the whole plan, often
  // enough that the search is a nicety and the plan is not: once it fails,
  // the same attempt asks again without it (measured on nova, 2026-10-03 —
  // an unusable plan, then "the grounded search returned no answer").
  const cutOff = (finish: string | null) => /max|length/i.test(finish ?? '');
  let read: ReturnType<typeof parseLofiMix>;
  let answer: Awaited<ReturnType<typeof ask>> | undefined;
  try {
    answer = await ask(true);
    read = parseLofiMix(answer.text, input.trackCount);
    if ('problem' in read && cutOff(answer.finishReason)) read = { problem: `${read.problem} (the reply was cut off at the output limit — keep every field brief)` };
  } catch (cause) {
    if (!/grounded search returned no answer/i.test((cause as Error).message)) throw cause;
    read = { problem: 'the grounded search returned no answer' };
  }
  if ('problem' in read) {
    ctx.logger.warn(`Planning with web search failed (${read.problem}); asking without it, with what was wrong.`);
    // Told what was wrong, by field: Claude answers when Gemini is
    // exhausted, writes longer, and missed the limits twice running (nova,
    // 2026-10-03) where a fresh ask only rolls the dice again.
    const previous = answer ? `\n\nYour last plan could not be used: ${read.problem}. Fix exactly that and answer with the whole plan as one JSON object.` : '';
    answer = await ask(false, `${lofiPrompt(input, past)}${previous}`);
    read = parseLofiMix(answer.text, input.trackCount);
  }
  if ('problem' in read) {
    throw new ToolTransientError(`The mix plan came back unusable: ${read.problem}. Asking again.`, undefined, {
      remediation: 'A retry plans it afresh.',
    });
  }
  const { mix } = read;
  const used = answer!;
  await ctx.memory.append(scope, { title: mix.title, mood: mix.mood, scene: mix.scene, leads: mix.tracks.map((track) => track.lead) });
  await ctx.reportProgress(100, mix.title);
  return toolResult(
    {
      mix,
      title: mix.title,
      mood: mix.mood,
      trackPrompts: mix.tracks.map((track) => track.prompt),
      trackTitles: mix.tracks.map((track) => track.title),
      scenePrompt: mix.scenePrompt,
      loopPrompt: mix.loopPrompt,
      thumbnailText: mix.thumbnailText,
      cast: input.character,
      kit: lofiKit(mix),
      model: used.effectiveModel ?? null,
    },
    { metadata: { provider: 'antigravity', account: used.accountId, model: used.effectiveModel, mood: mix.mood } },
  );
}

export const lofiPlanTool = defineTool({
  id: 'lofi.plan',
  name: 'Plan a lofi mix',
  version: '1.0.0',
  description:
    "Plans one peaceful lofi mix — one mood, a shared tempo band and keys, distinct tracks each with its own lead instrument and prompt, the scene for the channel's character, and the post — and refuses a plan with repeated titles, tempo jumps or room for a voice.",
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 6 * 60_000,
  retry: { attempts: 3, backoffMs: 15_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'Music', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => plan(input, ctx),
});
