import { z } from 'zod';

/**
 * The editor's document (docs/editor.md, ADR 0041). A timeline is data: the
 * dashboard edits it through the pure ops in `@homelab/timeline`, the Player
 * previews it and `editor.render` exports it — all three read this one shape.
 *
 * Shaped after OpenTimelineIO: tracks stacked in z-order, items placed on a
 * track in integer frames. Frames, never seconds — a float timeline drifts a
 * frame at every split, and the renderers think in frames anyway. Media is an
 * artifact id, never a URL: a URL is where the bytes are *today*.
 */

export const TIMELINE_VERSION = 1;

export const TRACK_KINDS = ['video', 'audio', 'text', 'caption', 'overlay'] as const;
export const trackKindSchema = z.enum(TRACK_KINDS);
export type TrackKind = z.infer<typeof trackKindSchema>;

export const ASPECTS = {
  '9:16': { width: 1080, height: 1920 },
  '16:9': { width: 1920, height: 1080 },
  '1:1': { width: 1080, height: 1080 },
  '4:5': { width: 1080, height: 1350 },
} as const;
export type Aspect = keyof typeof ASPECTS;
export const aspectSchema = z.enum(Object.keys(ASPECTS) as [Aspect, ...Aspect[]]);

const frame = z.number().int().min(0);
const id = z.string().min(1).max(64);

export const trackSchema = z.object({
  id,
  kind: trackKindSchema,
  name: z.string().max(60),
  muted: z.boolean().default(false),
  locked: z.boolean().default(false),
  hidden: z.boolean().default(false),
});
export type Track = z.infer<typeof trackSchema>;

export const transformSchema = z.object({
  /** Centre offset from the frame's centre, in output pixels. */
  x: z.number().default(0),
  y: z.number().default(0),
  scale: z.number().min(0.01).max(20).default(1),
  rotation: z.number().default(0),
  opacity: z.number().min(0).max(1).default(1),
});
export type Transform = z.infer<typeof transformSchema>;

/** Fractions of the source cut from each edge, 0–0.95. */
export const cropSchema = z.object({
  left: z.number().min(0).max(0.95).default(0),
  top: z.number().min(0).max(0.95).default(0),
  right: z.number().min(0).max(0.95).default(0),
  bottom: z.number().min(0).max(0.95).default(0),
});
export type Crop = z.infer<typeof cropSchema>;

export const filtersSchema = z.object({
  brightness: z.number().min(0).max(3).default(1),
  contrast: z.number().min(0).max(3).default(1),
  saturation: z.number().min(0).max(3).default(1),
  /** 0 none – 1 full. Optional so a document saved before they existed still reads the same. */
  sepia: z.number().min(0).max(1).default(0),
  grayscale: z.number().min(0).max(1).default(0),
  /** Degrees around the colour wheel. */
  hue: z.number().min(-180).max(180).default(0),
});
export type Filters = z.infer<typeof filtersSchema>;

export const NEUTRAL_FILTERS: Filters = { brightness: 1, contrast: 1, saturation: 1, sepia: 0, grayscale: 0, hue: 0 };

/**
 * CapCut's "Filters" row, as numbers the composition turns into one CSS
 * filter — a look is data, so the Player and the export draw it identically.
 */
export const COLOR_PRESETS: readonly { id: string; label: string; filters: Filters }[] = [
  { id: 'none', label: 'Original', filters: NEUTRAL_FILTERS },
  { id: 'vivid', label: 'Vivid', filters: { ...NEUTRAL_FILTERS, contrast: 1.12, saturation: 1.45 } },
  { id: 'warm', label: 'Warm', filters: { ...NEUTRAL_FILTERS, brightness: 1.04, saturation: 1.15, sepia: 0.22, hue: -8 } },
  { id: 'cool', label: 'Cool', filters: { ...NEUTRAL_FILTERS, saturation: 1.05, hue: 12, brightness: 1.02 } },
  { id: 'vintage', label: 'Vintage', filters: { ...NEUTRAL_FILTERS, contrast: 0.9, saturation: 0.75, sepia: 0.45, brightness: 1.05 } },
  { id: 'fade', label: 'Fade', filters: { ...NEUTRAL_FILTERS, contrast: 0.8, saturation: 0.85, brightness: 1.1 } },
  { id: 'noir', label: 'Noir', filters: { ...NEUTRAL_FILTERS, grayscale: 1, contrast: 1.35, brightness: 0.95 } },
  { id: 'mono', label: 'Mono', filters: { ...NEUTRAL_FILTERS, grayscale: 1 } },
  { id: 'punch', label: 'Punch', filters: { ...NEUTRAL_FILTERS, contrast: 1.3, saturation: 1.25, brightness: 0.97 } },
  { id: 'dream', label: 'Dream', filters: { ...NEUTRAL_FILTERS, brightness: 1.12, contrast: 0.88, saturation: 1.2, hue: -15 } },
];

