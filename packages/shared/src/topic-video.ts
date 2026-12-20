/**
 * The shape of every topic's daily Short (docs/ideas-studio.md, Automation):
 * four fifteen-second scenes, cut tight, about a minute in all. Read by
 * the topic briefs, by the scene writer (`ideas.package`) and by the
 * templates, so the three never disagree about how long a video is.
 *
 * Fifteen seconds on Omni 1.2, Flow's longest (operator, 2026-11-07; it was
 * Omni 1.1 at 10 s from 2026-10-03).
 */
export const TOPIC_SCENES = 4;
export const TOPIC_SCENE_SECONDS = 15;

/**
 * Cut from each clip before the join: a generated clip eases in — an
 * image-to-video clip opens on a held still — and eases out, and untrimmed
 * those read as a pause between scenes. At 0.25 s the operator still saw a
 * "time gap between clips" on every showcase channel (2026-10-18), so the
 * head is half a second.
 *
 * The tail depends on the format. A story's next scene is rendered from this
 * clip's exact last frame, so cutting more than a sliver off its end makes
 * the join jump; a showcase or set scene is a new subject, and its clip's
 * settle-and-hold at the end is the gap itself.
 */
export const TOPIC_TRIM_HEAD_SECONDS = 0.5;
export const TOPIC_TRIM_TAIL_SECONDS = 0.15;
export const TOPIC_SHOWCASE_TRIM_TAIL_SECONDS = 0.75;

/**
 * The one model and the one clip length every Flow video uses — no other
 * choice exists (operator, 2026-11-07: "omni 1.2 as 15 sec video, only use
 * it, dont have any other options"). The model is a prefix of the name in
 * Flow's menu ("Omni 1.2 Flash"); the gateway fails rather than downgrade.
 */
export const FLOW_VIDEO_MODEL = 'Omni 1.2';
export const FLOW_VIDEO_SECONDS = 15;
/** The model a topic records — always {@link FLOW_VIDEO_MODEL}. */
export const TOPIC_VIDEO_MODEL = FLOW_VIDEO_MODEL;

/** How long one scene runs in the finished video, once the join has trimmed it. */
export const TOPIC_SCENE_RUNS = TOPIC_SCENE_SECONDS - TOPIC_TRIM_HEAD_SECONDS - TOPIC_TRIM_TAIL_SECONDS;

/**
 * A narrated topic (the operator's VeggieTale, 2026-10-03: "the character does
 * not speak Hindi well and I don't understand the story in 30 seconds"). The
 * video model's own speech in Hindi was poor, so the scenes are rendered with
 * nobody speaking and a narrator tells the story over them — one line per
 * scene, spoken from the scene's start and captioned. A line has to fit its
 * scene: about two and a half words a second, with room to breathe.
 */
export const NARRATION_LEAD_SECONDS = 0.3;
export const NARRATION_MAX_WORDS = 19;

