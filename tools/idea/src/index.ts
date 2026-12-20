import { z } from 'zod';
import { defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult, uploadKitSchema } from '@homelab/shared';
import { antigravityCredentialField, askAntigravity } from '@homelab/antigravity';
import { ARC_LENGTH, arcPositionOf, EPISODES_REMEMBERED, kitFromIdea, parseIdea, promptFor, recapOf, SCENE_SECONDS, type EpisodeMemory, type Idea, type SeriesContext } from './idea.js';

// The prompt and the parser, for anything that wants to test against them
// without a gateway — which is how `idea.test.ts` covers the half that matters.
export * from './idea.js';

/**
 * The node that decides what a whole pipeline is about.
 *
 * Every content workflow in this lab used to begin with a prompt typed into
 * whichever generator came first, and then the same subject retyped — differently
 * — into the thumbnail node, the title node and the description. Changing the
 * theme meant editing four boxes and hoping they still agreed.
 *
 * This is the one box. It asks a model for **one** concrete idea and returns it
 * as separate fields, so the thumbnail binds to `thumbnailPrompt`, the clip to
 * `videoPrompt`, the upload to `title` and `tags`, and changing `theme` changes
 * all of them at once and coherently.
 *
 * It is not a chat node with a system prompt, for the reason the binding picker
 * makes obvious: a chat node returns one `text`, and everything downstream would
 * have to bind to the same string. Separate top-level fields are what make the
 * parts individually bindable — which is the whole point.
 */