/** The CSS `filter` for a look, or undefined for the neutral one. */
export function cssFilterOf(f: Filters): string | undefined {
  const parts: string[] = [];
  if (f.brightness !== 1) parts.push(`brightness(${f.brightness})`);
  if (f.contrast !== 1) parts.push(`contrast(${f.contrast})`);
  if (f.saturation !== 1) parts.push(`saturate(${f.saturation})`);
  if (f.sepia) parts.push(`sepia(${f.sepia})`);
  if (f.grayscale) parts.push(`grayscale(${f.grayscale})`);
  if (f.hue) parts.push(`hue-rotate(${f.hue}deg)`);
  return parts.length ? parts.join(' ') : undefined;
}

/** A word of a clip's own speech, in seconds of its *source* — what text-based editing cuts by. */
export const transcriptWordSchema = z.object({
  text: z.string().max(200),
  start: z.number().min(0),
  end: z.number().min(0),
});
export type TranscriptWord = z.infer<typeof transcriptWordSchema>;

export const EASINGS = ['linear', 'ease-in', 'ease-out', 'ease-in-out'] as const;
export const keyframeSchema = z.object({
  /** Relative to the item's own start. */
  frame,
  value: z.number(),
  easing: z.enum(EASINGS).default('linear'),
});
export type Keyframe = z.infer<typeof keyframeSchema>;

export const KEYFRAME_PROPS = ['x', 'y', 'scale', 'rotation', 'opacity', 'volume'] as const;
export type KeyframeProp = (typeof KEYFRAME_PROPS)[number];
export const keyframesSchema = z.partialRecord(z.enum(KEYFRAME_PROPS), z.array(keyframeSchema).max(500));

const itemBase = {
  id,
  trackId: id,
  /** First frame on the timeline. */
  from: frame,
  durationInFrames: z.number().int().min(1),
};

export const MEDIA_KINDS = ['video', 'audio', 'image'] as const;

export const mediaItemSchema = z.object({
  ...itemBase,
  type: z.literal('media'),
  mediaKind: z.enum(MEDIA_KINDS),
  assetId: id,
  /** Frame of the source the item starts at, in timeline fps. */
  sourceInFrames: frame.default(0),
  /** The source's own length in timeline frames, when known — a trim clamps to it. */
  sourceDurationInFrames: z.number().int().min(1).optional(),
  speed: z.number().min(0.1).max(10).default(1),
  volume: z.number().min(0).max(2).default(1),
  fadeInFrames: frame.default(0),
  fadeOutFrames: frame.default(0),
  transform: transformSchema.default({ x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }),
  crop: cropSchema.default({ left: 0, top: 0, right: 0, bottom: 0 }),
  filters: filtersSchema.default({ brightness: 1, contrast: 1, saturation: 1, sepia: 0, grayscale: 0, hue: 0 }),
  keyframes: keyframesSchema.default({}),
  /** Display name, usually the artifact's filename. */
  label: z.string().max(200).optional(),
  /**
   * The source's speech, word by word, once transcribed — the whole source,
   * not just the part this item plays, so every piece a cut makes shares it.
   */
  transcript: z.array(transcriptWordSchema).max(20000).optional(),
  /**
   * What made this clip, when a job did — the prompt, the camera move, the
   * tool and its settings — so the Scenes panel can regenerate it the same way,
   * or with the prompt changed. `scene` is its place in a storyboard.
   */
  origin: z
    .object({
      prompt: z.string().max(4000),
      camera: z.string().max(40).optional(),
      voice: z.string().max(600).optional(),
      toolId: z.string().max(120).optional(),
      input: z.record(z.string(), z.unknown()).optional(),
      scene: z.number().int().min(0).max(99).optional(),
    })
    .optional(),
  /**
   * A song from the Music tab: whose it is and under what terms. `copyrighted`
   * marks the clip © and makes the export warn; a CC `attribution` is listed
   * for the description (docs/editor.md, Music).
   */
  credit: z
    .object({
      title: z.string().max(300),
      artist: z.string().max(300),
      license: z.string().max(60),
      copyrighted: z.boolean(),
      attribution: z.string().max(1000).optional(),
      link: z.string().max(1000).optional(),
    })
    .optional(),
});
export type MediaItem = z.infer<typeof mediaItemSchema>;
export type MediaOrigin = NonNullable<MediaItem['origin']>;

