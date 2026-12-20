import { z } from 'zod';

/**
 * A long story video — about ten minutes, 16:9 — as data (docs/long-story.md).
 *
 * Written by `story.bible` and checked here before anything is drawn or
 * rendered: who is in it and how each looks, where it happens, and every shot
 * — who is on screen, who speaks, the line, the action. The checks are the
 * ones a viewer would notice: a line spoken by someone not in the shot, two
 * people talking over each other in one 10-second clip, a character or a place
 * nobody introduced.
 *
 * One speaker per shot is a measured rule, not a style: a video model gets a
 * single speaker's lip-sync right about four times in five and two speakers'
 * well under half the time — the line goes to whoever it likes.
 */

/** How long one rendered shot is — Omni 1.2's 15 s, like every Flow video (operator, 2026-11-07). */
export const STORY_SHOT_SECONDS = 15;
/**
 * What a bible written before shots were 10 s renders at: one already
 * half-rendered when the change shipped (BuildBig, 2026-10-03) must finish at
 * the length it started, or its subtitles and chapters drift.
 */
const LEGACY_SHOT_SECONDS = 8;
/** About ten minutes of shots. */
export const STORY_SHOTS = 60;
/** The most characters and places a story may introduce — each is a sheet to draw and to keep consistent. */
export const STORY_MAX_CHARACTERS = 4;
export const STORY_MAX_LOCATIONS = 4;
export const STORY_LANGUAGES = ['en', 'hi'] as const;

const id = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, 'ids are lower-case words joined by dashes');

export const storyCharacterSchema = z.object({
  id,
  name: z.string().trim().min(1).max(60),
  /** Their role in a few words — shown on the character card. */
  title: z.string().trim().min(2).max(80),
  traits: z.string().trim().min(5).max(300),
  /** What they want, and what they need — the engine of the story. */
  want: z.string().trim().min(5).max(300),
  /** Their fixed look, said the same way in every shot: species or build, face, hair, outfit colours, at most three accessories. */
  look: z.string().trim().min(40).max(800),
  voice: z.string().trim().min(3).max(160),
});
export type StoryCharacter = z.infer<typeof storyCharacterSchema>;

export const storyLocationSchema = z.object({
  id,
  name: z.string().trim().min(1).max(80),
  /** Its fixed look and light, said the same way in every shot set there. */
  look: z.string().trim().min(30).max(600),
});
export type StoryLocation = z.infer<typeof storyLocationSchema>;

export const storyShotSchema = z.object({
  /** Which sequence of the story this shot belongs to — chapters come from these. */
  sequence: z.number().int().min(1).max(20),
  locationId: id,
  /** Everyone on screen. */
  characterIds: z.array(id).min(0).max(STORY_MAX_CHARACTERS),
  /** Who speaks, if anyone — always someone on screen. */
  speakerId: id.nullable(),
  /** The spoken line: short enough to say in one shot. */
  line: z.string().trim().max(160).default(''),
  /** What happens, as the camera sees it. */
  action: z.string().trim().min(10).max(600),
  camera: z.string().trim().min(3).max(160),
});
export type StoryShot = z.infer<typeof storyShotSchema>;

export const storyBibleSchema = z.object({
  title: z.string().trim().min(3).max(100),
  logline: z.string().trim().min(20).max(400),
  language: z.enum(STORY_LANGUAGES),
  /** How long each shot renders — `STORY_SHOT_SECONDS` for every bible written now. */
  shotSeconds: z.number().int().min(4).max(15).default(LEGACY_SHOT_SECONDS),
  /** The look every shot shares — style, lens, colour grade. */
  // 1,000: pasted into every shot prompt, so it is asked for in two
  // sentences — but Claude, answering when Gemini is exhausted, wrote past 500
  // and failed a whole 60-shot bible at assembly (nova, 2026-10-03).
  style: z.string().trim().min(20).max(1000),
  characters: z.array(storyCharacterSchema).min(1).max(STORY_MAX_CHARACTERS),
  locations: z.array(storyLocationSchema).min(1).max(STORY_MAX_LOCATIONS),
  /** Shot numbers (1-based) from the climax, re-cut as a cold open before the title — the hook that promises what is coming. */
  coldOpen: z.array(z.number().int().min(1)).max(4).default([]),
  /** The film's score, as a music prompt: instrumental, the story's mood. */
  scorePrompt: z.string().trim().min(40).max(1500),
  /** One name per sequence, in order — the chapters. */
  sequences: z.array(z.string().trim().min(2).max(80)).min(3).max(20),
  shots: z.array(storyShotSchema).min(10).max(120),
});
export type StoryBible = z.infer<typeof storyBibleSchema>;

/** A line short enough to say inside one shot: about 2.5 words a second, with room to breathe. */
const MAX_WORDS_PER_LINE = Math.round(STORY_SHOT_SECONDS * 2.25);

/**
 * What is wrong with a story, as sentences — empty when it is fit to render.
 * Each is something a viewer would notice; none is a matter of taste.
 */
