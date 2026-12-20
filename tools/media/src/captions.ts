/**
 * Caption cues from a script, and the SRT that carries them.
 *
 * A voiceover node returns audio and a length, not word timings, so the cues
 * are spread over the clip in proportion to their words. That is coarse and
 * it is enough: two to four words at a time, each on screen for about the
 * time it takes to say them, is what a Short's captions look like — and a
 * caption that drifts a third of a second is unnoticeable where a caption
 * that is absent is the difference between a watched Short and a scrolled one.
 *
 * Pure, so the timing is tested rather than eyeballed.
 */

export interface Cue {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

const MAX_WORDS_PER_CUE = 4;
const MIN_CUE_SECONDS = 0.6;

/** Splits a script into short cues, timed across `totalSeconds`. */
export function cuesFromText(text: string, totalSeconds: number): Cue[] {
  const words = text
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (words.length === 0 || !(totalSeconds > 0)) return [];

  // Group by sentence first, so a cue never straddles a full stop, then by
  // the word cap within a sentence.
  const groups: string[][] = [];
  let current: string[] = [];
  for (const word of words) {
    current.push(word);
    const endsSentence = /[.!?।]["')\]]?$/.test(word);
    if (current.length >= MAX_WORDS_PER_CUE || endsSentence) {
      groups.push(current);
      current = [];
    }
  }
  if (current.length > 0) groups.push(current);

  // Weight by characters, not words: "extraordinarily" is longer to say than "a".
  const weights = groups.map((group) => group.reduce((total, word) => total + Math.max(1, word.length), 0));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  const cues: Cue[] = [];
  let cursor = 0;
  for (const [index, group] of groups.entries()) {
    const share = (weights[index]! / totalWeight) * totalSeconds;
    const end = index === groups.length - 1 ? totalSeconds : Math.min(totalSeconds, cursor + Math.max(MIN_CUE_SECONDS, share));
    cues.push({ startSeconds: round(cursor), endSeconds: round(end), text: group.join(' ') });
    cursor = end;
  }
  return cues;
}

export function toSrt(cues: readonly Cue[]): string {
  return cues
    .map((cue, index) => `${index + 1}\n${stamp(cue.startSeconds)} --> ${stamp(cue.endSeconds)}\n${cue.text}\n`)
    .join('\n');
}

/** Whether a text is already SRT, rather than a script to be timed. */
export function looksLikeSrt(text: string): boolean {
  return /\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}/.test(text);
}

/**
 * The libass style each preset stands for.
 *
 * `Alignment` here is the *legacy SSA* numbering `force_style` reads, not the
 * ASS numpad one: 2 is bottom centre and 10 (8 + 2) is dead centre — numpad 5
 * lands top-left, verified by rendering a frame. Sizes are in the script's
 * own 384-line reference, which libass scales to the video, so a Short gets a
 * caption a phone can read.
 */
export const SUBTITLE_STYLES = {
  'bold-centre':
    'FontName=Noto Sans,FontSize=22,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2,Shadow=1,Alignment=10,MarginV=0',
  bottom:
    'FontName=Noto Sans,FontSize=18,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2,Shadow=1,Alignment=2,MarginV=60',
  // Drawn by `capcutAss` as a whole .ass file, so there is nothing to force.
  capcut: '',
  none: '',
} as const;
export type SubtitleStyle = keyof typeof SUBTITLE_STYLES;

function stamp(seconds: number): string {
  const whole = Math.floor(seconds);
  const millis = Math.round((seconds - whole) * 1000);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)},${String(millis).padStart(3, '0')}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Cues read back out of SRT text — the film's subtitles arrive as SRT. */