export const TEXT_ANIMATIONS = ['none', 'fade', 'pop', 'slide-up', 'typewriter'] as const;

/**
 * The fonts a title can use (docs/editor.md, Text). The files are open-licence
 * TTFs in `tools/editor-render/fonts/`, served to the Player, loaded into the
 * Remotion export and handed to libass as its fontsdir — so all three draw the
 * same face. `family` is the name inside the file; `weights` what it offers.
 * `assScale` is the file's Windows line height over its em (OS/2 winAscent +
 * winDescent ÷ unitsPerEm): libass sizes a font by that height and CSS by the
 * em, so an ASS \\fs is the CSS size times it — measured, not guessed: without
 * it Anton came out at 58% of the Player's size.
 */
export const TEXT_FONTS = [
  { family: 'Inter', label: 'Inter', assScale: 1.43, files: [{ file: 'Inter.ttf', weight: '100 900' }], weights: [400, 600, 800] },
  { family: 'Montserrat', label: 'Montserrat', assScale: 1.562, files: [{ file: 'Montserrat.ttf', weight: '100 900' }], weights: [400, 700, 900] },
  { family: 'Poppins', label: 'Poppins', assScale: 1.762, files: [{ file: 'Poppins-Bold.ttf', weight: '700' }, { file: 'Poppins-Black.ttf', weight: '900' }], weights: [700, 900] },
  { family: 'Anton', label: 'Anton', assScale: 1.733, files: [{ file: 'Anton-Regular.ttf', weight: '400' }], weights: [400] },
  { family: 'Bebas Neue', label: 'Bebas Neue', assScale: 1.3, files: [{ file: 'BebasNeue-Regular.ttf', weight: '400' }], weights: [400] },
  { family: 'Oswald', label: 'Oswald', assScale: 1.702, files: [{ file: 'Oswald.ttf', weight: '200 700' }], weights: [400, 700] },
  { family: 'Luckiest Guy', label: 'Luckiest Guy', assScale: 1.226, files: [{ file: 'LuckiestGuy-Regular.ttf', weight: '400' }], weights: [400] },
  { family: 'Bangers', label: 'Bangers', assScale: 1.757, files: [{ file: 'Bangers-Regular.ttf', weight: '400' }], weights: [400] },
  { family: 'Righteous', label: 'Righteous', assScale: 1.242, files: [{ file: 'Righteous-Regular.ttf', weight: '400' }], weights: [400] },
  { family: 'Playfair Display', label: 'Playfair Display', assScale: 1.41, files: [{ file: 'PlayfairDisplay.ttf', weight: '400 900' }], weights: [400, 700, 900] },
  { family: 'Lobster', label: 'Lobster', assScale: 1.49, files: [{ file: 'Lobster-Regular.ttf', weight: '400' }], weights: [400] },
  { family: 'Pacifico', label: 'Pacifico', assScale: 1.935, files: [{ file: 'Pacifico-Regular.ttf', weight: '400' }], weights: [400] },
  { family: 'Dancing Script', label: 'Dancing Script', assScale: 1.402, files: [{ file: 'DancingScript.ttf', weight: '400 700' }], weights: [400, 700] },
  { family: 'Caveat', label: 'Caveat', assScale: 1.289, files: [{ file: 'Caveat.ttf', weight: '400 700' }], weights: [400, 700] },
  { family: 'Permanent Marker', label: 'Permanent Marker', assScale: 1.427, files: [{ file: 'PermanentMarker-Regular.ttf', weight: '400' }], weights: [400] },
] as const;
export type TextFont = (typeof TEXT_FONTS)[number];