export function storyProblems(bible: StoryBible): string[] {
  const problems: string[] = [];
  const characters = new Set(bible.characters.map((character) => character.id));
  const locations = new Set(bible.locations.map((location) => location.id));
  if (characters.size < bible.characters.length) problems.push('two characters share an id');
  if (locations.size < bible.locations.length) problems.push('two locations share an id');
  bible.shots.forEach((shot, index) => {
    const at = `shot ${index + 1}`;
    if (!locations.has(shot.locationId)) problems.push(`${at} is set in "${shot.locationId}", which no location introduces`);
    for (const who of shot.characterIds) if (!characters.has(who)) problems.push(`${at} shows "${who}", who is never introduced`);
    if (shot.speakerId !== null) {
      if (!shot.characterIds.includes(shot.speakerId)) problems.push(`${at}'s line is spoken by "${shot.speakerId}", who is not in the shot`);
      if (!shot.line.trim()) problems.push(`${at} names a speaker but has no line`);
    } else if (shot.line.trim()) {
      problems.push(`${at} has a line but no speaker`);
    }
    const words = shot.line.trim().split(/\s+/).filter(Boolean).length;
    if (words > MAX_WORDS_PER_LINE) problems.push(`${at}'s line is ${words} words — too long for one ${STORY_SHOT_SECONDS} s shot`);
    if (shot.sequence > bible.sequences.length) problems.push(`${at} belongs to sequence ${shot.sequence}, but there are only ${bible.sequences.length}`);
  });
  for (const shot of bible.coldOpen) if (shot > bible.shots.length) problems.push(`the cold open names shot ${shot}, but there are only ${bible.shots.length}`);
  for (let index = 1; index < bible.shots.length; index += 1) {
    if (bible.shots[index]!.sequence < bible.shots[index - 1]!.sequence) {
      problems.push(`shot ${index + 1} goes back to an earlier sequence`);
      break;
    }
  }
  const unseen = bible.characters.filter((character) => !bible.shots.some((shot) => shot.characterIds.includes(character.id)));
  for (const character of unseen) problems.push(`${character.name} never appears`);
  return problems;
}

/**
 * The prompt for one shot, said the same way every time: the style, then each
 * character on screen by their fixed look, then the place, the action, the
 * camera, and the line attached to how its speaker looks — never to a name
 * alone, which a video model cannot see.
 */
export function shotPrompt(bible: StoryBible, shot: StoryShot): string {
  const byId = new Map(bible.characters.map((character) => [character.id, character]));
  const place = bible.locations.find((location) => location.id === shot.locationId);
  const cast = shot.characterIds.map((who) => byId.get(who)).filter((character): character is StoryCharacter => Boolean(character));
  const speaker = shot.speakerId ? byId.get(shot.speakerId) : undefined;
  const language = bible.language === 'hi' ? 'Hindi' : 'English';
  return [
    bible.style,
    cast.length ? `On screen: ${cast.map((character) => character.look).join(' Beside them: ')}` : 'No characters on screen.',
    place ? `The place: ${place.look}` : '',
    `Action: ${shot.action}`,
    `Camera: ${shot.camera}.`,
    speaker && shot.line.trim()
      ? `Only one character speaks: ${speaker.look.split('.')[0]} says in ${language}, with clear lip-sync: "${shot.line.trim()}". Everyone else listens with their mouth closed.`
      : 'Nobody speaks; ambient sound only.',
  ]
    .filter(Boolean)
    .join('\n');
}

/** The seconds one of this film's shots runs once the join has trimmed it. */
export function storyShotRuns(bible: Pick<StoryBible, 'shotSeconds'>): number {
  return bible.shotSeconds - 0.4;
}

/** "00:00 Sequence" lines, from where each sequence's first shot lands — after the cold open. */
export function storyChapters(bible: StoryBible, shotSeconds = storyShotRuns(bible)): string[] {
  const offset = bible.coldOpen.length * shotSeconds;
  return bible.sequences.map((name, index) => {
    const first = bible.shots.findIndex((shot) => shot.sequence === index + 1);
    return first < 0 ? null : `${chapterStampOf(offset + first * shotSeconds)} ${name}`;
  }).filter((line): line is string => line !== null);
}

/** The film's subtitles, as SRT: each spoken line over its own shot, after the cold open. */
export function storySubtitles(bible: StoryBible, shotSeconds = storyShotRuns(bible)): string {
  const order = [...bible.coldOpen.map((n) => bible.shots[n - 1]!), ...bible.shots];
  const stamp = (seconds: number) => {
    const ms = Math.round(seconds * 1000);
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    const s = Math.floor((ms % 60_000) / 1000);
    const pad = (value: number, width = 2) => String(value).padStart(width, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
  };
  const cues: string[] = [];
  order.forEach((shot, index) => {
    if (!shot.line.trim()) return;
    const start = index * shotSeconds + 0.3;
    cues.push(`${cues.length + 1}\n${stamp(start)} --> ${stamp(start + shotSeconds - 0.6)}\n${shot.line.trim()}\n`);
  });
  return cues.join('\n');
}

function chapterStampOf(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const m = Math.floor(whole / 60);
  return `${String(m).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}
