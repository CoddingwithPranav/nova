import { type EASINGS, type Keyframe, type KeyframeProp, type MediaItem, type TextItem, type Timeline } from '@homelab/shared';
import { findItem } from './ops.js';

/**
 * Keyframes as the editor's inspector edits them (docs/editor.md): one per
 * property per frame, frames relative to the item's start. The composition
 * already interpolates them (`valueAt` in `shared`); these only keep the list
 * tidy — sorted, no two on a frame, none past the item's end.
 */

type Animated = MediaItem | TextItem;
type Easing = (typeof EASINGS)[number];

function animated(timeline: Timeline, itemId: string): Animated | null {
  const item = findItem(timeline, itemId);
  return item && (item.type === 'media' || item.type === 'text') ? item : null;
}

/** The value a property has with no keyframes — the item's own setting. */
export function baseValue(item: Animated, prop: KeyframeProp): number {
  if (prop === 'volume') return item.type === 'media' ? item.volume : 1;
  return item.transform[prop];
}

function write(timeline: Timeline, item: Animated, prop: KeyframeProp, frames: Keyframe[]): Timeline {
  const keyframes = { ...item.keyframes };
  if (frames.length) keyframes[prop] = frames;
  else delete keyframes[prop];
  return { ...timeline, items: timeline.items.map((i) => (i.id === item.id ? ({ ...item, keyframes } as Animated) : i)) };
}

/** Adds or replaces the keyframe at `frame` (relative to the item). */
export function setKeyframe(timeline: Timeline, itemId: string, prop: KeyframeProp, frame: number, value: number, easing: Easing = 'ease-in-out'): Timeline {
  const item = animated(timeline, itemId);
  if (!item) return timeline;
  const at = Math.max(0, Math.min(item.durationInFrames, Math.round(frame)));
  const others = (item.keyframes[prop] ?? []).filter((k) => k.frame !== at && k.frame <= item.durationInFrames);
  return write(timeline, item, prop, [...others, { frame: at, value, easing }].sort((a, b) => a.frame - b.frame));
}

export function removeKeyframe(timeline: Timeline, itemId: string, prop: KeyframeProp, frame: number): Timeline {
  const item = animated(timeline, itemId);
  if (!item) return timeline;
  return write(timeline, item, prop, (item.keyframes[prop] ?? []).filter((k) => k.frame !== Math.round(frame)));
}

export function clearKeyframes(timeline: Timeline, itemId: string, prop: KeyframeProp): Timeline {
  const item = animated(timeline, itemId);
  return item ? write(timeline, item, prop, []) : timeline;
}

/**
 * A preset motion over the whole item — Ken Burns on a still, a zoom punch —
 * as ordinary keyframes the operator can then edit.
 */
export function applyMotion(timeline: Timeline, itemId: string, motion: 'zoom-in' | 'zoom-out' | 'pan-left' | 'pan-right' | 'punch'): Timeline {
  const item = animated(timeline, itemId);
  if (!item) return timeline;
  const end = item.durationInFrames;
  const s = item.transform.scale;
  const shift = Math.round(timeline.width * 0.08);
  let next = timeline;
  for (const prop of ['x', 'scale'] as const) next = clearKeyframes(next, itemId, prop);
  switch (motion) {
    case 'zoom-in':
      return setKeyframe(setKeyframe(next, itemId, 'scale', 0, s, 'linear'), itemId, 'scale', end, s * 1.2, 'linear');
    case 'zoom-out':
      return setKeyframe(setKeyframe(next, itemId, 'scale', 0, s * 1.2, 'linear'), itemId, 'scale', end, s, 'linear');
    case 'pan-left':
    case 'pan-right': {
      const dir = motion === 'pan-left' ? -1 : 1;
      next = setKeyframe(setKeyframe(next, itemId, 'scale', 0, s * 1.15, 'linear'), itemId, 'scale', end, s * 1.15, 'linear');
      return setKeyframe(setKeyframe(next, itemId, 'x', 0, -dir * shift, 'linear'), itemId, 'x', end, dir * shift, 'linear');
    }
    case 'punch': {
      const beat = Math.min(end, 6);
      return setKeyframe(setKeyframe(next, itemId, 'scale', 0, s * 1.25, 'ease-out'), itemId, 'scale', beat, s, 'linear');
    }
  }
}

/**
 * Ducking: volume keys on a music item that dip it to `low` (a fraction of
 * its level) wherever one of `under` plays over it, easing down and back up
 * over `ramp` frames — music that steps aside for a voice.
 */
export function duckUnder(timeline: Timeline, itemId: string, underIds: readonly string[], low = 0.25, ramp = 6): Timeline {
  const item = findItem(timeline, itemId);
  if (!item || item.type !== 'media') return timeline;
  const level = item.volume;
  const spans = underIds
    .map((id) => findItem(timeline, id))
    .filter((u): u is NonNullable<typeof u> => !!u && u.id !== itemId)
    .map((u) => ({ start: Math.max(0, u.from - item.from), end: Math.min(item.durationInFrames, u.from + u.durationInFrames - item.from) }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);
  if (spans.length === 0) return timeline;
  // Overlapping voices merge into one dip.
  const merged: { start: number; end: number }[] = [];
  for (const r of spans) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + ramp * 2) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  const keys: Keyframe[] = [];
  for (const r of merged) {
    keys.push({ frame: Math.max(0, r.start - ramp), value: level, easing: 'ease-in-out' });
    keys.push({ frame: r.start, value: level * low, easing: 'linear' });
    keys.push({ frame: r.end, value: level * low, easing: 'ease-in-out' });
    keys.push({ frame: Math.min(item.durationInFrames, r.end + ramp), value: level, easing: 'linear' });
  }
  const unique = [...new Map(keys.map((k) => [k.frame, k])).values()].sort((a, b) => a.frame - b.frame);
  return write(timeline, item, 'volume', unique);
}