/** The font a style names, or Inter when it names one the lab does not ship. */
export function fontOf(family: string): TextFont {
  return TEXT_FONTS.find((f) => f.family === family) ?? TEXT_FONTS[0];
}

/** The nearest weight the font offers to the one asked for — a single-weight font draws its one. */
export function weightFor(family: string, weight: number): number {
  const weights = fontOf(family).weights as readonly number[];
  // A tie goes to the heavier face: a title asking for 800 of a 700/900 font wants weight.
  return weights.reduce((best, w) => {
    const d = Math.abs(w - weight) - Math.abs(best - weight);
    return d < 0 || (d === 0 && w > best) ? w : best;
  }, weights[0]!);
}

export const textShadowSchema = z.object({
  color: z.string().max(40).default('#000000'),
  /** Softness in pixels; with no offset this is a glow. */
  blur: z.number().min(0).max(80).default(12),
  x: z.number().min(-60).max(60).default(0),
  y: z.number().min(-60).max(60).default(6),
});
export type TextShadow = z.infer<typeof textShadowSchema>;

export const textStyleSchema = z.object({
  font: z.string().max(80).default('Inter'),
  size: z.number().min(8).max(400).default(72),
  weight: z.number().int().min(100).max(900).default(800),
  color: z.string().max(40).default('#ffffff'),
  stroke: z.string().max(40).default('#000000'),
  strokeWidth: z.number().min(0).max(40).default(6),
  background: z.string().max(40).optional(),
  align: z.enum(['left', 'center', 'right']).default('center'),
  animation: z.enum(TEXT_ANIMATIONS).default('pop'),
  italic: z.boolean().default(false),
  uppercase: z.boolean().default(false),
  /** Extra space between letters, in output pixels. */
  letterSpacing: z.number().min(-10).max(60).default(0),
  /** A drop shadow, or with no offset a glow. */
  shadow: textShadowSchema.optional(),
});
export type TextStyle = z.infer<typeof textStyleSchema>;

/**
 * Ready-made looks for a title (CapCut's text templates): a font, colours,
 * outline, shadow or glow, and an entrance — applied over the item's style.
 */
export const TEXT_LOOKS: readonly { id: string; label: string; style: Partial<TextStyle> }[] = [
  { id: 'classic', label: 'Classic', style: { font: 'Inter', weight: 800, color: '#ffffff', stroke: '#000000', strokeWidth: 6, background: undefined, shadow: undefined, italic: false, uppercase: false, letterSpacing: 0 } },
  { id: 'impact', label: 'Impact', style: { font: 'Anton', weight: 400, color: '#ffffff', stroke: '#000000', strokeWidth: 8, uppercase: true, letterSpacing: 2, shadow: { color: '#000000', blur: 0, x: 6, y: 6 } } },
  { id: 'headline', label: 'Headline', style: { font: 'Bebas Neue', weight: 400, color: '#ffe600', stroke: '#000000', strokeWidth: 0, uppercase: true, letterSpacing: 4, shadow: { color: '#000000', blur: 14, x: 0, y: 6 } } },
  { id: 'neon', label: 'Neon', style: { font: 'Righteous', weight: 400, color: '#ffffff', stroke: '#00e5ff', strokeWidth: 3, shadow: { color: '#00e5ff', blur: 28, x: 0, y: 0 } } },
  { id: 'comic', label: 'Comic', style: { font: 'Bangers', weight: 400, color: '#ffd400', stroke: '#1a1a1a', strokeWidth: 10, letterSpacing: 2, shadow: { color: '#e63946', blur: 0, x: 6, y: 6 } } },
  { id: 'bubble', label: 'Bubble', style: { font: 'Luckiest Guy', weight: 400, color: '#ffffff', stroke: '#ff4fa3', strokeWidth: 10, shadow: { color: '#7a1f55', blur: 0, x: 0, y: 8 } } },
  { id: 'marker', label: 'Marker', style: { font: 'Permanent Marker', weight: 400, color: '#ffffff', stroke: '#000000', strokeWidth: 0, shadow: { color: '#000000', blur: 10, x: 2, y: 4 } } },
  { id: 'elegant', label: 'Elegant', style: { font: 'Playfair Display', weight: 700, italic: true, color: '#fff7e6', stroke: '#000000', strokeWidth: 0, shadow: { color: '#000000', blur: 18, x: 0, y: 4 } } },
  { id: 'script', label: 'Script', style: { font: 'Pacifico', weight: 400, color: '#ffffff', stroke: '#e0457b', strokeWidth: 4 } },
  { id: 'retro', label: 'Retro', style: { font: 'Lobster', weight: 400, color: '#ffcf56', stroke: '#6b2d0f', strokeWidth: 6, shadow: { color: '#6b2d0f', blur: 0, x: 5, y: 5 } } },
  { id: 'label', label: 'Label', style: { font: 'Poppins', weight: 900, color: '#111111', stroke: '#000000', strokeWidth: 0, background: '#ffffffee', uppercase: true, letterSpacing: 1, shadow: undefined } },
  { id: 'hand', label: 'Hand', style: { font: 'Caveat', weight: 700, color: '#ffffff', stroke: '#000000', strokeWidth: 4 } },
];

