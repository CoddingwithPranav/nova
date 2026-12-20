import { CAPTION_DESIGNS, captionFrame, fontOf, weightFor, type CaptionItem, type TextItem, type Timeline } from '@homelab/shared';

/**
 * Text and captions for the ffmpeg path, as one Advanced SubStation file that
 * libass burns over the cut (docs/editor.md, Export). Chromium paints a 1080p
 * frame about once a second on nova's two cores; libass draws the same words
 * at encode speed. What it cannot match — a typewriter, keyframed or rotated
 * text — `assSupports` refuses, and those timelines stay on Remotion.
 *
 * Positions follow `TimelineComposition`: a text item is centred at the
 * frame's centre plus its transform, a caption line centred at `position` of
 * the height, its size a 22nd of the height. The faces are the TTFs in
 * `fonts/` — the same files the Player and the Remotion export load — handed
 * to libass as its `fontsdir`.
 */

/** Captions' face — Inter, like the Player's, from the fonts the lab ships. */
export const ASS_FONT = 'Inter';

/** Null when libass can draw this item as the Player does; otherwise why not. */
export function assSupports(item: TextItem | CaptionItem): string | null {
  if (item.type === 'caption') return null;
  if (Object.values(item.keyframes).some((k) => (k?.length ?? 0) > 0)) return 'a title is keyframed';
  if (item.transform.rotation !== 0) return 'a title is rotated';
  if (item.style.animation === 'typewriter') return 'a title types itself in';
  return null;
}

/** `#rrggbb` or `#rrggbbaa` → ASS `&HAABBGGRR&` (ASS alpha is transparency). */
export function assColour(css: string | undefined, fallback = '&H00FFFFFF&'): string {
  const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec((css ?? '').trim());
  if (!m) return fallback;
  const [r, g, b] = [m[1]!.slice(0, 2), m[1]!.slice(2, 4), m[1]!.slice(4, 6)];
  const alpha = m[2] ? (255 - parseInt(m[2], 16)).toString(16).padStart(2, '0') : '00';
  return `&H${alpha}${b}${g}${r}&`.toUpperCase();
}

/** Seconds → `h:mm:ss.cc`. */
export function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

/** Text for a Dialogue line: braces and backslashes are ASS syntax, newlines are `\N`. */
function escape(text: string): string {
  return text.replace(/\\/g, '⧵').replace(/[{}]/g, (c) => (c === '{' ? '(' : ')')).replace(/\r?\n/g, '\\N');
}

const alphaOf = (opacity: number): string => Math.round((1 - Math.max(0, Math.min(1, opacity))) * 255).toString(16).padStart(2, '0').toUpperCase();

function textLine(item: TextItem, t: Timeline): string {
  const fps = t.fps;
  const start = item.from / fps;
  const end = (item.from + item.durationInFrames) / fps;
  const cx = Math.round(t.width / 2 + item.transform.x);
  const cy = Math.round(t.height / 2 + item.transform.y);
  const s = item.style;
  const scale = Math.round(item.transform.scale * 100);
  const font = fontOf(s.font);
  const tags = [
    `\\an5`,
    `\\fn${font.family}`,
    `\\fs${Math.round(s.size * font.assScale)}`,
    `\\fscx${scale}\\fscy${scale}`,
    `\\b${weightFor(font.family, s.weight)}`,
    `\\i${s.italic ? 1 : 0}`,
    `\\c${assColour(s.color)}`,
  ];
  if (s.letterSpacing) tags.push(`\\fsp${s.letterSpacing}`);
  const glow = s.shadow && s.shadow.x === 0 && s.shadow.y === 0 ? s.shadow : null;
  if (s.background) tags.push(`\\3c${assColour(s.background, '&H80000000&')}`, `\\bord${Math.round(s.size * 0.18)}`);
  else if (glow) {
    // A glow is a soft outline in the glow's colour, as wide as the glow asks.
    tags.push(`\\3c${assColour(glow.color)}`, `\\bord${Math.max(Math.round(s.strokeWidth / 2), Math.round(glow.blur / 3))}`, `\\blur${Math.round(glow.blur / 2)}`);
  }
  // CSS centres a stroke on the glyph's edge; libass draws it all outside — half the width.
  else if (s.strokeWidth > 0) tags.push(`\\3c${assColour(s.stroke, '&H00000000&')}`, `\\bord${Math.max(1, Math.round(s.strokeWidth / 2))}`);
  else tags.push('\\bord0');
  if (s.shadow && !glow) {
    tags.push(`\\4c${assColour(s.shadow.color, '&H00000000&')}`, `\\xshad${s.shadow.x}`, `\\yshad${s.shadow.y}`);
    // libass blurs the letters themselves when a title has no outline (a hazy
    // title, compared frame by frame against the Player), so such a title keeps
    // a crisp drop shadow; an outlined one blurs its outline and shadow.
    if (s.shadow.blur > 0 && (s.strokeWidth > 0 || s.background)) tags.push(`\\blur${Math.max(1, Math.round(s.shadow.blur / 4))}`);
  }
  if (item.transform.opacity < 1) tags.push(`\\alpha&H${alphaOf(item.transform.opacity)}&`);
  switch (s.animation) {
    case 'fade':
      tags.push(`\\pos(${cx},${cy})`, '\\fad(270,0)');
      break;
    case 'pop':
      tags.push(`\\pos(${cx},${cy})`, `\\fscx${Math.round(scale * 0.6)}\\fscy${Math.round(scale * 0.6)}\\t(0,260,\\fscx${scale}\\fscy${scale})`);
      break;
    case 'slide-up':
      tags.push(`\\move(${cx},${cy + 80},${cx},${cy},0,330)`, '\\fad(330,0)');
      break;
    default:
      tags.push(`\\pos(${cx},${cy})`);
  }
  const style = s.background ? 'Box' : 'Default';
  return `Dialogue: 1,${assTime(start)},${assTime(end)},${style},,0,0,0,,{${tags.join('')}}${escape(s.uppercase ? item.text.toUpperCase() : item.text)}`;
}