const inputSchema = z.object({
  theme: ui(
    z
      .string()
      .min(1)
      .max(2000)
      .describe('The channel, niche or running theme. This is the field that changes everything.'),
    { control: 'textarea', placeholder: 'weird deep-sea creatures, explained in 30 seconds' },
  ),

  audience: z
    .string()
    .max(300)
    .optional()
    .describe('Who it is for. Shapes the vocabulary and the pacing.'),

  tone: ui(
    z
      .enum(['curious', 'energetic', 'calm', 'funny', 'dramatic', 'matter-of-fact'])
      .default('curious')
      .describe('How it should sound'),
    { control: 'select' },
  ),

  durationSeconds: ui(
    z
      .number()
      .int()
      .min(5)
      .max(180)
      .default(30)
      .describe('How long the finished piece runs. The script is written to fit it.'),
    { control: 'duration', unit: 's' },
  ),

  aspect: ui(
    z
      .enum(['9:16', '16:9', '1:1'])
      .default('9:16')
      .describe('The shape it will be published in. Written into the image and video prompts.'),
    { control: 'select' },
  ),

  language: z
    .string()
    .max(60)
    .optional()
    .describe(
      'The language the script and the lyrics are written in — "Hindi", "Spanish"… English when empty. The generator prompts stay in English either way.',
    ),

  avoid: ui(
    z
      .string()
      .max(1000)
      .optional()
      .describe('Anything the idea must not be — subjects already covered, angles that did not work.'),
    { control: 'textarea', placeholder: 'nothing about sharks; no listicles' },
  ),

  learnings: ui(
    z
      .string()
      .max(3000)
      .optional()
      .describe(
        'What this channel\'s own results have taught — bind insights.learn\'s "brief". Keep, stop, and the one experiment to try; the idea follows it and names its experiment in the output.',
      ),
    { control: 'textarea', placeholder: 'Bind from the learning node' },
  ),

  trends: ui(
    z
      .string()
      .max(2000)
      .optional()
      .describe('What is trending right now that fits this channel — bind trends.research\'s "brief". Used only where it fits the cast and tone.'),
    { control: 'textarea', placeholder: 'Bind from the trends node' },
  ),

  direction: ui(
    z
      .string()
      .max(6000)
      .optional()
      .describe(
        'A longer creative brief every piece on this channel follows — the visual formula, how a piece is structured (hook, escalation, payoff, loop), camera, sound. The theme is what this one is about; the direction is what all of them are like.',
      ),
    { control: 'textarea', placeholder: 'Cute miniature character + shiny world + familiar food + unexpected action + transformation + satisfying ending…' },
  ),

  format: ui(
    z
      .enum(['video', 'song', 'story'])
      .default('video')
      .describe(
        'What is being made. A narrated video; an original song, with lyrics for the music node; or a story told in scenes, each its own clip, with a sung verse per scene.',
      ),
    {
      control: 'select',
      options: [
        { value: 'video', label: 'Narrated video' },
        { value: 'song', label: 'Song (lyrics + one looping visual)' },
        { value: 'story', label: 'Story in scenes (one clip per scene)' },
      ],
    },
  ),

  sceneCount: ui(
    z
      .number()
      .int()
      .min(2)
      .max(6)
      .default(4)
      .describe(
        `How many scenes a story has. Each is a ${SCENE_SECONDS}-second clip, and the template binds one video node per scene.`,
      ),
    { control: 'select', showWhen: { field: 'format', equals: ['story'] } },
  ),

  // No `.default()` on the three below: an untouched form must not send a
  // value, and a story template that sets none keeps behaving as it did.
  cast: ui(
    z
      .string()
      .max(4000)
      .optional()
      .describe(
        'A fixed cast and art style for a running series — used word for word as the style guide, so the characters look the same in every episode. Empty lets the model invent one per story.',
      ),
    {
      control: 'textarea',
      placeholder: 'Glossy 3D cartoon. Aloo: a round golden potato with a tiny moustache…',
      showWhen: { field: 'format', equals: ['story'] },
    },
  ),

  speech: ui(
    z
      .enum(['sung', 'dialogue', 'silent'])
      .optional()
      .describe(
        'How the story is heard. Sung: one song over every scene, for a music node. Dialogue: the characters speak their lines inside each clip, written into the scene prompts for the video model to voice. Silent: nobody speaks — each scene prompt ends with its sound design, and a music bed goes under the clips.',
      ),
    {
      control: 'select',
      options: [
        { value: 'sung', label: 'Sung over the scenes' },
        { value: 'dialogue', label: 'Characters speak in the clips' },
        { value: 'silent', label: 'Silent — sound design only' },
      ],
      showWhen: { field: 'format', equals: ['story'] },
    },
  ),

  sceneSeconds: ui(
    z
      .number()
      .optional()
      .describe(`Ignored — every scene is a ${SCENE_SECONDS}-second Omni 1.2 clip. Kept so graphs saved with a length still validate.`),
    { hidden: true },
  ),

  // No `.default()` on either: an untouched form sends nothing, and every
  // existing workflow keeps inventing each idea fresh.
  series: ui(
    z
      .string()
      .trim()
      .max(80)
      .optional()
      .describe(
        'A name for a running series — "Sabzi Squad". When set, the node remembers every episode it writes under this name and writes the next one knowing what came before. A new name starts a new season.',
      ),
    { placeholder: 'Sabzi Squad' },
  ),

  seriesMode: ui(
    z
      .enum(['next-part', 'new-episode', 'arcs'])
      .optional()
      .describe(
        'How an episode follows the last. Next part: one continuing story, picking up where the last episode ended, titled "Part N". New episode: the same cast in a fresh situation that never repeats an earlier one. Arcs: stories of a few parts each — every arc closes, the next opens on a fresh situation, and the parts can be compiled into one film. Next part when empty.',
      ),
    {
      control: 'select',
      options: [
        { value: 'next-part', label: 'Next part of one story' },
        { value: 'new-episode', label: 'New episode, never a repeat' },
        { value: 'arcs', label: 'Arcs — stories of N parts, then a fresh one' },
      ],
    },
  ),

  arcLength: ui(
    z
      .number()
      .int()
      .min(2)
      .max(6)
      .optional()
      .describe(`How many parts make one arc. ${ARC_LENGTH} when empty — the last part lands the story, and the compilation node joins the ${ARC_LENGTH} shorts into one film.`),
    { control: 'select', showWhen: { field: 'seriesMode', equals: ['arcs'] } },
  ),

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

/**
 * One field per thing a downstream node needs, and no nesting.
 *
 * Flat on purpose. The binding picker offers a path per leaf, so
 * `idea.thumbnailPrompt` is one click; a nested `prompts.thumbnail` would be
 * one more level for every consumer to walk and nothing gained.
 */
const outputSchema = z.object({
  title: z.string(),
  hook: z.string(),
  script: z.string(),
  caption: z.string(),
  tags: z.string(),
  thumbnailPrompt: z.string(),
  videoPrompt: z.string(),
  negativePrompt: z.string(),
  musicPrompt: z.string(),
  /** Words to sing — bind into the music node's `lyrics`. Empty for a narrated video. */
  lyrics: z.string(),
  /** One paragraph fixing the look of every scene. Empty except for a story. */
  styleGuide: z.string(),
  /** A story's scenes in order — `scenes.0.prompt` binds a video node, `scenes.0.line` its caption, `scenes.0.frame` the image node that draws its opening still. */
  scenes: z.array(
    z.object({ prompt: z.string(), line: z.string(), durationSeconds: z.number(), frame: z.string() }),
  ),
  theme: z.string(),
  /** This episode's number in its series; 0 when the node has no series. */
  episode: z.number(),
  /** What happened in this episode and how it ended — what the next episode is told. Empty with no series. */
  recap: z.string(),
  /** The series name this episode belongs to; empty with no series. */
  series: z.string(),
  /** The one thing this episode tries differently, for the next episode's learning node to judge. */
  experiment: z.string(),
  /** In `arcs` mode: which arc this episode is in (1-based) and which part of it; 0 otherwise. */
  arc: z.number(),
  arcPosition: z.number(),
  /** The arc's name — the compilation's title. Empty outside `arcs` mode. */
  arcTitle: z.string(),
  /** One caption per platform — `captions.instagram` binds the Reel's caption. Each ends "Made with AI." */
  captions: z.object({
    youtube: z.string(),
    instagram: z.string(),
    facebook: z.string(),
    tiktok: z.string(),
  }),
  /** The captions as an upload kit — bind into an approval's "uploadKit" to post by hand. */
  kit: uploadKitSchema,
});

/** `Sabzi Squad` and `sabzi-squad` are the same series. */
export function seriesScope(name: string): string {
  return `series:${name.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')}`;
}

/** The earlier episodes this series remembers, oldest first, and this one's number. */
async function seriesContext(input: z.infer<typeof inputSchema>, ctx: ToolContext): Promise<SeriesContext | undefined> {
  const name = input.series?.trim();
  if (!name) return undefined;
  const entries = await ctx.memory.recent(seriesScope(name), EPISODES_REMEMBERED);
  const previously: EpisodeMemory[] = entries.map((entry, index) => ({
    episode: typeof entry.value['episode'] === 'number' ? entry.value['episode'] : index + 1,
    title: typeof entry.value['title'] === 'string' ? entry.value['title'] : '',
    recap: typeof entry.value['recap'] === 'string' ? entry.value['recap'] : '',
    arcTitle: typeof entry.value['arcTitle'] === 'string' ? entry.value['arcTitle'] : undefined,
  }));
  const last = previously.at(-1)?.episode ?? 0;
  const mode = input.seriesMode ?? 'next-part';
  return { name, episode: last + 1, previously, mode, ...(mode === 'arcs' ? { arcLength: input.arcLength ?? ARC_LENGTH } : {}) };
}

/** The arc title the part that opened the current arc recorded, if any part of it is remembered. */
function rememberedArcTitle(series: SeriesContext): string {
  const { arc } = arcPositionOf(series.episode, series.arcLength ?? ARC_LENGTH);
  const inArc = series.previously.filter((earlier) => arcPositionOf(earlier.episode, series.arcLength ?? ARC_LENGTH).arc === arc);
  return [...inArc].reverse().find((earlier) => earlier.arcTitle?.trim())?.arcTitle?.trim() ?? '';
}

async function generate(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const series = await seriesContext(input, ctx);
  if (series) {
    ctx.logger.info(`Series "${series.name}": writing episode ${series.episode}, ${series.previously.length} earlier episode(s) remembered`);
  }

  // One account, never a roster walk: the lab does not move an Antigravity
  // request to a second account, because a 403 there is entitlement rather
  // than a hiccup (docs/adr/0032).
  const answer = await askAntigravity(ctx, {
    prompt: promptFor({ ...input, series }),
    model: input.model,
    credentialId: input.credentialId,
    onProgress: (percent, message) => ctx.reportProgress(percent, message),
  });

  await ctx.reportProgress(80, 'Reading it back');
  // Full text, unlike the 200-character excerpt a parse failure's own error
  // carries — a driven web app has no JSON mode, so diagnosing a genuinely
  // new failure shape means seeing the whole reply, not the truncated one a
  // person can read in the error banner.
  ctx.logger.debug(`Antigravity's raw reply: ${answer.text}`);
  let idea: Idea;
  try {
    idea = parseIdea(answer.text, {
      format: input.format,
      sceneCount: input.sceneCount,
      cast: input.cast,
      speech: input.speech,
      sceneSeconds: input.sceneSeconds,
    });
  } catch (cause) {
    // At warn, so the reply that could not be read is in the worker log at
    // the level a production log keeps — the debug line above may not be.
    ctx.logger.warn(`Could not read the idea from Gemini's reply (${(cause as Error).message}). Reply: ${answer.text.slice(0, 6_000)}`);
    throw cause;
  }

  const recap = series ? recapOf(answer.text, idea) : '';
  // Which arc and which part of it, for the compilation node downstream
  // (ADR 0036); zero outside arc mode so nothing reads as "part 0 of 0".
  const arcs = series?.mode === 'arcs' ? arcPositionOf(series.episode, series.arcLength ?? ARC_LENGTH) : { arc: 0, position: 0 };
  // The arc's name: the model's on part 1, the remembered one after — the
  // prompt asked it to repeat that verbatim, and this makes sure it did.
  const arcTitle = series?.mode === 'arcs' ? (arcs.position === 1 ? idea.arcTitle : rememberedArcTitle(series) || idea.arcTitle) : '';
  if (series) {
    // Remembered once the idea is whole. A run that later fails is skipped
    // when the next episode reads this back (`node-memory.ts`), so a story
    // nobody saw is not what the next one follows.
    await ctx.memory.append(seriesScope(series.name), {
      episode: series.episode,
      title: idea.title,
      recap,
      experiment: idea.experiment,
      ...(series.mode === 'arcs' ? { arc: arcs.arc, arcPosition: arcs.position, arcTitle } : {}),
    });
  }

  await ctx.reportProgress(100, 'Ready');
  return toolResult(
    { ...idea, kit: kitFromIdea(idea), theme: input.theme, episode: series?.episode ?? 0, recap, series: series?.name ?? '', arc: arcs.arc, arcPosition: arcs.position, arcTitle },
    {
      metadata: {
        provider: 'antigravity',
        account: answer.accountId,
        requestedModel: answer.requestedModel,
        model: answer.effectiveModel,
        format: input.format,
        tone: input.tone,
        aspect: input.aspect,
        durationSeconds: input.durationSeconds,
        ...(input.format === 'story'
          ? { scenes: idea.scenes.length, speech: input.speech ?? 'sung', castFixed: Boolean(input.cast?.trim()) }
          : {}),
        ...(series ? { series: series.name, episode: series.episode, episodesRemembered: series.previously.length, seriesMode: series.mode } : {}),
        ...(series?.mode === 'arcs' ? { arc: arcs.arc, arcPosition: arcs.position, arcLength: series.arcLength ?? ARC_LENGTH } : {}),
        // The raw reply, so a parse that *succeeded* on something odd can
        // still be inspected without re-running a quota-spending question.
        rawReply: { text: answer.text.slice(0, 16_000), model: answer.effectiveModel },
      },
      metrics: { characters: idea.script.length, ...(idea.lyrics ? { lyricsLines: idea.lyrics.split('\n').filter(Boolean).length } : {}) },
    },
  );
}

export const ideaTool = defineTool({
  id: 'idea.generate',
  name: 'Content Idea',
  version: '1.4.0',
  description:
    'Invents one concrete idea from a theme — a narrated video, a song, or a story in scenes — and returns its title, script, lyrics, caption, tags and the prompts for every generator downstream.',
  category: 'ai',
  inputSchema,
  outputSchema,

  // A question, not a generation. The gateway's own per-provider request
  // timeout is five minutes; this outlives it so the node reports the
  // gateway's reason rather than being killed while being told.
  timeoutMs: 6 * 60_000,
  // Three, not two: a question costs nothing but a minute, and both of the
  // failures worth retrying — the web app's own hiccup and a malformed reply
  // from a non-deterministic model — are coin flips on the next attempt.
  retry: { attempts: 3, backoffMs: 15_000 },
  // A driven web account: a second attempt is a second question asked of a
  // personal account with its own rate limits.
  idempotent: false,
  resources: { pool: 'antigravity' },
  node: { icon: 'Lightbulb', brand: 'gemini' },

  /**
   * Not probed, like every other gateway node. A health sweep that called the
   * gateway would wake a headless Firefox on that machine every minute; the
   * credential's own Test button checks reachability when someone wants to
   * know.
   */
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  execute: (input, ctx) => generate(input, ctx),
});