/** Every font a timeline's text uses — what the renderers load. */
export function fontsUsed(timeline: Pick<Timeline, 'items'>): TextFont[] {
  const families = new Set(timeline.items.flatMap((i) => (i.type === 'text' ? [i.style.font] : i.type === 'caption' ? [CAPTION_DESIGNS[i.preset].font] : [])));
  families.add('Inter');
  return TEXT_FONTS.filter((f) => families.has(f.family));
}

export const textItemSchema = z.object({
  ...itemBase,
  type: z.literal('text'),
  text: z.string().max(2000),
  style: textStyleSchema.default(textStyleSchema.parse({})),
  transform: transformSchema.default({ x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }),
  keyframes: keyframesSchema.default({}),
});
export type TextItem = z.infer<typeof textItemSchema>;

export const CAPTION_PRESETS = ['bold-centre', 'karaoke', 'subtitle', 'boxed', 'highlight', 'neon', 'reveal', 'one-word', 'comic', 'minimal', 'retro', 'fire'] as const;
export type CaptionPreset = (typeof CAPTION_PRESETS)[number];

/**
 * A caption design as data (docs/editor.md, Auto captions): the Player, the
 * Remotion export and libass all read these, so a design is written once.
 * Sizes are fractions of the frame height; `mode` says how the spoken word
 * shows — the whole line, the word coloured (karaoke), boxed (highlight),
 * words appearing as said (reveal), or one word at a time.
 */
export interface CaptionDesign {
  label: string;
  font: string;
  weight: number;
  /** Text height as a fraction of the frame's height. */
  size: number;
  color: string;
  /** The spoken word's colour, for karaoke / highlight / reveal. */
  activeColor?: string;
  /** A box behind the spoken word (highlight). */
  activeBox?: string;
  stroke?: string;
  /** Outline as a fraction of the text size. */
  strokeWidth?: number;
  /** A box behind the whole line. */
  box?: string;
  glow?: string;
  shadow?: { color: string; x: number; y: number };
  uppercase: boolean;
  italic?: boolean;
  mode: 'line' | 'karaoke' | 'highlight' | 'reveal' | 'word';
  /** Each line (or word) pops in. */
  pop: boolean;
}