export function parseSrt(srt: string): Cue[] {
  const seconds = (stampText: string) => {
    const m = /(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(stampText);
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]!.padEnd(3, '0')) / 1000 : NaN;
  };
  return srt
    .replace(/\r/g, '')
    .split(/\n\s*\n/)
    .map((block) => {
      const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
      const timing = lines.findIndex((line) => line.includes('-->'));
      if (timing < 0) return null;
      const [from, to] = lines[timing]!.split('-->');
      const text = lines.slice(timing + 1).join(' ').trim();
      const cue = { startSeconds: seconds(from ?? ''), endSeconds: seconds(to ?? ''), text };
      return text && Number.isFinite(cue.startSeconds) && Number.isFinite(cue.endSeconds) && cue.endSeconds > cue.startSeconds ? cue : null;
    })
    .filter((cue): cue is Cue => cue !== null);
}

/**
 * Captions the way CapCut and the lab's own editor draw them (the operator,
 * 2026-10-04: the film's subtitles were "really bad" — a whole sentence in
 * small type sat on screen for nine seconds). Each line becomes chunks of up
 * to three words, timed across how long the line takes to *say* rather than
 * the whole shot; the word being said turns yellow and pops; heavy white type
 * with a thick black outline sits in the lower third. The editor's karaoke
 * look (`CAPTION_DESIGNS.karaoke`), drawn by libass.
 */
export const CAPCUT_WORDS_PER_CHUNK = 3;
/** About how fast a narrator speaks: two and a half words a second, Hindi or English. */
const WORDS_PER_SECOND = 2.5;

export function capcutAss(cues: readonly Cue[], width: number, height: number): string {
  const size = Math.round(height * (width > height ? 0.095 : 0.055));
  const outline = Math.max(3, Math.round(size * 0.11));
  const y = Math.round(height * (width > height ? 0.82 : 0.72));
  const x = Math.round(width / 2);
  const time = (s: number) => {
    const cs = Math.max(0, Math.round(s * 100));
    return `${Math.floor(cs / 360000)}:${String(Math.floor((cs % 360000) / 6000)).padStart(2, '0')}:${String(Math.floor((cs % 6000) / 100)).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
  };
  const clean = (text: string) => text.replace(/\\/g, '').replace(/[{}]/g, '');
  const base = `{\\an5\\pos(${x},${y})\\bord${outline}\\shad${Math.round(outline / 2)}}`;
  const pop = '{\\fscx85\\fscy85\\t(0,120,\\fscx100\\fscy100)}';
  const events: string[] = [];
  for (const cue of cues) {
    const words = clean(cue.text).split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const spoken = Math.min(cue.endSeconds - cue.startSeconds, Math.max(1.2, words.length / WORDS_PER_SECOND));
    // Each word's share of the spoken time, by its length: a long word takes longer to say.
    const weight = words.map((word) => Math.max(2, [...word].length));
    const total = weight.reduce((a, b) => a + b, 0);
    let cursor = cue.startSeconds;
    const timed = words.map((word, index) => {
      const start = cursor;
      cursor += (weight[index]! / total) * spoken;
      return { word, start, end: cursor };
    });
    for (let chunk = 0; chunk < timed.length; chunk += CAPCUT_WORDS_PER_CHUNK) {
      const group = timed.slice(chunk, chunk + CAPCUT_WORDS_PER_CHUNK);
      group.forEach((current, index) => {
        // The last word of a line stays up a beat after it is said, as a reader needs.
        const end = chunk + index === timed.length - 1 ? Math.min(cue.endSeconds, current.end + 0.6) : current.end;
        const body = group
          .map((entry, at) => (at === index ? `{\\c&H0000E6FF&\\fscx110\\fscy110}${entry.word}{\\c&H00FFFFFF&\\fscx100\\fscy100}` : entry.word))
          .join(' ');
        events.push(`Dialogue: 0,${time(current.start)},${time(end)},Default,,0,0,0,,${base}${index === 0 ? pop : ''}${body}`);
      });
    }
  }
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // Noto Sans Black-weight bold; libass falls back to Noto Sans Devanagari for Hindi (fonts-noto-core).
    `Style: Default,Noto Sans,${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,1,0,1,${outline},${Math.round(outline / 2)},5,40,40,0,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}
