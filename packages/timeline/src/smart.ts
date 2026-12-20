import { coverScale, itemEnd, type CaptionItem, type CaptionWord, type Keyframe, type MediaItem, type Timeline } from '@homelab/shared';
import { findItem, itemsOnTrack, makeId, split } from './ops.js';

/**
 * The edits an analysis produces: silence cuts, scene and beat cuts, captions
 * from a transcript, a reframe path. Each takes what a Job answered and turns
 * it into ordinary timeline edits — the timeline never learns a tool exists.
 */

// ---- Snapping ----

export interface SnapOptions {
  playhead?: number;
  /** Items whose edges are not candidates — the ones being dragged. */
  exclude?: ReadonlySet<string>;
  includeMarkers?: boolean;
}

/** Every frame worth snapping to: item edges, the playhead, markers, zero. */
export function snapCandidates(timeline: Timeline, options: SnapOptions = {}): number[] {
  const out = new Set<number>([0]);
  for (const item of timeline.items) {
    if (options.exclude?.has(item.id)) continue;
    out.add(item.from);
    out.add(itemEnd(item));
  }
  if (options.playhead !== undefined) out.add(Math.round(options.playhead));
  if (options.includeMarkers !== false) for (const m of timeline.markers) out.add(m.frame);
  return [...out].sort((a, b) => a - b);
}

/** The candidate nearest `frame` within `threshold`, else `frame` unchanged. */
export function snapFrame(frame: number, candidates: readonly number[], threshold: number): { frame: number; snapped: boolean } {
  let best = frame;
  let bestDistance = threshold + 1;
  for (const c of candidates) {
    const d = Math.abs(c - frame);
    if (d <= threshold && d < bestDistance) {
      best = c;
      bestDistance = d;
    }
  }
  return { frame: Math.round(best), snapped: bestDistance <= threshold };
}

// ---- Keep-ranges: silence removal ----

export interface Range {
  start: number;
  end: number;
}

/**
 * Keeps only the given stretches of a media item's *source* (seconds), packed
 * back to back from where the item starts, and ripples the rest of its track
 * left by what was removed. What `media.analyze` silence answers is exactly
 * this list, so a silence cut is one call.
 */
export function applyKeepRanges(timeline: Timeline, itemId: string, keepSeconds: readonly Range[]): { timeline: Timeline; removedFrames: number } {
  const item = findItem(timeline, itemId);
  if (!item || item.type !== 'media' || item.mediaKind === 'image') return { timeline, removedFrames: 0 };
  const fps = timeline.fps;
  const srcStart = item.sourceInFrames;
  const srcEnd = item.sourceInFrames + item.durationInFrames * item.speed;
  const pieces: { srcIn: number; srcOut: number }[] = [];
  for (const r of [...keepSeconds].sort((a, b) => a.start - b.start)) {
    const a = Math.max(srcStart, Math.round(r.start * fps));
    const b = Math.min(srcEnd, Math.round(r.end * fps));
    if (b - a >= 1) pieces.push({ srcIn: a, srcOut: b });
  }
  if (pieces.length === 0) return { timeline, removedFrames: 0 };
  let cursor = item.from;
  const kept = pieces
    .map((p, index) => {
      const duration = Math.max(1, Math.round((p.srcOut - p.srcIn) / item.speed));
      const piece = {
        ...item,
        id: index === 0 ? item.id : makeId(),
        from: cursor,
        durationInFrames: duration,
        sourceInFrames: Math.round(p.srcIn),
        fadeInFrames: index === 0 ? item.fadeInFrames : 0,
        fadeOutFrames: index === pieces.length - 1 ? item.fadeOutFrames : 0,
        keyframes: {},
      };
      cursor += duration;
      return piece;
    });
  const newLength = cursor - item.from;
  const removed = item.durationInFrames - newLength;
  const oldEnd = itemEnd(item);
  const items = timeline.items
    .filter((i) => i.id !== item.id)
    .map((i) => (i.trackId === item.trackId && i.from >= oldEnd ? { ...i, from: i.from - removed } : i));
  return { timeline: { ...timeline, items: [...items, ...kept] }, removedFrames: removed };
}