export const CAPTION_DESIGNS: Record<CaptionPreset, CaptionDesign> = {
  'bold-centre': { label: 'Bold', font: 'Inter', weight: 800, size: 1 / 22, color: '#ffffff', stroke: '#000000', strokeWidth: 0.11, uppercase: true, mode: 'line', pop: true },
  karaoke: { label: 'Karaoke', font: 'Inter', weight: 800, size: 1 / 22, color: '#ffffff', activeColor: '#ffe600', stroke: '#000000', strokeWidth: 0.11, uppercase: true, mode: 'karaoke', pop: true },
  subtitle: { label: 'Subtitle', font: 'Inter', weight: 600, size: 1 / 31, color: '#ffffff', box: '#000000a6', uppercase: false, mode: 'line', pop: false },
  boxed: { label: 'Boxed', font: 'Poppins', weight: 900, size: 1 / 24, color: '#ffffff', box: '#000000a6', uppercase: true, mode: 'line', pop: true },
  highlight: { label: 'Highlight', font: 'Poppins', weight: 900, size: 1 / 23, color: '#ffffff', activeColor: '#111111', activeBox: '#7cff4f', stroke: '#000000', strokeWidth: 0.08, uppercase: true, mode: 'highlight', pop: true },
  neon: { label: 'Neon', font: 'Righteous', weight: 400, size: 1 / 21, color: '#ffffff', activeColor: '#ff4fe0', stroke: '#00e5ff', strokeWidth: 0.05, glow: '#00e5ff', uppercase: false, mode: 'karaoke', pop: false },
  reveal: { label: 'Reveal', font: 'Montserrat', weight: 900, size: 1 / 22, color: '#ffffff', activeColor: '#4fd1ff', stroke: '#000000', strokeWidth: 0.1, uppercase: true, mode: 'reveal', pop: false },
  'one-word': { label: 'One word', font: 'Anton', weight: 400, size: 1 / 12, color: '#ffffff', stroke: '#000000', strokeWidth: 0.08, shadow: { color: '#000000', x: 0, y: 8 }, uppercase: true, mode: 'word', pop: true },
  comic: { label: 'Comic', font: 'Bangers', weight: 400, size: 1 / 18, color: '#ffd400', activeColor: '#ffffff', stroke: '#1a1a1a', strokeWidth: 0.12, shadow: { color: '#e63946', x: 5, y: 5 }, uppercase: true, mode: 'karaoke', pop: true },
  minimal: { label: 'Minimal', font: 'Montserrat', weight: 500, size: 1 / 30, color: '#ffffff', shadow: { color: '#000000b3', x: 0, y: 3 }, uppercase: false, mode: 'reveal', pop: false },
  retro: { label: 'Retro', font: 'Lobster', weight: 400, size: 1 / 20, color: '#ffcf56', activeColor: '#ffffff', stroke: '#6b2d0f', strokeWidth: 0.08, shadow: { color: '#6b2d0f', x: 4, y: 4 }, uppercase: false, mode: 'karaoke', pop: true },
  fire: { label: 'Fire', font: 'Luckiest Guy', weight: 400, size: 1 / 20, color: '#ffffff', activeColor: '#ff7a00', stroke: '#2b0a00', strokeWidth: 0.12, glow: '#ff3d00', uppercase: true, mode: 'karaoke', pop: true },
};

/** Which caption words are shown at `frame` into the item, and which one is being said. */
export function captionFrame(words: readonly CaptionWord[], mode: CaptionDesign['mode'], frame: number): { shown: number[]; active: number } {
  const active = words.findIndex((w) => frame >= w.startFrame && frame < w.endFrame);
  if (mode === 'word') {
    // The word being said, or the last one said while between words.
    let current = active;
    if (current < 0) for (let i = 0; i < words.length; i += 1) if (words[i]!.startFrame <= frame) current = i;
    return { shown: current >= 0 ? [current] : [], active: current };
  }
  if (mode === 'reveal') return { shown: words.map((_, i) => i).filter((i) => words[i]!.startFrame <= frame), active };
  return { shown: words.map((_, i) => i), active };
}
export const captionWordSchema = z.object({
  text: z.string().max(200),
  /** Relative to the item's own start. */
  startFrame: frame,
  endFrame: frame,
});
export type CaptionWord = z.infer<typeof captionWordSchema>;

export const captionItemSchema = z.object({
  ...itemBase,
  type: z.literal('caption'),
  words: z.array(captionWordSchema).max(2000),
  preset: z.enum(CAPTION_PRESETS).default('bold-centre'),
  /** Vertical position as a fraction of height, 0 top – 1 bottom. */
  position: z.number().min(0).max(1).default(0.72),
});
export type CaptionItem = z.infer<typeof captionItemSchema>;

export const PENDING_KINDS = ['generate', 'extend', 'music', 'voice', 'shot', 'other'] as const;
/**
 * Work still happening: an AI action's Job, shown on the track where its
 * result will land. The job ids are on the item so a reload resumes watching
 * rather than forgetting — the work is a Job and outlives the tab.
 */
