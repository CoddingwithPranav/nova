import { cssFilterOf, durationOf, itemEnd, type MediaItem, type MediaProbe, type Timeline } from '@homelab/shared';
import { assSupports } from './ass.js';

/**
 * The fast path of `editor.render`: a timeline that is only cuts on one
 * picture track plus sound becomes a single ffmpeg filtergraph — minutes
 * faster than driving Chromium through every frame. Anything the filtergraph
 * would draw differently from the Player (text, captions, overlays,
 * keyframes, transforms, crops, colour, transitions, typewriter or
 * keyframed titles) goes to Remotion; plain titles and captions are burned by
 * libass (`ass.ts`)
 * instead: `canUseFfmpeg` is the one place that decides, and it says why not.
 */

export interface SourceFile {
  path: string;
  probe: MediaProbe;
}

export interface CompileOptions {
  timeline: Timeline;
  files: Record<string, SourceFile>;
  output: string;
  quality: 'draft' | 'final';
  format: 'mp4' | 'webm';
  /** The .ass file `buildAss` wrote for this timeline's text and captions, when it has any. */
  assPath?: string;
  /** Where libass finds the fonts the .ass names (`fonts/`). */
  fontsDir?: string;
}

const isDefaultTransform = (i: MediaItem): boolean =>
  i.transform.x === 0 && i.transform.y === 0 && i.transform.scale === 1 && i.transform.rotation === 0 && i.transform.opacity === 1;
const isDefaultLook = (i: MediaItem): boolean =>
  i.crop.left === 0 && i.crop.top === 0 && i.crop.right === 0 && i.crop.bottom === 0 &&
  cssFilterOf(i.filters) === undefined;
const hasKeyframes = (i: MediaItem): boolean => Object.values(i.keyframes).some((k) => (k?.length ?? 0) > 0);

/** Null when ffmpeg alone reproduces the Player exactly; otherwise the first reason it cannot. */
export function whyNotFfmpeg(timeline: Timeline): string | null {
  if (timeline.transitions.length) return 'it has transitions';
  const hidden = new Set(timeline.tracks.filter((t) => t.hidden).map((t) => t.id));
  const trackIndex = (id: string): number => timeline.tracks.findIndex((t) => t.id === id);
  const textTracks = new Set<string>();
  let pictureTrack: string | null = null;
  for (const item of timeline.items) {
    if (item.type === 'pending') return 'an item is still generating';
    if (item.type === 'text' || item.type === 'caption') {
      if (hidden.has(item.trackId)) continue;
      const why = assSupports(item);
      if (why) return why;
      // libass draws over the whole picture; text under a clip only the Player can hide.
      if (pictureTrack && trackIndex(item.trackId) < trackIndex(pictureTrack)) return 'text sits under the picture';
      textTracks.add(item.trackId);
      continue;
    }
    if (item.mediaKind === 'audio') {
      if (hasKeyframes(item)) return 'a sound has volume keyframes';
      continue;
    }
    if (hidden.has(item.trackId)) continue;
    if (pictureTrack && pictureTrack !== item.trackId) return 'pictures are stacked on more than one track';
    if ([...textTracks].some((id) => trackIndex(id) < trackIndex(item.trackId))) return 'text sits under the picture';
    pictureTrack = item.trackId;
    if (!isDefaultTransform(item)) return 'a clip is moved, scaled or rotated';
    if (!isDefaultLook(item)) return 'a clip is cropped or colour-adjusted';
    if (hasKeyframes(item)) return 'a clip has keyframes';
    if (item.mediaKind === 'image' && (item.fadeInFrames || item.fadeOutFrames)) return 'a still fades';
    if (item.mediaKind === 'video' && (item.fadeInFrames || item.fadeOutFrames)) return 'a clip fades';
  }
  return null;
}

/** `atempo` takes 0.5–2 per instance; other speeds are a chain of them. */
export function atempoChain(speed: number): string[] {
  const out: string[] = [];
  let rest = speed;
  while (rest > 2) {
    out.push('atempo=2');
    rest /= 2;
  }
  while (rest < 0.5) {
    out.push('atempo=0.5');
    rest /= 0.5;
  }
  if (Math.abs(rest - 1) > 1e-6) out.push(`atempo=${round(rest)}`);
  return out;
}

const round = (n: number): string => String(Math.round(n * 10000) / 10000);