// ---- Scene and beat cuts ----

/** Splits one item at each timeline frame inside it. */
export function splitAtFrames(timeline: Timeline, itemId: string, frames: readonly number[]): Timeline {
  let next = timeline;
  let current: string | null = itemId;
  for (const f of [...frames].sort((a, b) => a - b)) {
    if (!current) break;
    const result = split(next, current, f);
    if (result.rightId) {
      next = result.timeline;
      current = result.rightId;
    }
  }
  return next;
}

/**
 * Beat sync: lays the given clips back to back from the first one's start so
 * each cut lands on a beat. A clip is trimmed to end on the first beat at least
 * `minFrames` in; one too short for any beat keeps its length. Beats are
 * timeline frames.
 */
export function cutToBeats(timeline: Timeline, itemIds: readonly string[], beatFrames: readonly number[], minFrames = 8): Timeline {
  const clips = itemIds.map((id) => findItem(timeline, id)).filter((i): i is NonNullable<typeof i> => !!i && i.type === 'media').sort((a, b) => a.from - b.from);
  if (clips.length === 0 || beatFrames.length === 0) return timeline;
  const beats = [...beatFrames].sort((a, b) => a - b);
  let cursor = clips[0]!.from;
  const placed = new Map<string, { from: number; durationInFrames: number }>();
  for (const clip of clips) {
    const max = clip.type === 'media' && clip.mediaKind !== 'image' && clip.sourceDurationInFrames !== undefined
      ? Math.floor((clip.sourceDurationInFrames - clip.sourceInFrames) / clip.speed)
      : Number.POSITIVE_INFINITY;
    const limit = Math.min(max, clip.durationInFrames);
    const beat = beats.find((b) => b - cursor >= minFrames && b - cursor <= limit);
    const duration = beat !== undefined ? beat - cursor : clip.durationInFrames;
    placed.set(clip.id, { from: cursor, durationInFrames: duration });
    cursor += duration;
  }
  const moving = new Set(placed.keys());
  const trackIds = new Set(clips.map((c) => c.trackId));
  // Anything else on those tracks that the new layout would overlap goes after it.
  let items = timeline.items.map((i) => (placed.has(i.id) ? { ...i, ...placed.get(i.id)! } : i));
  for (const trackId of trackIds) {
    const onTrack = items.filter((i) => i.trackId === trackId && !moving.has(i.id) && i.from < cursor && i.from >= clips[0]!.from);
    if (onTrack.length === 0) continue;
    const shift = cursor - Math.min(...onTrack.map((i) => i.from));
    items = items.map((i) => (i.trackId === trackId && !moving.has(i.id) && i.from >= clips[0]!.from ? { ...i, from: i.from + shift } : i));
  }
  return { ...timeline, items };
}

// ---- Captions ----

export interface TimedWord {
  text: string;
  start: number;
  end: number;
}

/**
 * Words with times from segments that have none: each segment's span divided
 * among its words by character count. What `stt` answers when it gives only
 * segment timings.
 */
export function wordsFromSegments(segments: readonly { start: number; end: number; text: string }[]): TimedWord[] {
  const out: TimedWord[] = [];
  for (const seg of segments) {
    const words = seg.text.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    const total = words.reduce((n, w) => n + w.length + 1, 0);
    const span = Math.max(0, seg.end - seg.start);
    let t = seg.start;
    for (const w of words) {
      const d = (span * (w.length + 1)) / total;
      out.push({ text: w, start: t, end: t + d });
      t += d;
    }
  }
  return out;
}

/**
 * Caption items from timed words (seconds, on the timeline): chunks of at most
 * `maxWords`, broken early at sentence ends and at pauses longer than `maxGap`.
 */