export const pendingItemSchema = z.object({
  ...itemBase,
  type: z.literal('pending'),
  kind: z.enum(PENDING_KINDS),
  label: z.string().max(200),
  jobIds: z.array(z.string()).max(8).default([]),
  /** What to do with the result when it lands, e.g. the prompt for the second step of an extend. */
  plan: z.record(z.string(), z.unknown()).default({}),
  error: z.string().max(2000).optional(),
});
export type PendingItem = z.infer<typeof pendingItemSchema>;

export const timelineItemSchema = z.discriminatedUnion('type', [mediaItemSchema, textItemSchema, captionItemSchema, pendingItemSchema]);
export type TimelineItem = z.infer<typeof timelineItemSchema>;

export const TRANSITION_TYPES = ['fade', 'slide', 'zoom', 'wipe'] as const;
export const transitionSchema = z.object({
  id,
  fromItemId: id,
  toItemId: id,
  type: z.enum(TRANSITION_TYPES),
  durationInFrames: z.number().int().min(1).max(120),
});
export type Transition = z.infer<typeof transitionSchema>;

export const MARKER_KINDS = ['beat', 'scene', 'note'] as const;
export const markerSchema = z.object({
  frame,
  kind: z.enum(MARKER_KINDS),
  label: z.string().max(120).optional(),
});
export type Marker = z.infer<typeof markerSchema>;

export const timelineSchema = z.object({
  version: z.literal(TIMELINE_VERSION),
  fps: z.number().int().min(1).max(120),
  width: z.number().int().min(16).max(4096),
  height: z.number().int().min(16).max(4096),
  background: z.string().max(40).default('#000000'),
  tracks: z.array(trackSchema).max(40),
  items: z.array(timelineItemSchema).max(5000),
  transitions: z.array(transitionSchema).max(1000).default([]),
  markers: z.array(markerSchema).max(10000).default([]),
});
export type Timeline = z.infer<typeof timelineSchema>;

/** A new, empty timeline: one video, one audio and one text track. */
export function emptyTimeline(aspect: Aspect = '9:16', fps = 30): Timeline {
  const { width, height } = ASPECTS[aspect];
  return {
    version: TIMELINE_VERSION,
    fps,
    width,
    height,
    background: '#000000',
    tracks: [
      { id: 'v1', kind: 'video', name: 'Video 1', muted: false, locked: false, hidden: false },
      { id: 't1', kind: 'text', name: 'Text 1', muted: false, locked: false, hidden: false },
      { id: 'a1', kind: 'audio', name: 'Audio 1', muted: false, locked: false, hidden: false },
    ],
    items: [],
    transitions: [],
    markers: [],
  };
}

export function aspectOf(timeline: Pick<Timeline, 'width' | 'height'>): Aspect | null {
  for (const [key, size] of Object.entries(ASPECTS)) {
    if (size.width === timeline.width && size.height === timeline.height) return key as Aspect;
  }
  return null;
}

// ---- The project row the API stores the document in ----

export const editProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  aspect: z.string(),
  timeline: timelineSchema,
  version: z.number().int(),
  posterArtifactId: z.string().nullable(),
  ideaId: z.string().nullable(),
  lastExportJobId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EditProject = z.infer<typeof editProjectSchema>;

export const editProjectSummarySchema = editProjectSchema.omit({ timeline: true }).extend({
  durationSeconds: z.number(),
  itemCount: z.number().int(),
});
export type EditProjectSummary = z.infer<typeof editProjectSummarySchema>;

export const createEditProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).default('Untitled project'),
  aspect: aspectSchema.default('9:16'),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(60)]).default(30),
  ideaId: z.string().max(64).optional(),
  /** A starting document, e.g. from a storyboard. Its size wins over `aspect`. */
  timeline: timelineSchema.optional(),
});
export type CreateEditProject = z.infer<typeof createEditProjectSchema>;

export const updateEditProjectSchema = z.object({
  /** The version the edit was made against — a stale one is a 409, never a silent overwrite. */
  version: z.number().int().min(0),
  name: z.string().trim().min(1).max(120).optional(),
  timeline: timelineSchema.optional(),
  posterArtifactId: z.string().max(64).nullable().optional(),
});
export type UpdateEditProject = z.infer<typeof updateEditProjectSchema>;