/** A path inside a filtergraph option: backslash, colon and quote are its syntax. */
const filterPath = (path: string): string => path.replace(/\\/g, '/').replace(/'/g, "\\\\'").replace(/:/g, '\\:');

/** The whole ffmpeg argument list for a timeline `whyNotFfmpeg` accepted. */
export function compileTimeline(options: CompileOptions): string[] {
  const { timeline, files } = options;
  const fps = timeline.fps;
  const W = timeline.width;
  const H = timeline.height;
  const total = durationOf(timeline);
  const seconds = (frames: number): string => round(frames / fps);
  const muted = new Set(timeline.tracks.filter((t) => t.muted).map((t) => t.id));
  const hidden = new Set(timeline.tracks.filter((t) => t.hidden).map((t) => t.id));

  const args: string[] = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats'];
  const filters: string[] = [];
  let inputIndex = 0;

  const addInput = (item: MediaItem): number => {
    const file = files[item.assetId];
    if (!file) throw new Error(`The file for "${item.label ?? item.assetId}" is missing`);
    if (item.mediaKind === 'image') {
      args.push('-loop', '1', '-framerate', String(fps), '-t', seconds(item.durationInFrames), '-i', file.path);
    } else {
      // Input seeking: fast, and frame-accurate with re-encoding.
      args.push('-ss', seconds(item.sourceInFrames), '-t', round((item.durationInFrames * item.speed) / fps), '-i', file.path);
    }
    return inputIndex++;
  };

  // ---- Picture: the one visible track, gaps filled with the background ----
  const pictures = timeline.items
    .filter((i): i is MediaItem => i.type === 'media' && i.mediaKind !== 'audio' && !hidden.has(i.trackId))
    .sort((a, b) => a.from - b.from);
  const segments: string[] = [];
  const background = timeline.background.replace('#', '0x');
  const gap = (frames: number): void => {
    const label = `g${segments.length}`;
    filters.push(`color=c=${background}:s=${W}x${H}:r=${fps}:d=${seconds(frames)},format=yuv420p,setsar=1[${label}]`);
    segments.push(`[${label}]`);
  };
  const inputOf = new Map<string, number>();
  let cursor = 0;
  for (const item of pictures) {
    if (item.from > cursor) gap(item.from - cursor);
    const index = addInput(item);
    inputOf.set(item.id, index);
    const label = `v${segments.length}`;
    const speed = item.mediaKind === 'video' && item.speed !== 1 ? `setpts=(PTS-STARTPTS)/${round(item.speed)},` : 'setpts=PTS-STARTPTS,';
    filters.push(
      `[${index}:v]${speed}scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${background},setsar=1,fps=${fps},format=yuv420p,trim=duration=${seconds(item.durationInFrames)},setpts=PTS-STARTPTS[${label}]`,
    );
    segments.push(`[${label}]`);
    cursor = itemEnd(item);
  }
  if (cursor < total) gap(total - cursor);
  if (options.assPath) {
    filters.push(`${segments.join('')}concat=n=${segments.length}:v=1:a=0[vcut]`);
    // Titles and captions, burned by libass over the finished cut.
    const fonts = options.fontsDir ? `:fontsdir='${filterPath(options.fontsDir)}'` : '';
    filters.push(`[vcut]subtitles=filename='${filterPath(options.assPath)}'${fonts}[vout]`);
  } else {
    filters.push(`${segments.join('')}concat=n=${segments.length}:v=1:a=0[vout]`);
  }

  // ---- Sound: every audible item, delayed to its place and mixed ----
  const sounds: string[] = [];
  for (const item of timeline.items) {
    if (item.type !== 'media' || item.mediaKind === 'image' || muted.has(item.trackId) || item.volume === 0) continue;
    if (!files[item.assetId]?.probe.hasAudio) continue;
    const index = inputOf.get(item.id) ?? addInput(item);
    const chain = [`[${index}:a]asetpts=PTS-STARTPTS`, ...atempoChain(item.speed), `volume=${round(item.volume)}`];
    const length = seconds(item.durationInFrames);
    chain.push(`atrim=duration=${length}`);
    if (item.fadeInFrames) chain.push(`afade=t=in:st=0:d=${seconds(item.fadeInFrames)}`);
    if (item.fadeOutFrames) chain.push(`afade=t=out:st=${round((item.durationInFrames - item.fadeOutFrames) / fps)}:d=${seconds(item.fadeOutFrames)}`);
    chain.push('aformat=sample_rates=48000:channel_layouts=stereo');
    const delay = Math.round((item.from / fps) * 1000);
    if (delay > 0) chain.push(`adelay=${delay}|${delay}`);
    const label = `a${sounds.length}`;
    filters.push(`${chain.join(',')}[${label}]`);
    sounds.push(`[${label}]`);
  }
  if (sounds.length === 0) {
    filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${seconds(total)}[aout]`);
  } else {
    filters.push(`${sounds.join('')}amix=inputs=${sounds.length}:normalize=0:duration=longest,apad,atrim=duration=${seconds(total)}[aout]`);
  }

  args.push('-filter_complex', filters.join(';'), '-map', '[vout]', '-map', '[aout]');
  const final = options.quality === 'final';
  if (options.format === 'webm') {
    args.push('-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', final ? '32' : '40', '-deadline', final ? 'good' : 'realtime', '-row-mt', '1', '-c:a', 'libopus', '-b:a', '160k');
  } else {
    args.push('-c:v', 'libx264', '-preset', final ? 'medium' : 'ultrafast', '-crf', final ? '20' : '28', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart');
  }
  args.push('-r', String(fps), '-t', seconds(total), options.output);
  return args;
}