export function captionsFromWords(
  words: readonly TimedWord[],
  options: { fps: number; trackId: string; maxWords?: number; maxGap?: number; offsetSeconds?: number; preset?: CaptionItem['preset'] },
): CaptionItem[] {
  const { fps, trackId } = options;
  const maxWords = options.maxWords ?? 3;
  const maxGap = options.maxGap ?? 0.6;
  const offset = options.offsetSeconds ?? 0;
  const chunks: TimedWord[][] = [];
  let current: TimedWord[] = [];
  for (const w of words) {
    const previous = current[current.length - 1];
    const gap = previous ? w.start - previous.end : 0;
    if (current.length >= maxWords || (previous && (gap > maxGap || /[.!?]$/.test(previous.text)))) {
      chunks.push(current);
      current = [];
    }
    current.push(w);
  }
  if (current.length) chunks.push(current);
  const items: CaptionItem[] = [];
  let lastEnd = 0;
  for (const chunk of chunks) {
    const from = Math.max(lastEnd, Math.round((chunk[0]!.start + offset) * fps));
    const end = Math.max(from + 1, Math.round((chunk[chunk.length - 1]!.end + offset) * fps));
    const captionWords: CaptionWord[] = chunk.map((w) => ({
      text: w.text,
      startFrame: Math.max(0, Math.round((w.start + offset) * fps) - from),
      endFrame: Math.max(1, Math.min(end - from, Math.round((w.end + offset) * fps) - from)),
    }));
    items.push({ id: makeId('c'), trackId, type: 'caption', from, durationInFrames: end - from, words: captionWords, preset: options.preset ?? 'bold-centre', position: 0.72 });
    lastEnd = end;
  }
  return items;
}

// ---- Reframe ----

export interface FaceSample {
  /** Seconds into the item. */
  t: number;
  /** Face centre as a fraction of the source frame, 0–1. */
  cx: number;
  cy: number;
}

/**
 * A pan that keeps a face in a frame narrower than its source: the picture is
 * scaled to cover the output and its centre follows the face, smoothed so the
 * camera glides rather than twitching after every detection, and clamped so no
 * edge of the source ever shows. Returns the scale and x/y keyframes.
 */
export function reframeKeyframes(
  samples: readonly FaceSample[],
  source: { width: number; height: number },
  output: { width: number; height: number },
  fps: number,
  smoothing = 0.85,
): { scale: number; x: Keyframe[]; y: Keyframe[] } {
  const scale = coverScale(source, output);
  const contain = Math.min(output.width / source.width, output.height / source.height);
  const shownW = source.width * contain * scale;
  const shownH = source.height * contain * scale;
  const maxX = Math.max(0, (shownW - output.width) / 2);
  const maxY = Math.max(0, (shownH - output.height) / 2);
  const x: Keyframe[] = [];
  const y: Keyframe[] = [];
  let sx: number | undefined;
  let sy: number | undefined;
  for (const s of [...samples].sort((a, b) => a.t - b.t)) {
    sx = sx === undefined ? s.cx : smoothing * sx + (1 - smoothing) * s.cx;
    sy = sy === undefined ? s.cy : smoothing * sy + (1 - smoothing) * s.cy;
    const frame = Math.max(0, Math.round(s.t * fps));
    const px = Math.max(-maxX, Math.min(maxX, -(sx - 0.5) * shownW));
    const py = Math.max(-maxY, Math.min(maxY, -(sy - 0.5) * shownH));
    if (x.length && x[x.length - 1]!.frame === frame) continue;
    x.push({ frame, value: Math.round(px), easing: 'linear' });
    y.push({ frame, value: Math.round(py), easing: 'linear' });
  }
  return { scale, x, y };
}

// ---- Validation ----

export interface TimelineIssue {
  itemId?: string;
  message: string;
}