export const exportEditProjectSchema = z.object({
  quality: z.enum(['draft', 'final']).default('final'),
  format: z.enum(['mp4', 'webm']).default('mp4'),
});
export type ExportEditProject = z.infer<typeof exportEditProjectSchema>;

export const EDITOR_RENDER_TOOL_ID = 'editor.render';
export const MEDIA_ANALYZE_TOOL_ID = 'media.analyze';

/** What `GET /artifacts/:id/probe` answers. */
export const mediaProbeSchema = z.object({
  durationSeconds: z.number().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  fps: z.number().nullable(),
  hasVideo: z.boolean(),
  hasAudio: z.boolean(),
});
export type MediaProbe = z.infer<typeof mediaProbeSchema>;

/** What `GET /artifacts/:id/waveform` answers: peak magnitudes 0–1 at `perSecond`. */
export const waveformSchema = z.object({
  perSecond: z.number(),
  peaks: z.array(z.number()),
});
export type Waveform = z.infer<typeof waveformSchema>;

// ---- Reading a timeline — shared by the editor ops, the composition and the export ----

export function itemEnd(item: Pick<TimelineItem, 'from' | 'durationInFrames'>): number {
  return item.from + item.durationInFrames;
}

/** The timeline's length: the end of its last item, at least one frame. */
export function durationOf(timeline: Pick<Timeline, 'items'>): number {
  let end = 1;
  for (const item of timeline.items) end = Math.max(end, itemEnd(item));
  return end;
}

function ease(easing: Keyframe['easing'], t: number): number {
  switch (easing) {
    case 'ease-in':
      return t * t;
    case 'ease-out':
      return 1 - (1 - t) * (1 - t);
    case 'ease-in-out':
      return t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
    default:
      return t;
  }
}

/**
 * A property's value `frame` frames into its item: the keyframes when it has
 * any, else `base`. Held flat before the first and after the last; the easing
 * named on a keyframe shapes the segment leading *out* of it.
 */
export function valueAt(keyframes: readonly Keyframe[] | undefined, frame: number, base: number): number {
  if (!keyframes || keyframes.length === 0) return base;
  const sorted = keyframes.length > 1 ? [...keyframes].sort((a, b) => a.frame - b.frame) : keyframes;
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  if (frame <= first.frame) return first.value;
  if (frame >= last.frame) return last.value;
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (frame >= a.frame && frame <= b.frame) {
      const span = b.frame - a.frame;
      const t = span === 0 ? 1 : (frame - a.frame) / span;
      return a.value + (b.value - a.value) * ease(a.easing, t);
    }
  }
  return last.value;
}

/** Fade envelope 0–1 of a media item at `frame` into it. */
export function fadeAt(item: Pick<MediaItem, 'durationInFrames' | 'fadeInFrames' | 'fadeOutFrames'>, frame: number): number {
  let gain = 1;
  if (item.fadeInFrames > 0 && frame < item.fadeInFrames) gain = Math.min(gain, frame / item.fadeInFrames);
  const fromEnd = item.durationInFrames - frame;
  if (item.fadeOutFrames > 0 && fromEnd < item.fadeOutFrames) gain = Math.min(gain, fromEnd / item.fadeOutFrames);
  return Math.max(0, Math.min(1, gain));
}

/** Which track kinds an item may sit on. */
export function trackAccepts(kind: TrackKind, item: Pick<TimelineItem, 'type'> & { mediaKind?: string }): boolean {
  switch (item.type) {
    case 'media':
      return item.mediaKind === 'audio' ? kind === 'audio' : kind === 'video' || kind === 'overlay';
    case 'text':
      return kind === 'text' || kind === 'overlay';
    case 'caption':
      return kind === 'caption' || kind === 'text';
    case 'pending':
      return true;
  }
}

/** The scale at which a `src`-sized picture fitted *contain* into `out` covers it. 1 = contain. */
export function coverScale(src: { width: number; height: number }, out: { width: number; height: number }): number {
  const contain = Math.min(out.width / src.width, out.height / src.height);
  return Math.max(out.width / (src.width * contain), out.height / (src.height * contain));
}

/** Reads a trending song's feel and writes an original prompt and lyrics in its spirit (Music tab). */
export const MUSIC_INSPIRE_TOOL_ID = 'music.inspire';
