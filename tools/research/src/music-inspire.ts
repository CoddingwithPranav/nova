import { z } from 'zod';
import { defineTool, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import { MUSIC_INSPIRE_TOOL_ID, PARTICLE_PRESET_HINTS, PARTICLE_PRESETS, particlePresetOf, toolResult } from '@homelab/shared';
import { antigravityCredentialField, askAntigravity, extractJsonBy } from '@homelab/antigravity';

/**
 * "Make a track like this" (docs/editor.md, Music): reads what a trending song
 * is about and how it feels — Antigravity with web search on — and writes an
 * **original** prompt and lyrics in that spirit for the music tool.
 *
 * Original is the point. The song's own lyrics are copyrighted, and a track
 * carrying them is claimed exactly as a video carrying its preview is
 * (CLAUDE.md, `music.trending`). So the model is told to capture the emotion
 * and theme and write new words, and `sanitize` strips the song's and the
 * artist's names from anything it sends back (the ORIGINALITY_HINT lesson: a
 * named source makes a generator imitate it).
 */

const inputSchema = z.object({
  title: z.string().trim().min(1).max(200).describe('The song to take the feel from.'),
  artist: z.string().trim().max(200).default('').describe('Its artist — used to find the song, never written into the result.'),
  genre: z.string().trim().max(80).optional().describe('Its genre, when the chart knows it.'),
  bpm: z.number().min(40).max(220).optional().describe('Its measured tempo.'),
  language: z.string().trim().max(40).default('English').describe('The language the new lyrics are written in.'),
  vocals: z.boolean().default(true).describe('Write lyrics; off for an instrumental.'),
  voice: ui(
    z.string().trim().max(400).optional().describe('Optional: the one singer every song is for — written into the prompt as the vocal, so a mix sounds like one artist.'),
    { control: 'textarea' },
  ),
  visuals: z.boolean().default(false).describe("Also write the song's picture and the small motion that animates it (a remake mix's video)."),
  look: ui(z.string().trim().max(600).optional().describe('With visuals: the look every picture shares.'), { control: 'textarea' }),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  mood: z.string(),
  theme: z.string(),
  energy: z.enum(['low', 'medium', 'high']),
  instrumentation: z.string(),
  prompt: z.string(),
  lyrics: z.string(),
  titleIdea: z.string(),
  /** With `visuals`: a still for the song — its world, its feeling — in the mix's look. Empty otherwise. */
  imagePrompt: z.string(),
  /** With `visuals`: one small repeatable motion that animates that still. Empty otherwise. */
  motionPrompt: z.string(),
  /** The particle look that suits the song, for a still animated locally (`ffmpeg` `particles`). Always a known look; bokeh without visuals. */
  particles: z.string(),
});
export type Inspiration = z.infer<typeof outputSchema>;

export const inspireSystem = [
  'You are a songwriter and music producer.',
  'First research the song you are given: what it is about, the emotion it carries, its energy, the story it tells, its instrumentation and vocal style.',
  'Then write something NEW in that spirit: a production prompt for an AI music generator, and completely original lyrics that carry the same emotion and theme.',
  'Never quote the original lyrics, never paraphrase them line by line, never reuse its hook or title phrase.',
  'Never name the song, the artist, any other artist, a brand or a real person — not in the prompt, not in the lyrics.',
  'Answer with one JSON object and nothing else.',
].join(' ');

export function inspirePrompt(input: z.infer<typeof inputSchema>): string {
  return [
    `The song: "${input.title}"${input.artist ? ` by ${input.artist}` : ''}${input.genre ? ` (${input.genre})` : ''}.`,
    input.bpm ? `Its measured tempo is about ${Math.round(input.bpm)} BPM.` : '',
    input.vocals
      ? `Write original lyrics in ${input.language}: a short verse, a chorus and a second verse, 12 to 20 lines, labelled [Verse], [Chorus], [Verse 2].`
      : 'It will be an instrumental: leave "lyrics" empty.',
    input.voice?.trim() ? `The vocal is always this singer, and the prompt must say so in these words: ${input.voice.trim()}.` : '',
    input.visuals
      ? `Pick "particles": the particle effect drifting over that picture that best suits the song — exactly one of ${PARTICLE_PRESETS.map((preset) => `${preset} (${PARTICLE_PRESET_HINTS[preset]})`).join(', ')}.\nAlso write "imagePrompt": one still picture of the new song's own world and feeling — a place, a moment, light and colour — in this look: ${input.look?.trim() || 'cinematic, wide 16:9, no text'}. Original characters only, plainly adult if any; never a real or famous person, never the original song's video or cover. And "motionPrompt": one small, endlessly repeatable motion for a 10-second loop of that picture that starts and ends on the same frame (hair in the wind, rain, drifting lights, waves); the camera barely moves.`
      : '',
    `Answer as {"mood": string, "theme": string, "energy": "low"|"medium"|"high", "instrumentation": string, "prompt": string (genre, mood, tempo, instruments, vocal style — no names), "lyrics": string, "titleIdea": string (a new title)${input.visuals ? ', "imagePrompt": string, "motionPrompt": string, "particles": string' : ''}}.`,
  ]
    .filter(Boolean)
    .join('\n');
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Removes every mention of the source song's title and artist, case-insensitively. */
export function sanitize(value: string, names: readonly string[]): string {
  let out = value;
  for (const name of names.map((n) => n.trim()).filter((n) => n.length >= 3)) {
    out = out.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').replace(/\s{2,}/g, ' ');
  }
  return out.replace(/\(\s*\)|"\s*"|by\s*[,.]/gi, '').trim();
}

/** The inspiration out of a model's reply, names stripped; null when there is none to read. */
export function parseInspiration(reply: string, source: { title: string; artist: string }): Inspiration | null {
  const candidate = extractJsonBy(reply, ['mood', 'prompt', 'lyrics']);
  if (!candidate || !text(candidate['prompt'])) return null;
  const names = [source.title, source.artist];
  const clean = (key: string, max: number) => sanitize(text(candidate[key]), names).slice(0, max);
  const lyrics = text(candidate['lyrics'])
    .split('\n')
    .map((line) => sanitize(line, names))
    .join('\n')
    .trim()
    .slice(0, 4000);
  const energy = text(candidate['energy']).toLowerCase();
  return {
    mood: clean('mood', 200),
    theme: clean('theme', 400),
    energy: energy === 'low' || energy === 'high' ? energy : 'medium',
    instrumentation: clean('instrumentation', 400),
    prompt: clean('prompt', 1500),
    lyrics,
    titleIdea: clean('titleIdea', 120),
    imagePrompt: clean('imagePrompt', 2000),
    motionPrompt: clean('motionPrompt', 1000),
    particles: particlePresetOf(text(candidate['particles'])),
  };
}

async function inspire(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(10, 'Reading the song');
  const answer = await askAntigravity(ctx, {
    system: inspireSystem,
    prompt: inspirePrompt(input),
    model: input.model,
    webSearch: true,
    credentialId: input.credentialId,
    onProgress: (percent, message) => ctx.reportProgress(10 + Math.round(percent * 0.8), message),
  });
  const parsed = parseInspiration(answer.text, input);
  if (!parsed) {
    throw new ToolTransientError(`The model did not answer with a prompt and lyrics. It said: ${answer.text.slice(0, 200)}`, undefined, { remediation: 'A retry usually resolves this.' });
  }
  const result = input.vocals ? parsed : { ...parsed, lyrics: '' };
  if (input.visuals && (!result.imagePrompt || !result.motionPrompt)) {
    throw new ToolTransientError('The model left out the picture or its motion. Asking again.', undefined, { remediation: 'A retry usually resolves this.' });
  }
  if (input.visuals && !result.titleIdea) throw new ToolTransientError('The model gave the new song no title. Asking again.');
  // The measured tempo is a fact the prompt should carry, whatever the model wrote.
  const tempo = input.bpm && !/\bbpm\b/i.test(result.prompt) ? `${result.prompt}, around ${Math.round(input.bpm)} BPM` : result.prompt;
  // One singer for a whole mix: stated by code, not left to the model's wording.
  const prompt = input.voice?.trim() && input.vocals ? `${tempo}. Lead vocal: ${input.voice.trim()}.` : tempo;
  await ctx.reportProgress(100, result.mood || 'Done');
  return toolResult({ ...result, prompt }, { metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel } });
}

export const musicInspireTool = defineTool({
  id: MUSIC_INSPIRE_TOOL_ID,
  name: 'Song Inspiration',
  version: '1.0.0',
  description: 'Reads what a song is about and how it feels — web search on — and writes an original music prompt and original lyrics in the same emotion. Never the song\'s own words.',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 5 * 60_000,
  retry: { attempts: 3, backoffMs: 15_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'Music4', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => inspire(input, ctx),
});
