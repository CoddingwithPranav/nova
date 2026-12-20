import { z } from 'zod';
import { defineTool, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import { CONTENT_SAFETY_RULES, toolResult, uploadKitSchema, type UploadKit } from '@homelab/shared';
import { antigravityCredentialField, askAntigravity, extractJsonBy } from '@homelab/antigravity';

/**
 * A complete story for the nightly audiobook (docs/audiobook.md; the operator,
 * 2026-10-04: "a storyteller with the best local voice and an image, a
 * complete story every night, in English, like an audiobook").
 *
 * Planned first — title, premise, chapter by chapter, the cover and the post —
 * and then written one chapter per call, each told what came before, so a
 * fifteen-minute story never depends on one reply that might be cut off at
 * the output limit. Every chapter is plain prose written to be *heard*: a
 * narrator reads it (Kokoro, `tts.kokoro`), so no headings, no lists, no
 * stage directions. The last stories are read back through `ctx.memory`, so a
 * premise or a title does not come round again.
 *
 * Every night is a different kind of journey, and a man reads it (the
 * operator, 2026-10-05: "different journey with male voice, mostly deep"):
 * the genre rotates through `AUDIOBOOK_GENRES`, least recently told first,
 * and the narrator is one of `AUDIOBOOK_NARRATORS` — deep male Kokoro voices
 * — chosen to suit the story.
 */

const STORIES_REMEMBERED = 20;
/** About 150 spoken words a minute: six chapters of ~420 words is a ~17-minute story. */
export const AUDIOBOOK_CHAPTERS = 6;
export const AUDIOBOOK_WORDS_PER_CHAPTER = 420;
/** Kokoro's node takes 5,000 characters; a chapter is kept well under. */
const MAX_CHAPTER_CHARS = 4_600;

/** The kinds of story the nights rotate through — each a journey of some sort. */
export const AUDIOBOOK_GENRES = [
  { id: 'quest', brief: 'an epic fantasy quest — a long road through strange lands toward something precious' },
  { id: 'mystery', brief: 'a mystery on a journey — a train, a ship or a remote road, where something does not add up' },
  { id: 'voyage', brief: 'a sea voyage — storms, islands, a crew, and what lies past the edge of the map' },
  { id: 'space', brief: 'a science-fiction journey — a ship between stars, a lost signal, a world nobody has seen' },
  { id: 'wild', brief: 'a survival journey through the wild — mountains, desert or ice, and the will to get home' },
  { id: 'history', brief: 'a historical adventure — a caravan, a pilgrimage or an expedition in an age long past' },
  { id: 'ghost', brief: 'an eerie, never gory, ghost story — a traveller, a lonely place, and a secret it keeps' },
  { id: 'heart', brief: 'a warm-hearted journey of the heart — a homecoming, a reunion, a promise kept across years' },
] as const;
export type AudiobookGenre = (typeof AUDIOBOOK_GENRES)[number];

/** The genre told least recently — never-told first, in list order. `past` is newest first. */
export function nextGenre(past: readonly Record<string, unknown>[]): AudiobookGenre {
  const lastTold = (id: string) => {
    const index = past.findIndex((entry) => entry['genre'] === id);
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  return [...AUDIOBOOK_GENRES].sort((a, b) => lastTold(b.id) - lastTold(a.id))[0]!;
}

/** Deep male Kokoro voices, and what each suits — the planner picks one per story. */
export const AUDIOBOOK_NARRATORS = {
  am_onyx: 'the deepest — dark, slow, grave; mystery, ghosts, night',
  am_fenrir: 'deep and strong — epic quests, survival, the wild',
  am_michael: 'deep and warm — drama, homecomings, gentle wonder',
  bm_george: 'deep British — history, voyages, old-world tales',
} as const;
export type AudiobookNarrator = keyof typeof AUDIOBOOK_NARRATORS;
export const AUDIOBOOK_DEFAULT_NARRATOR: AudiobookNarrator = 'am_fenrir';

export function narratorOf(value: string | undefined): AudiobookNarrator {
  const voice = value?.trim().toLowerCase() ?? '';
  return voice in AUDIOBOOK_NARRATORS ? (voice as AudiobookNarrator) : AUDIOBOOK_DEFAULT_NARRATOR;
}

const inputSchema = z.object({
  series: z.string().trim().min(1).max(60).default('Night Stories').describe('The channel or series — what is remembered so stories do not repeat.'),
  genre: ui(
    z.string().trim().max(400).default('').describe('What kind of story. Empty rotates a different journey every night — quest, mystery, voyage, space, the wild, history, ghosts, the heart.'),
    { control: 'textarea' },
  ),
  narrator: ui(z.string().trim().max(40).default('').describe('The Kokoro voice that reads it. Empty lets the story pick a deep male voice.'), {
    control: 'select',
    options: [{ value: '', label: 'Suit the story (deep male)' }, ...Object.entries(AUDIOBOOK_NARRATORS).map(([value, hint]) => ({ value, label: `${value} — ${hint}` }))],
  }),
  chapters: z.number().int().min(2).max(10).default(AUDIOBOOK_CHAPTERS).describe('How many chapters — each is read as its own track.'),
  wordsPerChapter: z.number().int().min(150).max(700).default(AUDIOBOOK_WORDS_PER_CHAPTER).describe('About how long each chapter is.'),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const planSchema = z.object({
  title: z.string().trim().min(3).max(90),
  premise: z.string().trim().min(20).max(600),
  chapters: z.array(z.object({ title: z.string().trim().min(2).max(80), summary: z.string().trim().min(20).max(600) })).min(2).max(10),
  coverPrompt: z.string().trim().min(30).max(1500),
  thumbnailText: z.string().trim().min(2).max(40),
  narrator: z.string().trim().max(40).default(AUDIOBOOK_DEFAULT_NARRATOR),
  description: z.string().trim().min(40).max(2000),
  tags: z.array(z.string().trim().min(2).max(40)).min(3).max(15),
});
type Plan = z.infer<typeof planSchema>;

const clip = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max).trim() : value);

/**
 * The plan as the model wrote it, brought inside `planSchema`'s bounds.
 *
 * A model that writes a 1,600-character cover prompt, sixteen tags or a
 * five-word hook has still planned a perfectly good story; rejecting it threw
 * away the whole plan, and on 2026-10-05 nova asked twenty-one times in a row
 * and got none it would take. Overlong text is cut, extra list items dropped;
 * what is missing or too short still fails, because that is a plan with a hole.
 */
export function normalisePlan(raw: Record<string, unknown> | null): unknown {
  if (!raw) return raw;
  const chapters = Array.isArray(raw['chapters'])
    ? raw['chapters'].map((chapter) =>
        chapter && typeof chapter === 'object'
          ? { ...chapter, title: clip((chapter as Record<string, unknown>)['title'], 80), summary: clip((chapter as Record<string, unknown>)['summary'], 600) }
          : chapter,
      )
    : raw['chapters'];
  const tags = Array.isArray(raw['tags'])
    ? raw['tags'].filter((tag): tag is string => typeof tag === 'string' && tag.trim().length >= 2).map((tag) => tag.trim().slice(0, 40)).slice(0, 15)
    : typeof raw['tags'] === 'string'
      ? raw['tags'].split(',').map((tag) => tag.trim()).filter((tag) => tag.length >= 2).map((tag) => tag.slice(0, 40)).slice(0, 15)
      : raw['tags'];
  return {
    ...raw,
    title: clip(raw['title'], 90),
    premise: clip(raw['premise'], 600),
    chapters,
    coverPrompt: clip(raw['coverPrompt'], 1500),
    thumbnailText: clip(raw['thumbnailText'], 40),
    narrator: typeof raw['narrator'] === 'string' ? raw['narrator'].trim().slice(0, 40) : undefined,
    description: clip(raw['description'], 2000),
    tags,
  };
}

/** What made a plan unusable, in words a log can be read by — "chapters.3.summary: too small". */
export function planProblems(error: z.ZodError): string {
  return error.issues
    .slice(0, 4)
    .map((issue) => `${issue.path.join('.') || 'reply'}: ${issue.message}`)
    .join('; ');
}

const outputSchema = z.object({
  title: z.string(),
  premise: z.string(),
  /** One chapter's text per entry, in order — bind chapter N to `chapterTexts.N-1` on the voice. */
  chapterTexts: z.array(z.string()),
  chapterTitles: z.array(z.string()),
  coverPrompt: z.string(),
  thumbnailText: z.string(),
  /** Which journey tonight's is — an `AUDIOBOOK_GENRES` id, or `custom`. */
  genre: z.string(),
  /** The Kokoro voice that reads it — bind every chapter's `voice` here. */
  voice: z.string(),
  /**
   * Kept only so a graph saved before 2026-10-05 still validates — its
   * particle node binds here. The story no longer picks a look; the template
   * holds the cover still.
   */
  particles: z.string(),
  words: z.number(),
  kit: uploadKitSchema,
  model: z.string().nullable(),
});

export const audiobookSystem = [
  'You are a novelist who writes complete short stories to be read aloud, like an audiobook. Your stories have a clear beginning, middle and end, characters a listener cares about, vivid but simple sensory detail, and an ending that resolves everything.',
  'Never name a real person, a brand, or an existing book, film or character. Answer with one JSON object and nothing else.',
  CONTENT_SAFETY_RULES,
].join('\n');

export function planPrompt(input: Pick<z.infer<typeof inputSchema>, 'chapters' | 'wordsPerChapter'> & { genre: string }, past: readonly Record<string, unknown>[]): string {
  return [
    `Plan tonight's audiobook story: ${input.genre}.`,
    `It is ${input.chapters} chapters of about ${input.wordsPerChapter} words each, read aloud by one male narrator with a deep voice, in English.`,
    past.length ? `Earlier stories — do NOT repeat their premise, setting or title:\n${past.map((p) => `- ${String(p['title'] ?? '')}: ${String(p['premise'] ?? '')}`).join('\n')}` : '',
    '',
    `- "title": the story's title, under 60 characters.`,
    '- "premise": two sentences — who, what they want, what stands in the way.',
    `- "chapters": exactly ${input.chapters} entries of {"title", "summary"} — the summary says what happens in that chapter, so the story builds, turns and fully resolves in the last one.`,
    '- "coverPrompt": one illustrated book-cover picture of the story\'s key moment — the main character, the place, the mood, cinematic light, wide 16:9, no text, original characters only, plainly adult if any people.',
    '- "thumbnailText": two to four words — the hook.',
    `- "narrator": the deep male voice that suits the story — exactly one of ${Object.entries(AUDIOBOOK_NARRATORS).map(([id, hint]) => `${id} (${hint})`).join(', ')}.`,
    '- "description": three warm sentences for YouTube that make someone want to listen, without spoiling the ending.',
    '- "tags": 8–12 phrases listeners search for (audiobook, bedtime story, …).',
    'Answer as {"title": string, "premise": string, "chapters": [{"title": string, "summary": string}], "coverPrompt": string, "thumbnailText": string, "narrator": string, "description": string, "tags": [string]}.',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export function chapterPrompt(plan: Plan, index: number, wordsPerChapter: number, previous: readonly string[]): string {
  const chapter = plan.chapters[index]!;
  const last = index === plan.chapters.length - 1;
  return [
    `The story: "${plan.title}". ${plan.premise}`,
    `The whole plan:\n${plan.chapters.map((c, i) => `${i + 1}. ${c.title} — ${c.summary}`).join('\n')}`,
    previous.length ? `How the last chapter ended:\n…${previous[previous.length - 1]!.slice(-900)}` : '',
    '',
    `Write chapter ${index + 1}, "${chapter.title}": ${chapter.summary}`,
    `About ${wordsPerChapter} words of flowing prose written to be HEARD: short clear sentences, natural spoken rhythm, a little dialogue with who is speaking made obvious ("said Mira"), vivid sensory detail. No heading, no chapter number, no lists, no stage directions, no asterisks or markdown.`,
    index === 0 ? 'Open with an image or a moment that pulls the listener in at once.' : 'Pick up exactly where the last chapter ended.',
    last ? 'This is the last chapter: resolve everything, and end on a warm, quiet closing line.' : 'End on a gentle pull toward the next chapter.',
    'Answer as {"text": string}.',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** A chapter's text, cleaned of anything a narrator would read out by mistake. */
export function speakable(text: string): string {
  return text
    .replace(/[*_#>`]+/g, '')
    .replace(/^\s*(chapter\s+\w+[:.\-—]?\s*)/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_CHAPTER_CHARS);
}

export function audiobookKit(plan: Plan): UploadKit {
  return [
    {
      platform: 'youtube',
      title: `${plan.title} | Full Audiobook Story`.slice(0, 100),
      description: `${plan.description}\n\nStory written with AI and narrated with an AI voice; cover illustrated with AI.`,
      tags: plan.tags,
      settings: { Format: 'Video (16:9)', Audience: 'Not made for kids', 'Altered content': 'Yes — AI-written and narrated', Category: 'Entertainment' },
    },
  ];
}

async function write(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const scope = `audiobook:${input.series.trim().toLowerCase()}`;
  const past = (await ctx.memory.recent(scope, STORIES_REMEMBERED)).map((entry) => entry.value);
  await ctx.reportProgress(5, 'Planning the story');
  const ask = (system: string, prompt: string) => askAntigravity(ctx, { system, prompt, model: input.model, credentialId: input.credentialId });
  const genre = input.genre ? { id: 'custom', brief: input.genre } : nextGenre(past);

  const planned = await ask(audiobookSystem, planPrompt({ ...input, genre: genre.brief }, past));
  const parsed = planSchema.safeParse(normalisePlan(extractJsonBy(planned.text, ['title', 'premise', 'chapters', 'coverPrompt'])));
  if (!parsed.success || parsed.data.chapters.length !== input.chapters) {
    const problem = parsed.success ? `${parsed.data.chapters.length} of ${input.chapters} chapters` : planProblems(parsed.error);
    ctx.logger.warn(`The story plan was unusable (${problem}); the reply began: ${planned.text.slice(0, 600)}`);
    throw new ToolTransientError(`The story plan came back unusable: ${problem}. Asking again.`, undefined, { remediation: 'A retry plans it afresh.' });
  }
  const plan = parsed.data;

  const texts: string[] = [];
  for (const [index, chapter] of plan.chapters.entries()) {
    await ctx.reportProgress(10 + Math.round((index / plan.chapters.length) * 85), `Writing chapter ${index + 1}: ${chapter.title}`);
    let text = '';
    for (let attempt = 0; attempt < 2 && text.split(/\s+/).length < input.wordsPerChapter * 0.5; attempt += 1) {
      const answer = await ask(audiobookSystem, chapterPrompt(plan, index, input.wordsPerChapter, texts));
      const found = extractJsonBy(answer.text, ['text']);
      text = speakable(typeof found?.['text'] === 'string' ? found['text'] : answer.text);
    }
    if (text.split(/\s+/).length < input.wordsPerChapter * 0.5) {
      throw new ToolTransientError(`Chapter ${index + 1} came back too short to read. Asking again.`, undefined, { remediation: 'A retry writes the story afresh.' });
    }
    texts.push(text);
  }

  const voice = narratorOf(input.narrator || plan.narrator);
  await ctx.memory.append(scope, { title: plan.title, premise: plan.premise, genre: genre.id, voice });
  const words = texts.reduce((total, text) => total + text.split(/\s+/).filter(Boolean).length, 0);
  await ctx.reportProgress(100, `${plan.title} — ${words} words`);
  return toolResult(
    {
      title: plan.title,
      premise: plan.premise,
      chapterTexts: texts,
      chapterTitles: plan.chapters.map((chapter) => chapter.title),
      coverPrompt: plan.coverPrompt,
      thumbnailText: plan.thumbnailText,
      genre: genre.id,
      voice,
      particles: 'stars',
      words,
      kit: audiobookKit(plan),
      model: planned.effectiveModel ?? null,
    },
    { metadata: { provider: 'antigravity', account: planned.accountId, model: planned.effectiveModel, words, genre: genre.id, voice } },
  );
}

export const audiobookWriteTool = defineTool({
  id: 'audiobook.write',
  name: 'Write an audiobook story',
  version: '1.1.0',
  description:
    'Plans and writes one complete story to be read aloud — chapter by chapter, each a separate track for the narrator — with its cover picture, a deep male narrator and the post. A different kind of journey each night; never repeats an earlier premise.',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 15 * 60_000,
  retry: { attempts: 3, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'BookOpen', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => write(input, ctx),
});
