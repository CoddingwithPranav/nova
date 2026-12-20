import { z } from 'zod';

/**
 * A lofi mix (docs/lofi.md): one mood, several distinct instrumental tracks,
 * one recurring character in a scene that loops under them. Planned as data by
 * `lofi.plan` and checked here, so a careless plan — two tracks with one
 * title, a tempo outside the band, a prompt that leaves room for a voice — is
 * refused before a minute of music is generated.
 *
 * A mix of separate tracks, never one long piece: a single AI generation that
 * long drifts and repeats, which is what YouTube's 2025 "inauthentic content"
 * rule demonetises (the operator's call, 2026-10-02).
 */

/** How many tracks a mix has when nothing says otherwise. Set by the measured length of one generated track. */
export const LOFI_TRACKS = 7;
/** The overlap between two tracks, in seconds. */
export const LOFI_CROSSFADE_SECONDS = 3;
/** Lofi's tempo range; the mix keeps to a narrower band inside it. */
export const LOFI_BPM_RANGE = [65, 92] as const;
/** YouTube normalises playback to about −14 LUFS; a mix mastered louder is turned down, quieter sounds weak. */
export const LOFI_LOUDNESS_LUFS = -14;

export const lofiTrackSchema = z.object({
  title: z.string().trim().min(2).max(60),
  key: z.string().trim().min(1).max(20),
  bpm: z.number().int().min(LOFI_BPM_RANGE[0]).max(LOFI_BPM_RANGE[1]),
  /** The instrument that carries the melody — what makes this track itself. */
  lead: z.string().trim().min(2).max(120),
  texture: z.string().trim().max(400),
  /** 1 (barely there) to 5 (the mix's busiest); the order follows the mix's arc. */
  energy: z.number().int().min(1).max(5),
  /** The full prompt the music model receives. */
  prompt: z.string().trim().min(80).max(2000),
});
export type LofiTrack = z.infer<typeof lofiTrackSchema>;

export const lofiMixSchema = z.object({
  /** One mood per mix — "rainy night study", "sunrise café". */
  mood: z.string().trim().min(3).max(200),
  /** Where the character is this time, in a line. */
  scene: z.string().trim().min(3).max(600),
  bpmLow: z.number().int().min(LOFI_BPM_RANGE[0]).max(LOFI_BPM_RANGE[1]),
  bpmHigh: z.number().int().min(LOFI_BPM_RANGE[0]).max(LOFI_BPM_RANGE[1]),
  /** The family of keys the tracks share, so one flows into the next. */
  keys: z.string().trim().min(2).max(240),
  /** The background sound every track carries — rain, café murmur, night insects. */
  ambience: z.string().trim().min(3).max(300),
  tracks: z.array(lofiTrackSchema).min(3).max(12),
  /** A still of the character in this mix's scene, 16:9. */
  scenePrompt: z.string().trim().min(60).max(2000),
  /** The small motion of the 8 s loop: rain on the glass, steam, a page turning. */
  loopPrompt: z.string().trim().min(30).max(1000),
  /** At most a few words, drawn by code on the thumbnail. */
  thumbnailText: z.string().trim().min(2).max(40),
  /** "[mood] lofi — [activity] (20 min)". */
  title: z.string().trim().min(10).max(100),
  description: z.string().trim().min(40).max(4000),
  tags: z.array(z.string().trim().min(2).max(40)).min(3).max(15),
});
export type LofiMix = z.infer<typeof lofiMixSchema>;

/** What every track prompt must say, in the model's own words: an instrumental with nothing sung. */
const INSTRUMENTAL = /\b(no vocals|instrumental)\b/i;

/**
 * What is wrong with a mix plan, as sentences — an empty list when it is fit
 * to generate. The checks are the ones a listener would hear: two tracks with
 * one name, a jump in tempo, a lead instrument used over and over, a voice.
 */
export function lofiMixProblems(mix: LofiMix, expectedTracks: number): string[] {
  const problems: string[] = [];
  if (mix.tracks.length !== expectedTracks) problems.push(`${mix.tracks.length} tracks, not ${expectedTracks}`);
  if (mix.bpmLow > mix.bpmHigh) problems.push(`the tempo band ${mix.bpmLow}–${mix.bpmHigh} runs backwards`);
  if (mix.bpmHigh - mix.bpmLow > 12) problems.push(`the tempo band ${mix.bpmLow}–${mix.bpmHigh} is too wide for one mood`);
  const titles = mix.tracks.map((track) => track.title.trim().toLowerCase());
  if (new Set(titles).size < titles.length) problems.push('two tracks share a title');
  mix.tracks.forEach((track, index) => {
    if (track.bpm < mix.bpmLow || track.bpm > mix.bpmHigh) problems.push(`track ${index + 1} is ${track.bpm} BPM, outside ${mix.bpmLow}–${mix.bpmHigh}`);
    if (!INSTRUMENTAL.test(track.prompt) || !/no (vocals|singing)/i.test(track.prompt)) problems.push(`track ${index + 1}'s prompt does not rule out vocals`);
  });
  const leads = mix.tracks.map((track) => track.lead.trim().toLowerCase());
  const mostUsed = Math.max(...leads.map((lead) => leads.filter((other) => other === lead).length));
  if (mostUsed > Math.ceil(mix.tracks.length / 3)) problems.push('one lead instrument carries too many tracks — each track needs its own voice');
  return problems;
}

/** "03:07" or "1:02:45" — YouTube's chapter format. */
export function chapterStamp(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * The description's chapter list, from each track's real length: a crossfade
 * starts the next track `crossfade` seconds before the last one ends, so each
 * start is the running total less the overlaps so far. YouTube needs the
 * first chapter at 00:00 and at least three.
 */
export function chapterLines(tracks: ReadonlyArray<{ title: string; seconds: number }>, crossfade: number): string[] {
  let start = 0;
  return tracks.map((track, index) => {
    const line = `${chapterStamp(start)} ${track.title}`;
    start += track.seconds - (index < tracks.length - 1 ? crossfade : 0);
    return line;
  });
}