/** What would make an export fail or surprise: overlaps, orphans, a pending item. */
export function validateTimeline(timeline: Timeline): TimelineIssue[] {
  const issues: TimelineIssue[] = [];
  const trackIds = new Set(timeline.tracks.map((t) => t.id));
  for (const item of timeline.items) {
    if (!trackIds.has(item.trackId)) issues.push({ itemId: item.id, message: 'sits on a track that no longer exists' });
    if (item.type === 'pending') issues.push({ itemId: item.id, message: item.error ? `failed: ${item.error}` : `is still generating (${item.label})` });
  }
  for (const track of timeline.tracks) {
    const items = itemsOnTrack(timeline, track.id);
    for (let i = 1; i < items.length; i += 1) {
      if (items[i]!.from < itemEnd(items[i - 1]!)) issues.push({ itemId: items[i]!.id, message: `overlaps the item before it on ${track.name}` });
    }
  }
  const itemIds = new Set(timeline.items.map((i) => i.id));
  for (const t of timeline.transitions) {
    if (!itemIds.has(t.fromItemId) || !itemIds.has(t.toItemId)) issues.push({ message: `a ${t.type} transition joins an item that is gone` });
  }
  return issues;
}

// ---- Text-based editing ----

/** The transcript words an item actually plays, with their index in the source's transcript. */
export function wordsInItem(item: MediaItem, fps: number): { index: number; text: string; start: number; end: number }[] {
  const from = item.sourceInFrames / fps;
  const to = from + (item.durationInFrames * item.speed) / fps;
  return (item.transcript ?? []).flatMap((w, index) => (w.end > from && w.start < to ? [{ index, ...w }] : []));
}

/**
 * Deleting words is cutting (Descript's idea): the stretches the chosen words
 * cover — merged when they touch — come out of the item's source, and the
 * rest closes up through `applyKeepRanges`. Every piece keeps the transcript,
 * so the text stays editable after the cut.
 */
export function cutWords(timeline: Timeline, itemId: string, wordIndexes: readonly number[], padding = 0.03): { timeline: Timeline; removedFrames: number } {
  const item = findItem(timeline, itemId);
  if (!item || item.type !== 'media' || !item.transcript?.length || wordIndexes.length === 0) return { timeline, removedFrames: 0 };
  const fps = timeline.fps;
  const from = item.sourceInFrames / fps;
  const to = from + (item.durationInFrames * item.speed) / fps;
  const chosen = new Set(wordIndexes);
  const words = item.transcript;
  const removed: Range[] = [];
  for (let i = 0; i < words.length; i += 1) {
    if (!chosen.has(i)) continue;
    // A cut runs from the end of the kept word before to the start of the kept word after,
    // so the pause around deleted words goes too.
    const start = Math.max(from, i > 0 && !chosen.has(i - 1) ? words[i - 1]!.end : words[i]!.start);
    let j = i;
    while (j + 1 < words.length && chosen.has(j + 1)) j += 1;
    const end = Math.min(to, j + 1 < words.length ? words[j + 1]!.start : to);
    removed.push({ start: Math.max(from, start + padding), end: Math.max(start + padding, end - padding) });
    i = j;
  }
  const keep: Range[] = [];
  let cursor = from;
  for (const r of removed.sort((a, b) => a.start - b.start)) {
    if (r.start > cursor) keep.push({ start: cursor, end: r.start });
    cursor = Math.max(cursor, r.end);
  }
  if (to > cursor) keep.push({ start: cursor, end: to });
  return applyKeepRanges(timeline, itemId, keep);
}

// ---- Extend ----

/**
 * The frame an Extend animates from, as `ffmpeg` tool input. A clip that plays
 * to (within a second of) its source's end uses `lastFrame`, which decodes
 * the final second and keeps the last frame it sees: a timestamp seek to
 * "the last frame" lands past the picture on most generated clips, whose
 * video stream stops a few frames before the container's duration — Extend
 * then failed with "ffmpeg produced no output file". A clip trimmed earlier
 * takes the frame a tenth of a second before its cut, safely inside.
 */
export function extendFrameInput(clip: MediaItem, fps: number): { operation: 'lastFrame' } | { operation: 'extractFrame'; atSeconds: number } {
  const endFrame = clip.sourceInFrames + clip.durationInFrames * clip.speed;
  if (clip.sourceDurationInFrames === undefined || clip.sourceDurationInFrames - endFrame <= fps) return { operation: 'lastFrame' };
  return { operation: 'extractFrame', atSeconds: Math.max(0, Math.round((endFrame / fps - 0.1) * 1000) / 1000) };
}