function captionLines(item: CaptionItem, t: Timeline): string[] {
  const fps = t.fps;
  const d = CAPTION_DESIGNS[item.preset];
  const size = Math.round(t.height * d.size);
  const x = Math.round(t.width / 2);
  const y = Math.round(item.position * t.height);
  const style = d.box ? 'Box' : 'Default';
  const head = [`\\an5\\pos(${x},${y})`, `\\fn${fontOf(d.font).family}`, `\\fs${Math.round(size * fontOf(d.font).assScale)}`, `\\b${weightFor(d.font, d.weight)}`, `\\i${d.italic ? 1 : 0}`, `\\c${assColour(d.color)}`];
  if (d.box) head.push(`\\3c${assColour(d.box, '&H59000000&')}`, `\\bord${Math.round(size * 0.25)}`);
  else if (d.glow) head.push(`\\3c${assColour(d.glow)}`, `\\bord${Math.max(2, Math.round(size * 0.12))}`, `\\blur${Math.round(size * 0.15)}`);
  else if (d.stroke && d.strokeWidth) head.push(`\\3c${assColour(d.stroke)}`, `\\bord${Math.max(1, Math.round((size * d.strokeWidth) / 2))}`);
  else head.push('\\bord0');
  if (d.shadow) head.push(`\\4c${assColour(d.shadow.color, '&H80000000&')}`, `\\xshad${d.shadow.x}`, `\\yshad${d.shadow.y}`);
  const base = `{${head.join('')}}`;
  const text = (w: string) => escape(d.uppercase ? w.toUpperCase() : w);
  const from = item.from / fps;
  const popTag = d.pop ? '{\\fscx82\\fscy82\\t(0,180,\\fscx100\\fscy100)}' : '';
  // The spoken word's own look, then back to the line's.
  const on = (w: string): string => {
    const tags = [d.activeColor ? `\\c${assColour(d.activeColor)}` : '', d.activeBox ? `\\3c${assColour(d.activeBox)}\\bord${Math.round(size * 0.22)}\\blur0` : '', '\\fscx110\\fscy110'].join('');
    const back = [`\\c${assColour(d.color)}`, head.find((h) => h.startsWith('\\3c')) ?? '', head.find((h) => h.startsWith('\\bord')) ?? '', d.glow ? `\\blur${Math.round(size * 0.15)}` : '', '\\fscx100\\fscy100'].join('');
    return `{${tags}}${text(w)}{${back}}`;
  };
  if (d.mode === 'line' || item.words.length === 0) {
    return [`Dialogue: 2,${assTime(from)},${assTime((item.from + item.durationInFrames) / fps)},${style},,0,0,0,,${base}${popTag}${item.words.map((w) => text(w.text)).join(' ')}`];
  }
  // One line per stretch between word boundaries, drawn as captionFrame says.
  const cuts = [...new Set([0, item.durationInFrames, ...item.words.flatMap((w) => [w.startFrame, w.endFrame])])].filter((f) => f >= 0 && f <= item.durationInFrames).sort((a, b) => a - b);
  const lines: string[] = [];
  let lastActive = -2;
  for (let i = 0; i < cuts.length - 1; i += 1) {
    const a = cuts[i]!;
    const b = cuts[i + 1]!;
    if (b <= a) continue;
    const { shown, active } = captionFrame(item.words, d.mode, a);
    if (shown.length === 0) continue;
    const body = d.mode === 'word' ? text(item.words[shown[0]!]!.text) : shown.map((index) => (index === active ? on(item.words[index]!.text) : text(item.words[index]!.text))).join(' ');
    const pop = d.mode === 'word' ? (active !== lastActive ? popTag : '') : i === 0 ? popTag : '';
    lastActive = active;
    lines.push(`Dialogue: 2,${assTime(from + a / fps)},${assTime(from + b / fps)},${style},,0,0,0,,${base}${pop}${body}`);
  }
  return lines;
}

/** The whole .ass document for a timeline's visible text and captions, or null when it has none. */
export function buildAss(timeline: Timeline): string | null {
  const hidden = new Set(timeline.tracks.filter((t) => t.hidden).map((t) => t.id));
  const items = timeline.items.filter((i): i is TextItem | CaptionItem => (i.type === 'text' || i.type === 'caption') && !hidden.has(i.trackId));
  if (items.length === 0) return null;
  const margin = Math.round(timeline.width * 0.06);
  const style = (name: string, borderStyle: number) =>
    `Style: ${name},${ASS_FONT},72,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,${borderStyle},6,0,5,${margin},${margin},0,1`;
  // Later tracks draw on top, as in the composition.
  const order = new Map(timeline.tracks.map((t, i) => [t.id, i]));
  const sorted = [...items].sort((a, b) => (order.get(a.trackId) ?? 0) - (order.get(b.trackId) ?? 0) || a.from - b.from);
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${timeline.width}`,
    `PlayResY: ${timeline.height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    style('Default', 1),
    style('Box', 3),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...sorted.flatMap((i) => (i.type === 'text' ? [textLine(i, timeline)] : captionLines(i, timeline))),
    '',
  ].join('\n');
}