/** The narration's captions as SRT: line N over scene N, starting with its voice. */
export function narrationSrt(lines: readonly string[], sceneSeconds = TOPIC_SCENE_RUNS): string {
  const stamp = (seconds: number) => {
    const ms = Math.round(seconds * 1000);
    const pad = (value: number, width = 2) => String(value).padStart(width, '0');
    return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor((ms % 3_600_000) / 60_000))}:${pad(Math.floor((ms % 60_000) / 1000))},${pad(ms % 1000, 3)}`;
  };
  return lines
    .map((line, index) => ({ line: line.trim(), start: index * sceneSeconds + NARRATION_LEAD_SECONDS, end: (index + 1) * sceneSeconds - 0.2 }))
    .filter((cue) => cue.line)
    .map((cue, index) => `${index + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.line}\n`)
    .join('\n');
}

/**
 * A topic's picture (the operator's call, 2026-10-04: "only LittHam will use
 * Flow, the others a static image with an animated particle effect that suits
 * the theme"). `flow` renders each scene on Flow; `particles` draws each scene
 * as a Gemini still and animates it locally — a slow breathing zoom and a
 * drift of particles over it (`ffmpeg` `particles`) — so the Short spends no
 * Flow credit at all. A row saved before the switch has none and reads `flow`.
 */
export const TOPIC_VISUALS = ['flow', 'particles'] as const;
export type TopicVisual = (typeof TOPIC_VISUALS)[number];

/**
 * The particle looks, drawn by `tools/media/src/particles.ts`. One list, read
 * by the scene writer (which picks the one that suits the episode), the topic
 * pack (each channel's fallback) and the ffmpeg node.
 */
export const PARTICLE_PRESETS = [
  'sparkles',
  'snow',
  'fireflies',
  'bubbles',
  'petals',
  'embers',
  'leaves',
  'rain',
  'stars',
  'bokeh',
] as const;
export type ParticlePreset = (typeof PARTICLE_PRESETS)[number];

/** What each look suits, for the scene writer's prompt. */
export const PARTICLE_PRESET_HINTS: Record<ParticlePreset, string> = {
  sparkles: 'magic, glass, crystal, jewellery, celebration',
  snow: 'winter, cold, calm, cosy',
  fireflies: 'night, forest, nature, wonder',
  bubbles: 'water, sea, soap, playful, food and drink',
  petals: 'romance, spring, gardens, gentle stories',
  embers: 'fire, cooking, festivals, drama, mystery',
  leaves: 'autumn, wild animals, outdoors, adventure',
  rain: 'sad, rainy, city, monsoon, lofi',
  stars: 'space, dreams, bedtime, songs at night',
  bokeh: 'cities, parties, warm light, music, anything else',
};

/** A preset, or the fallback when a model answered with something that is not one. */
export function particlePresetOf(value: unknown, fallback: ParticlePreset = 'bokeh'): ParticlePreset {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return (PARTICLE_PRESETS as readonly string[]).includes(key) ? (key as ParticlePreset) : fallback;
}

/** The soundtrack a particle topic gets when it names none: the narrator has to be heard over it. */
export const PARTICLE_DEFAULT_MUSIC_BED =
  'A warm, gentle instrumental that suits the scenes, no vocals, steady and quiet enough to narrate over.';

/** The narrator a particle topic gets when it names none, by its language. */
export function particleNarratorFor(language: string): string {
  return /hindi/i.test(language) ? 'hm_omega' : 'af_heart';
}

/**
 * What a topic's switches come to once its `visual` is applied. A particle
 * Short is a still, so it has no sound of its own: it always has a music bed
 * and a narrator (the operator's "narrator + music", 2026-10-04), and its
 * scenes are always drawn as stills first. A Flow topic keeps what it set.
 */
export function topicSwitches(topic: {
  visual?: TopicVisual | undefined;
  particles?: ParticlePreset | undefined;
  musicBed?: string | undefined;
  narrator?: string | undefined;
  stills?: boolean | undefined;
  language?: string | undefined;
}): { visual: TopicVisual; particles: ParticlePreset; musicBed: string; narrator: string; stills: boolean } {
  const visual = topic.visual ?? 'flow';
  const particles = topic.particles ?? 'bokeh';
  if (visual === 'flow') {
    return { visual, particles, musicBed: topic.musicBed?.trim() ?? '', narrator: topic.narrator?.trim() ?? '', stills: topic.stills ?? false };
  }
  return {
    visual,
    particles,
    musicBed: topic.musicBed?.trim() || PARTICLE_DEFAULT_MUSIC_BED,
    narrator: topic.narrator?.trim() || particleNarratorFor(topic.language ?? 'English'),
    stills: true,
  };
}

/** What a story scene keeps once the join has cut it. */
const REEL_SCENE_KEEPS = TOPIC_SCENE_SECONDS - TOPIC_TRIM_HEAD_SECONDS - TOPIC_TRIM_TAIL_SECONDS;
/** The shortest and longest a reel-led video is made, whatever the source runs. */
export const REEL_LENGTH_MIN_SECONDS = 12;
export const REEL_LENGTH_MAX_SECONDS = 57;

/**
 * A video as long as the reel it came from (operator, 2026-10-24): the scene
 * count and the range each video's beats must land in. 2–6 fifteen-second
 * scenes, the range the source's length ±10 %, held to what that many scenes
 * can run. Null when the length is unknown — the caller keeps four scenes.
 */
export function reelLengthOf(seconds: number | null | undefined): { sceneCount: number; minSeconds: number; maxSeconds: number } | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  const target = Math.min(REEL_LENGTH_MAX_SECONDS, Math.max(REEL_LENGTH_MIN_SECONDS, seconds));
  const sceneCount = Math.min(6, Math.max(2, Math.ceil(target / REEL_SCENE_KEEPS)));
  const maxSeconds = Math.min(Math.floor(sceneCount * REEL_SCENE_KEEPS), Math.round(target * 1.1));
  const minSeconds = Math.min(maxSeconds, Math.max(sceneCount * 6, Math.round(target * 0.9)));
  return { sceneCount, minSeconds, maxSeconds };
}

export const CAPTION_STYLES = ['bold-centre', 'bottom', 'capcut'] as const;
export type CaptionStyle = (typeof CAPTION_STYLES)[number];

/** The source's caption look, in words, as the ffmpeg node's style. */
export function captionStyleOf(look: string | null | undefined): CaptionStyle {
  const words = (look ?? '').toLowerCase();
  if (/word[- ]by[- ]word|karaoke|highlight|one word|few words|pop[- ]?up/.test(words)) return 'capcut';
  if (/bottom|subtitle|lower third/.test(words)) return 'bottom';
  return 'bold-centre';
}

/**
 * One caption per scene as SRT, each over its own scene's kept seconds — the
 * story's own beat lengths when it chose them, else whole scenes.
 */
export function sceneCaptionsSrt(lines: readonly string[], keptSeconds: readonly number[] = []): string {
  const stamp = (seconds: number) => {
    const ms = Math.max(0, Math.round(seconds * 1000));
    const pad = (value: number, width = 2) => String(value).padStart(width, '0');
    return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor((ms % 3_600_000) / 60_000))}:${pad(Math.floor((ms % 60_000) / 1000))},${pad(ms % 1000, 3)}`;
  };
  let start = 0;
  const cues: Array<{ line: string; start: number; end: number }> = [];
  lines.forEach((raw, index) => {
    const length = keptSeconds[index] && keptSeconds[index]! > 1 ? keptSeconds[index]! : TOPIC_SCENE_RUNS;
    const line = raw.trim();
    if (line) cues.push({ line, start: start + NARRATION_LEAD_SECONDS, end: start + length - 0.2 });
    start += length;
  });
  return cues.map((cue, index) => `${index + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.line}\n`).join('\n');
}
