import { z } from 'zod';
import { defineTool, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import {
  contentSafetyRules,
  STORY_LANGUAGES,
  STORY_MAX_CHARACTERS,
  STORY_MAX_LOCATIONS,
  STORY_SHOT_SECONDS,
  STORY_SHOTS,
  storyBibleSchema,
  storyProblems,
  storyShotSchema,
  toolResult,
  uploadKitSchema,
  type StoryBible,
  type StoryShot,
  type UploadKit,
} from '@homelab/shared';
import { antigravityCredentialField, askAntigravity, extractJsonBy, LONG_REPLY_TOKENS } from '@homelab/antigravity';

/**
 * A long story, written (docs/long-story.md): a blockbuster-shaped outline —
 * cold open, inciting incident inside the first minute, a midpoint turn, an
 * all-is-lost beat, a climax that pays off every setup — then every shot,
 * sequence by sequence, each with one speaker at most.
 *
 * Two passes because a ten-minute film is about seventy shots: asked for in
 * one reply, a model loses the thread and the JSON both. The outline is read
 * by a second call as a story editor would read it and rewritten once when it
 * fails; the shots are then written against the fixed outline, so a character
 * or a place cannot change between sequences. Earlier episodes of the series
 * are read back through `ctx.memory`, so the next film is a new story.
 */

const EPISODES_REMEMBERED = 6;

const inputSchema = z.object({
  series: z.string().trim().min(1).max(80).describe('The series this film belongs to — earlier episodes are remembered under it.'),
  premise: ui(z.string().max(2000).optional().describe('Optional: what this film is about. Chosen fresh, in the series\' world, when empty.'), { control: 'textarea' }),
  world: ui(z.string().max(3000).describe("The series' world and its recurring cast, word for word — kept exactly."), { control: 'textarea' }),
  language: z.enum(STORY_LANGUAGES).default('en').describe('What the characters speak.'),
  shots: z.number().int().min(24).max(110).default(STORY_SHOTS).describe(`How many ${STORY_SHOT_SECONDS}-second shots — ${STORY_SHOTS} is about ten minutes.`),
  originality: z.enum(['original', 'fan-art']).default('original').describe('fan-art: existing characters may appear by name.'),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  bible: storyBibleSchema,
  title: z.string(),
  logline: z.string(),
  /** Every character's look, as one cast text — bind into the character sheet. */
  cast: z.string(),
  scorePrompt: z.string(),
  summary: z.string().describe('A readable outline for the review before anything is rendered.'),
  kit: uploadKitSchema,
  model: z.string().nullable(),
});

const outlineShape = z.object({
  title: z.string(),
  logline: z.string(),
  style: z.string(),
  characters: storyBibleSchema.shape.characters,
  locations: storyBibleSchema.shape.locations,
  // A beat only steers the shot writing, so a long one costs nothing — and
  // Claude, answering when Gemini is exhausted, wrote 800+ characters three
  // attempts running and failed the VeggieTale film (nova, 2026-10-03).
  sequences: z.array(z.object({ name: z.string().trim().min(2).max(80), beat: z.string().trim().min(10).max(1500), shots: z.number().int().min(2).max(30) })).min(3).max(12),
  scorePrompt: z.string().trim().min(40).max(1500),
});
type Outline = z.infer<typeof outlineShape>;

export function storySystem(originality: 'original' | 'fan-art'): string {
  return [
    'You are a feature-animation screenwriter and story editor. You write short films people watch to the end: a character the viewer likes at once, a clear want, real obstacles, cause and effect in every scene, a turn nobody saw coming, and an ending that pays off everything it set up. Never random, never padded, never a dream that undoes the story. Answer with one JSON object and nothing else.',
    contentSafetyRules(originality),
  ].join('\n');
}

export function outlinePrompt(input: { premise?: string | undefined; world: string; language: string; shots: number }, past: readonly Record<string, unknown>[]): string {
  const minutes = Math.round((input.shots * STORY_SHOT_SECONDS) / 60);
  const earlier = past.map((entry) => `- ${String(entry['title'] ?? '')}: ${String(entry['logline'] ?? '')}`).join('\n');
  return [
    `Outline a ${minutes}-minute animated short film of exactly ${input.shots} shots of ${STORY_SHOT_SECONDS} seconds each.`,
    `The world and its recurring cast — keep every look word for word:\n${input.world}`,
    input.premise?.trim() ? `This film: ${input.premise.trim()}` : 'Choose this film\'s story yourself, in this world.',
    earlier ? `Earlier films in the series — tell a new story, not one of these:\n${earlier}` : '',
    `Characters speak ${input.language === 'hi' ? 'Hindi' : 'English'}.`,
    '',
    'Structure (a blockbuster in miniature):',
    '- Sequence 1 opens on a striking image and states the want; the inciting incident lands inside the first minute.',
    '- Rising obstacles, each caused by the last; a midpoint turn that changes the goal or the stakes.',
    '- An all-is-lost moment, then a climax where the hero wins by something set up earlier — a skill, a kindness, an object.',
    '- A short resolution that echoes the opening image, changed.',
    `- ${Math.max(5, Math.min(10, Math.round(input.shots / 9)))} sequences, each with a name (a chapter title), its beat (at most three sentences), and how many shots it gets; the shots add up to exactly ${input.shots}.`,
    '',
    `Characters: at most ${STORY_MAX_CHARACTERS}, every one needed. For each: an id (lower-case word), name, title (their role, a few words), traits, want, voice, and "look" — a fixed visual description (species or build, face, hair, outfit colours, at most three accessories) that will be pasted into every shot, word for word.`,
    `Locations: at most ${STORY_MAX_LOCATIONS}. For each: an id, a name, and "look" — fixed details, time of day and light.`,
    '"style": the look every shot shares — the art style, lens, colour grade — in at most two sentences. Describe it in plain visual words, never by a studio\'s name.',
    '"scorePrompt": an instrumental score for the film, as a music prompt.',
    '',
    'Answer as {"title": string, "logline": string, "style": string, "characters": [{"id","name","title","traits","want","look","voice"}], "locations": [{"id","name","look"}], "sequences": [{"name": string, "beat": string, "shots": number}], "scorePrompt": string}.',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export function critiqueOutlinePrompt(outline: Outline): string {
  return [
    'Read this film outline as a demanding story editor:',
    JSON.stringify(outline),
    '',
    'Check: (1) is the hero likeable and their want clear in sequence 1? (2) does every sequence cause the next — nothing random? (3) is there a real midpoint turn and an all-is-lost beat? (4) does the climax pay off something set up earlier? (5) would a viewer care how it ends? (6) is every character needed, and every look specific enough to draw the same way twice?',
    'If every answer is yes, reply {"ok": true}. Otherwise reply {"ok": false, "problems": [short sentences], "outline": the whole outline rewritten to fix them, in exactly the same JSON shape}.',
  ].join('\n');
}

export function shotsPrompt(outline: Outline, sequence: number, language: string): string {
  const current = outline.sequences[sequence - 1]!;
  return [
    'The film, fixed — do not change any character, look or place:',
    JSON.stringify({ title: outline.title, logline: outline.logline, characters: outline.characters.map(({ id, name, look }) => ({ id, name, look })), locations: outline.locations.map(({ id, name }) => ({ id, name })) }),
    'The whole story, sequence by sequence:',
    ...outline.sequences.map((one, index) => `${index + 1}. ${one.name} — ${one.beat}`),
    '',
    `Write sequence ${sequence}, "${current.name}", as exactly ${current.shots} shots of ${STORY_SHOT_SECONDS} seconds, in order.`,
    `- Each shot: "locationId" (an id above), "characterIds" (everyone on screen), "speakerId" (at most ONE speaker, always someone on screen, or null), "line" (under ${Math.round(STORY_SHOT_SECONDS * 2)} words, said in ${STORY_SHOT_SECONDS} seconds, or empty), "action" (what the camera sees — a concrete, filmable moment that moves the story on), "camera" (shot size and movement).`,
    `- Lines are spoken in ${language === 'hi' ? 'Hindi, written in Devanagari' : 'English'}. Most shots are wordless; let pictures tell it.`,
    '- Vary the camera — wide to establish, medium for action, close-up for feeling — and never repeat an action.',
    `Answer as {"shots": [{"locationId","characterIds","speakerId","line","action","camera"}]} with exactly ${current.shots} entries.`,
  ].join('\n');
}

const asOutline = (value: Record<string, unknown> | null) => (value ? outlineShape.safeParse(value) : null);

/** What is wrong with an outline, each naming where — empty when it is usable. */
export function outlineProblems(outline: ReturnType<typeof asOutline>, shots: number): string[] {
  if (!outline) return ['no outline object in the reply'];
  if (!outline.success) return outline.error.issues.slice(0, 6).map((issue) => `${issue.path.join('.') || 'outline'}: ${issue.message}`);
  const planned = outline.data.sequences.reduce((sum, one) => sum + one.shots, 0);
  return planned === shots ? [] : [`the sequences plan ${planned} shots, not ${shots}`];
}

export function outlineRepairPrompt(prompt: string, found: Record<string, unknown> | null, problems: readonly string[]): string {
  return [
    prompt,
    '',
    found ? `Your answer was:\n${JSON.stringify(found).slice(0, 12_000)}` : 'Your answer had no usable JSON object in it.',
    '',
    `It cannot be used yet: ${problems.join('; ')}.`,
    'Fix exactly those — shorten what is too long, fill what is missing — keep everything else as it was, and answer with the whole corrected object as one JSON object.',
  ].join('\n');
}

async function ask(ctx: ToolContext, input: z.infer<typeof inputSchema>, prompt: string, web = false) {
  return askAntigravity(ctx, { system: storySystem(input.originality), prompt, webSearch: web, maxTokens: LONG_REPLY_TOKENS, model: input.model, credentialId: input.credentialId });
}

/**
 * A shot that names a speaker but gives no line is a silent shot, not a broken
 * film: one such shot out of sixty failed the whole VeggieTale bible, and its
 * retry rewrote all sixty (nova, 2026-10-03). Every other problem
 * `storyProblems` finds is still the writer's to fix.
 */
export function silentWhenUnsaid<T extends { speakerId: string | null; line: string }>(shot: T): T {
  return shot.speakerId !== null && !shot.line.trim() ? { ...shot, speakerId: null, line: '' } : shot;
}

/** A readable outline for the person approving the film before anything is spent. */
export function storySummary(bible: StoryBible): string {
  return [
    bible.title,
    bible.logline,
    '',
    'Cast: ' + bible.characters.map((character) => `${character.name} (${character.title})`).join(', '),
    'Places: ' + bible.locations.map((location) => location.name).join(', '),
    '',
    ...bible.sequences.map((name, index) => `${index + 1}. ${name} — ${bible.shots.filter((shot) => shot.sequence === index + 1).length} shots`),
  ].join('\n');
}

export function storyKit(bible: StoryBible): UploadKit {
  return [
    {
      platform: 'youtube',
      title: bible.title,
      description: `${bible.logline}\n\nAn original animated short, made with AI and written for this channel.`,
      tags: ['animated short film', 'animation', 'short story', bible.language === 'hi' ? 'hindi cartoon' : 'cartoon'],
      settings: { Format: 'Video (16:9)', Audience: 'Not made for kids', 'Altered content': 'Yes — AI-generated' },
    },
  ];
}

async function write(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const scope = `story:${input.series.trim().toLowerCase()}`;
  const past = (await ctx.memory.recent(scope, EPISODES_REMEMBERED)).map((entry) => entry.value);

  await ctx.reportProgress(5, 'Outlining the film');
  const prompt = outlinePrompt(input, past);
  const first = await ask(ctx, input, prompt);
  ctx.logger.debug(`Outline reply: ${first.text}`);
  const read = (text: string) => {
    const found = extractJsonBy(text, ['title', 'logline', 'characters', 'locations', 'sequences']);
    return { found, problems: outlineProblems(asOutline(found), input.shots) };
  };
  let attempt = read(first.text);
  // An outline is a long object and the model leaves out a field often enough
  // (nova, 2026-10-03: "expected string, received undefined" three times
  // running) that it is shown what is wrong and asked to fix only that, in
  // this attempt, before the attempt is spent.
  if (attempt.problems.length) {
    ctx.logger.warn(`Outline unusable (${attempt.problems.join('; ')}); asking for a fix`);
    const repair = await ask(ctx, input, outlineRepairPrompt(prompt, attempt.found, attempt.problems));
    attempt = read(repair.text);
  }
  if (attempt.problems.length) throw new ToolTransientError(`The outline came back unusable: ${attempt.problems.join('; ')}. Asking again.`);
  let outline = asOutline(attempt.found)!;
  if (!outline.success) throw new ToolTransientError('The outline came back unusable. Asking again.');

  await ctx.reportProgress(15, 'Reading the outline as a story editor');
  const review = await ask(ctx, input, critiqueOutlinePrompt(outline.data));
  const verdict = extractJsonBy(review.text, ['ok', 'problems', 'outline']);
  if (verdict && verdict['ok'] === false) {
    const rewritten = asOutline((verdict['outline'] ?? null) as Record<string, unknown> | null);
    if (rewritten?.success && rewritten.data.sequences.reduce((sum, one) => sum + one.shots, 0) === input.shots) {
      ctx.logger.info(`Story editor: ${JSON.stringify(verdict['problems']).slice(0, 400)} — rewritten`);
      outline = rewritten;
    }
  }
  const fixed = outline.data;

  const shots: StoryShot[] = [];
  for (const [index, sequence] of fixed.sequences.entries()) {
    await ctx.reportProgress(20 + Math.round((index / fixed.sequences.length) * 70), `Writing "${sequence.name}"`);
    const prompt = shotsPrompt(fixed, index + 1, input.language);
    const readShots = (text: string) => {
      const found = extractJsonBy(text, ['shots']);
      const parsed = z.array(storyShotSchema.omit({ sequence: true })).safeParse(found?.['shots']);
      const problems = !found
        ? ['no {"shots": [...]} object in the reply']
        : !parsed.success
          ? parsed.error.issues.slice(0, 6).map((issue) => `shots.${issue.path.join('.')}: ${issue.message}`)
          : parsed.data.length !== sequence.shots
            ? [`${parsed.data.length} shots, not ${sequence.shots}`]
            : [];
      return { found, parsed, problems };
    };
    let shotsRead = readShots((await ask(ctx, input, prompt)).text);
    // The same fix round as the outline: named fields, one more ask, this attempt.
    if (shotsRead.problems.length) {
      ctx.logger.warn(`Sequence ${index + 1} unusable (${shotsRead.problems.join('; ')}); asking for a fix`);
      shotsRead = readShots((await ask(ctx, input, outlineRepairPrompt(prompt, shotsRead.found, shotsRead.problems))).text);
    }
    const parsed = shotsRead.parsed;
    if (shotsRead.problems.length || !parsed.success) {
      throw new ToolTransientError(`Sequence ${index + 1} came back unusable: ${shotsRead.problems.join('; ')}. Asking again.`);
    }
    shots.push(...parsed.data.map((shot) => silentWhenUnsaid({ ...shot, sequence: index + 1 })));
  }

  const candidate = storyBibleSchema.safeParse({
    title: fixed.title,
    logline: fixed.logline,
    language: input.language,
    shotSeconds: STORY_SHOT_SECONDS,
    style: fixed.style,
    characters: fixed.characters,
    locations: fixed.locations,
    sequences: fixed.sequences.map((one) => one.name),
    scorePrompt: fixed.scorePrompt,
    // The climax's opening shots, as the hook before the title.
    coldOpen: (() => {
      const climax = fixed.sequences.length - 1;
      const start = shots.findIndex((shot) => shot.sequence === climax);
      return start < 0 ? [] : [start + 1, start + 2, start + 3].filter((number) => number <= shots.length);
    })(),
    shots,
  });
  if (!candidate.success) throw new ToolTransientError(`The story did not assemble: ${candidate.error.issues[0]?.message}. Asking again.`);
  const bible = candidate.data;
  const problems = storyProblems(bible);
  if (problems.length) throw new ToolTransientError(`The story has problems a viewer would notice: ${problems.slice(0, 4).join('; ')}. Asking again.`);

  await ctx.memory.append(scope, { title: bible.title, logline: bible.logline });
  await ctx.reportProgress(100, bible.title);
  return toolResult(
    {
      bible,
      title: bible.title,
      logline: bible.logline,
      cast: `${bible.style} ${bible.characters.map((character) => `${character.name}: ${character.look}`).join(' ')}`,
      scorePrompt: bible.scorePrompt,
      summary: storySummary(bible),
      kit: storyKit(bible),
      model: first.effectiveModel ?? null,
    },
    { metadata: { provider: 'antigravity', title: bible.title, shots: bible.shots.length } },
  );
}

export const storyBibleTool = defineTool({
  id: 'story.bible',
  name: 'Write a long story',
  version: '1.0.0',
  description:
    'Writes a ten-minute animated short as a story bible — a blockbuster-shaped outline checked by a story editor, characters and places with fixed looks, and every 10-second shot with at most one speaker — and refuses a story a viewer would find broken.',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 30 * 60_000,
  retry: { attempts: 3, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'BookOpen', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => write(input, ctx),
});
