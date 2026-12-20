import {
  itemEnd,
  trackAccepts,
  type CaptionWord,
  type Keyframe,
  type KeyframeProp,
  type MediaItem,
  type Timeline,
  type TimelineItem,
  type Track,
  type TrackKind,
} from '@homelab/shared';

/**
 * Every edit the editor makes, as a pure function Timeline → Timeline. Nothing
 * here mutates its input, reads a clock or touches the DOM, so the dashboard
 * (which has nowhere to put a test) gets its behaviour proved here instead.
 */

let counter = 0;
/** A short unique id. Random plus a counter, so two made in one tick still differ. */
export function makeId(prefix = 'i'): string {
  counter = (counter + 1) % 1_000_000;
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}${random}${counter.toString(36)}`;
}

export function findItem(timeline: Timeline, itemId: string): TimelineItem | undefined {
  return timeline.items.find((i) => i.id === itemId);
}

export function findTrack(timeline: Timeline, trackId: string): Track | undefined {
  return timeline.tracks.find((t) => t.id === trackId);
}

export function itemsOnTrack(timeline: Timeline, trackId: string, ignore: ReadonlySet<string> = new Set()): TimelineItem[] {
  return timeline.items.filter((i) => i.trackId === trackId && !ignore.has(i.id)).sort((a, b) => a.from - b.from);
}

function replaceItem(timeline: Timeline, next: TimelineItem): Timeline {
  return { ...timeline, items: timeline.items.map((i) => (i.id === next.id ? next : i)) };
}

function isLocked(timeline: Timeline, trackId: string): boolean {
  return findTrack(timeline, trackId)?.locked ?? true;
}

/** Whether [from, from+duration) is empty on the track. */
export function isFree(timeline: Timeline, trackId: string, from: number, duration: number, ignore: ReadonlySet<string> = new Set()): boolean {
  const end = from + duration;
  return itemsOnTrack(timeline, trackId, ignore).every((i) => itemEnd(i) <= from || i.from >= end);
}

/**
 * The free slot nearest `from` that fits `duration`: `from` itself when free,
 * otherwise the closer of the gap ending before it and the one starting after.
 */
export function nearestFreeFrom(timeline: Timeline, trackId: string, from: number, duration: number, ignore: ReadonlySet<string> = new Set()): number {
  const start = Math.max(0, Math.round(from));
  if (isFree(timeline, trackId, start, duration, ignore)) return start;
  const others = itemsOnTrack(timeline, trackId, ignore);
  const candidates: number[] = [];
  for (const other of others) {
    const after = itemEnd(other);
    if (isFree(timeline, trackId, after, duration, ignore)) candidates.push(after);
    const before = other.from - duration;
    if (before >= 0 && isFree(timeline, trackId, before, duration, ignore)) candidates.push(before);
  }
  if (candidates.length === 0) return others.length ? itemEnd(others[others.length - 1]!) : start;
  return candidates.reduce((best, c) => (Math.abs(c - start) < Math.abs(best - start) ? c : best));
}

/** The first track of `kind`, creating one at the right place in the stack when there is none. */
export function ensureTrack(timeline: Timeline, kind: TrackKind): { timeline: Timeline; trackId: string } {
  const existing = timeline.tracks.find((t) => t.kind === kind && !t.locked);
  if (existing) return { timeline, trackId: existing.id };
  return addTrack(timeline, kind);
}

const KIND_NAME: Record<TrackKind, string> = { video: 'Video', audio: 'Audio', text: 'Text', caption: 'Captions', overlay: 'Overlay' };

/**
 * A new track. Array order is z-order (first drawn first, so last is on top):
 * visual tracks go above the existing visual ones, audio at the end.
 */
export function addTrack(timeline: Timeline, kind: TrackKind): { timeline: Timeline; trackId: string } {
  const n = timeline.tracks.filter((t) => t.kind === kind).length + 1;
  const track: Track = { id: makeId('t'), kind, name: `${KIND_NAME[kind]} ${n}`, muted: false, locked: false, hidden: false };
  const tracks = [...timeline.tracks];
  if (kind === 'audio') tracks.push(track);
  else {
    const firstAudio = tracks.findIndex((t) => t.kind === 'audio');
    tracks.splice(firstAudio === -1 ? tracks.length : firstAudio, 0, track);
  }
  return { timeline: { ...timeline, tracks }, trackId: track.id };
}

export function updateTrack(timeline: Timeline, trackId: string, patch: Partial<Omit<Track, 'id' | 'kind'>>): Timeline {
  return { ...timeline, tracks: timeline.tracks.map((t) => (t.id === trackId ? { ...t, ...patch } : t)) };
}

/** Removes a track and everything on it. */
export function removeTrack(timeline: Timeline, trackId: string): Timeline {
  const gone = new Set(timeline.items.filter((i) => i.trackId === trackId).map((i) => i.id));
  return dropTransitions({
    ...timeline,
    tracks: timeline.tracks.filter((t) => t.id !== trackId),
    items: timeline.items.filter((i) => i.trackId !== trackId),
  }, gone);
}

function dropTransitions(timeline: Timeline, gone: ReadonlySet<string>): Timeline {
  if (gone.size === 0) return timeline;
  return { ...timeline, transitions: timeline.transitions.filter((t) => !gone.has(t.fromItemId) && !gone.has(t.toItemId)) };
}

/**
 * Places an item: on its own track when that accepts it, at the nearest free
 * slot to where it was asked for. A locked track or one of the wrong kind
 * refuses — the item is not added.
 */
export function addItem(timeline: Timeline, item: TimelineItem): Timeline {
  const track = findTrack(timeline, item.trackId);
  if (!track || track.locked || !trackAccepts(track.kind, item)) return timeline;
  const from = nearestFreeFrom(timeline, item.trackId, item.from, item.durationInFrames);
  return { ...timeline, items: [...timeline.items, { ...item, from }] };
}

/** Moves an item, to another track if asked; it lands at the nearest free slot. */
export function moveItem(timeline: Timeline, itemId: string, to: { from: number; trackId?: string }): Timeline {
  const item = findItem(timeline, itemId);
  if (!item || isLocked(timeline, item.trackId)) return timeline;
  const trackId = to.trackId ?? item.trackId;
  const track = findTrack(timeline, trackId);
  if (!track || track.locked || !trackAccepts(track.kind, item)) return timeline;
  const from = nearestFreeFrom(timeline, trackId, to.from, item.durationInFrames, new Set([itemId]));
  const moved = { ...item, trackId, from } as TimelineItem;
  const next = replaceItem(timeline, moved);
  // A transition joins neighbours on one track; moving away breaks it.
  return trackId === item.trackId ? next : dropTransitions(next, new Set([itemId]));
}

/** How many timeline frames of source remain after `sourceIn`, or Infinity when unknown or a still. */
export function availableFrames(item: MediaItem): number {
  if (item.mediaKind === 'image' || item.sourceDurationInFrames === undefined) return Number.POSITIVE_INFINITY;
  return Math.floor((item.sourceDurationInFrames - item.sourceInFrames) / item.speed);
}

function shiftWords(words: CaptionWord[], by: number, length: number): CaptionWord[] {
  return words
    .map((w) => ({ ...w, startFrame: w.startFrame - by, endFrame: w.endFrame - by }))
    .filter((w) => w.endFrame > 0 && w.startFrame < length)
    .map((w) => ({ ...w, startFrame: Math.max(0, w.startFrame), endFrame: Math.min(length, w.endFrame) }));
}

function shiftKeyframes<T extends { keyframes: Partial<Record<KeyframeProp, Keyframe[]>> }>(item: T, by: number): T['keyframes'] {
  const out: Partial<Record<KeyframeProp, Keyframe[]>> = {};
  for (const [prop, frames] of Object.entries(item.keyframes) as [KeyframeProp, Keyframe[] | undefined][]) {
    if (!frames?.length) continue;
    out[prop] = frames.map((k) => ({ ...k, frame: k.frame - by })).filter((k) => k.frame >= 0);
  }
  return out;
}

/** Moves the item's left edge to `newFrom`, eating into (or revealing) the source. */
export function trimStart(timeline: Timeline, itemId: string, newFrom: number): Timeline {
  const item = findItem(timeline, itemId);
  if (!item || isLocked(timeline, item.trackId)) return timeline;
  const end = itemEnd(item);
  let from = Math.min(Math.round(newFrom), end - 1);
  // Never over the item before it on the track.
  const before = itemsOnTrack(timeline, item.trackId, new Set([itemId])).filter((i) => itemEnd(i) <= item.from);
  const floor = before.length ? itemEnd(before[before.length - 1]!) : 0;
  from = Math.max(from, floor);
  if (item.type === 'media' && item.mediaKind !== 'image') {
    // Revealing earlier source cannot go before the source's first frame.
    const earliest = item.from - Math.floor(item.sourceInFrames / item.speed);
    from = Math.max(from, earliest);
  }
  const delta = from - item.from;
  if (delta === 0) return timeline;
  const duration = end - from;
  switch (item.type) {
    case 'media':
      return replaceItem(timeline, {
        ...item,
        from,
        durationInFrames: duration,
        sourceInFrames: item.mediaKind === 'image' ? 0 : Math.max(0, item.sourceInFrames + Math.round(delta * item.speed)),
        keyframes: shiftKeyframes(item, delta),
      });
    case 'text':
      return replaceItem(timeline, { ...item, from, durationInFrames: duration, keyframes: shiftKeyframes(item, delta) });
    case 'caption':
      return replaceItem(timeline, { ...item, from, durationInFrames: duration, words: shiftWords(item.words, delta, duration) });
    case 'pending':
      return replaceItem(timeline, { ...item, from, durationInFrames: duration });
  }
}

/** Moves the item's right edge to `newEnd`, clamped to the source and the next item. */
export function trimEnd(timeline: Timeline, itemId: string, newEnd: number): Timeline {
  const item = findItem(timeline, itemId);
  if (!item || isLocked(timeline, item.trackId)) return timeline;
  let end = Math.max(Math.round(newEnd), item.from + 1);
  const after = itemsOnTrack(timeline, item.trackId, new Set([itemId])).filter((i) => i.from >= itemEnd(item));
  if (after.length) end = Math.min(end, after[0]!.from);
  if (item.type === 'media') end = Math.min(end, item.from + availableFrames(item));
  const duration = Math.max(1, end - item.from);
  if (duration === item.durationInFrames) return timeline;
  if (item.type === 'caption') return replaceItem(timeline, { ...item, durationInFrames: duration, words: shiftWords(item.words, 0, duration) });
  return replaceItem(timeline, { ...item, durationInFrames: duration } as TimelineItem);
}

function splitKeyframes(keyframes: Partial<Record<KeyframeProp, Keyframe[]>>, at: number): [typeof keyframes, typeof keyframes] {
  const left: typeof keyframes = {};
  const right: typeof keyframes = {};
  for (const [prop, frames] of Object.entries(keyframes) as [KeyframeProp, Keyframe[] | undefined][]) {
    if (!frames?.length) continue;
    left[prop] = frames.filter((k) => k.frame <= at);
    right[prop] = frames.filter((k) => k.frame >= at).map((k) => ({ ...k, frame: k.frame - at }));
  }
  return [left, right];
}

/**
 * Cuts one item in two at timeline frame `frame`. The right half gets a new id;
 * the left keeps the original's, so a selection or a transition *into* it holds.
 * A transition *out of* it now leaves from the right half.
 */
export function split(timeline: Timeline, itemId: string, frame: number): { timeline: Timeline; rightId: string | null } {
  const item = findItem(timeline, itemId);
  const at = Math.round(frame);
  if (!item || isLocked(timeline, item.trackId) || at <= item.from || at >= itemEnd(item)) return { timeline, rightId: null };
  const offset = at - item.from;
  const rightId = makeId();
  let left: TimelineItem;
  let right: TimelineItem;
  switch (item.type) {
    case 'media': {
      const [kl, kr] = splitKeyframes(item.keyframes, offset);
      left = { ...item, durationInFrames: offset, fadeOutFrames: 0, keyframes: kl };
      right = {
        ...item,
        id: rightId,
        from: at,
        durationInFrames: item.durationInFrames - offset,
        sourceInFrames: item.mediaKind === 'image' ? 0 : item.sourceInFrames + Math.round(offset * item.speed),
        fadeInFrames: 0,
        keyframes: kr,
      };
      break;
    }
    case 'text': {
      const [kl, kr] = splitKeyframes(item.keyframes, offset);
      left = { ...item, durationInFrames: offset, keyframes: kl };
      right = { ...item, id: rightId, from: at, durationInFrames: item.durationInFrames - offset, keyframes: kr };
      break;
    }
    case 'caption':
      left = { ...item, durationInFrames: offset, words: shiftWords(item.words, 0, offset) };
      right = { ...item, id: rightId, from: at, durationInFrames: item.durationInFrames - offset, words: shiftWords(item.words, offset, item.durationInFrames - offset) };
      break;
    case 'pending':
      return { timeline, rightId: null };
  }
  const items = timeline.items.flatMap((i) => (i.id === itemId ? [left, right] : [i]));
  const transitions = timeline.transitions.map((t) => (t.fromItemId === itemId ? { ...t, fromItemId: rightId } : t));
  return { timeline: { ...timeline, items, transitions }, rightId };
}

/** Splits every listed item (or every unlocked item) under the playhead. */
export function splitAt(timeline: Timeline, frame: number, itemIds?: readonly string[]): Timeline {
  const targets = timeline.items.filter((i) => (itemIds ? itemIds.includes(i.id) : true) && i.from < frame && itemEnd(i) > frame);
  let next = timeline;
  for (const item of targets) next = split(next, item.id, frame).timeline;
  return next;
}

/**
 * Removes items. With `ripple`, everything later on the same track slides left
 * to close each gap — CapCut's default delete on the main track.
 */
export function deleteItems(timeline: Timeline, itemIds: readonly string[], options: { ripple?: boolean } = {}): Timeline {
  const doomed = timeline.items.filter((i) => itemIds.includes(i.id) && !isLocked(timeline, i.trackId));
  if (doomed.length === 0) return timeline;
  const gone = new Set(doomed.map((i) => i.id));
  let items = timeline.items.filter((i) => !gone.has(i.id));
  if (options.ripple) {
    // Latest first, so each gap is measured against positions not yet shifted.
    for (const d of [...doomed].sort((a, b) => b.from - a.from)) {
      items = items.map((i) => (i.trackId === d.trackId && i.from >= itemEnd(d) ? { ...i, from: i.from - d.durationInFrames } : i));
    }
  }
  return dropTransitions({ ...timeline, items }, gone);
}

/** A copy placed straight after the original (or the nearest free slot). */
export function duplicate(timeline: Timeline, itemId: string): { timeline: Timeline; copyId: string | null } {
  const item = findItem(timeline, itemId);
  if (!item || item.type === 'pending') return { timeline, copyId: null };
  const copy = { ...item, id: makeId(), from: itemEnd(item) } as TimelineItem;
  const next = addItem(timeline, copy);
  return { timeline: next, copyId: next === timeline ? null : copy.id };
}

/** Changes playback speed; the item keeps the same stretch of source, so its length changes. */
export function setSpeed(timeline: Timeline, itemId: string, speed: number): Timeline {
  const item = findItem(timeline, itemId);
  if (!item || item.type !== 'media' || item.mediaKind === 'image') return timeline;
  const clamped = Math.min(10, Math.max(0.1, speed));
  const sourceFrames = item.durationInFrames * item.speed;
  let duration = Math.max(1, Math.round(sourceFrames / clamped));
  // Slowing down may run into the next item: stop at it.
  const after = itemsOnTrack(timeline, item.trackId, new Set([itemId])).filter((i) => i.from >= itemEnd(item));
  if (after.length) duration = Math.min(duration, after[0]!.from - item.from);
  return replaceItem(timeline, { ...item, speed: clamped, durationInFrames: duration });
}

/** Any field of an item, validated only by type — the inspector's edits. */
export function updateItem(timeline: Timeline, itemId: string, patch: Partial<TimelineItem>): Timeline {
  const item = findItem(timeline, itemId);
  if (!item) return timeline;
  const { id: _id, type: _type, from: _from, trackId: _track, durationInFrames: _d, ...rest } = patch as Record<string, unknown>;
  return replaceItem(timeline, { ...item, ...rest } as TimelineItem);
}

/**
 * Splits a video's sound onto an audio track and mutes the video: the same
 * asset, the same stretch of it, the same place on the timeline.
 */
export function detachAudio(timeline: Timeline, itemId: string): { timeline: Timeline; audioId: string | null } {
  const item = findItem(timeline, itemId);
  if (!item || item.type !== 'media' || item.mediaKind !== 'video') return { timeline, audioId: null };
  let next = timeline;
  let trackId = next.tracks.find((t) => t.kind === 'audio' && !t.locked && isFree(next, t.id, item.from, item.durationInFrames))?.id;
  if (!trackId) ({ timeline: next, trackId } = addTrack(next, 'audio'));
  const audio: MediaItem = {
    ...item,
    id: makeId(),
    trackId,
    mediaKind: 'audio',
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    filters: { brightness: 1, contrast: 1, saturation: 1, sepia: 0, grayscale: 0, hue: 0 },
    keyframes: {},
  };
  next = replaceItem(next, { ...item, volume: 0 });
  return { timeline: { ...next, items: [...next.items, audio] }, audioId: audio.id };
}

/**
 * Inserts `item` directly after `afterId` on the same track, sliding everything
 * later on that track right to make room — how Extend lands a continuation.
 */
export function insertAfter(timeline: Timeline, afterId: string, item: TimelineItem): Timeline {
  const anchor = findItem(timeline, afterId);
  if (!anchor) return timeline;
  const at = itemEnd(anchor);
  const placed = { ...item, trackId: anchor.trackId, from: at } as TimelineItem;
  const items = timeline.items.map((i) => (i.trackId === anchor.trackId && i.id !== anchor.id && i.from >= at ? { ...i, from: i.from + placed.durationInFrames } : i));
  return { ...timeline, items: [...items, placed] };
}

/**
 * Turns a pending item into the media its job produced. When the result is
 * longer than the placeholder, later items on the track slide right; shorter,
 * and the gap is left for the operator (a generated clip is never stretched).
 */
export function resolvePending(
  timeline: Timeline,
  pendingId: string,
  result: {
    assetId: string;
    mediaKind: MediaItem['mediaKind'];
    sourceDurationInFrames?: number;
    label?: string;
    origin?: MediaItem['origin'];
    /** `slot`: never longer than the placeholder — a planned scene keeps the storyboard's timing. */
    fit?: 'grow' | 'slot';
    volume?: number;
  },
): Timeline {
  const pending = findItem(timeline, pendingId);
  if (!pending || pending.type !== 'pending') return timeline;
  const natural = result.mediaKind === 'image' ? pending.durationInFrames : (result.sourceDurationInFrames ?? pending.durationInFrames);
  const duration = result.fit === 'slot' ? Math.min(natural, pending.durationInFrames) : natural;
  const media: MediaItem = {
    id: pending.id,
    trackId: pending.trackId,
    from: pending.from,
    durationInFrames: Math.max(1, duration),
    type: 'media',
    mediaKind: result.mediaKind,
    assetId: result.assetId,
    sourceInFrames: 0,
    ...(result.sourceDurationInFrames !== undefined ? { sourceDurationInFrames: result.sourceDurationInFrames } : {}),
    speed: 1,
    volume: result.volume ?? 1,
    fadeInFrames: 0,
    fadeOutFrames: 0,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    filters: { brightness: 1, contrast: 1, saturation: 1, sepia: 0, grayscale: 0, hue: 0 },
    keyframes: {},
    ...(result.label ? { label: result.label } : {}),
    ...(result.origin ? { origin: result.origin } : {}),
  };
  const grow = media.durationInFrames - pending.durationInFrames;
  const oldEnd = itemEnd(pending);
  let next = { ...timeline, items: timeline.items.map((i) => (i.id === pendingId ? media : i)) };
  // A track that cannot hold the result (audio landing where a video
  // placeholder sat) moves it to the first one that can.
  const track = findTrack(next, media.trackId);
  if (!track || !trackAccepts(track.kind, media)) {
    const kind: TrackKind = media.mediaKind === 'audio' ? 'audio' : 'video';
    const ensured = ensureTrack({ ...next, items: next.items.filter((i) => i.id !== pendingId) }, kind);
    return addItem(ensured.timeline, { ...media, trackId: ensured.trackId });
  }
  if (grow > 0) {
    next = { ...next, items: next.items.map((i) => (i.trackId === media.trackId && i.id !== media.id && i.from >= oldEnd ? { ...i, from: i.from + grow } : i)) };
  }
  return next;
}

/** Marks a pending item failed, keeping it visible so the operator can retry or remove it. */
export function failPending(timeline: Timeline, pendingId: string, error: string): Timeline {
  const pending = findItem(timeline, pendingId);
  if (!pending || pending.type !== 'pending') return timeline;
  return replaceItem(timeline, { ...pending, error: error.slice(0, 2000) });
}

export function setMarkers(timeline: Timeline, kind: 'beat' | 'scene' | 'note', frames: readonly number[]): Timeline {
  const kept = timeline.markers.filter((m) => m.kind !== kind);
  const added = [...new Set(frames.map((f) => Math.max(0, Math.round(f))))].map((frame) => ({ frame, kind }));
  return { ...timeline, markers: [...kept, ...added].sort((a, b) => a.frame - b.frame) };
}

/**
 * Regenerate: a clip goes back to being a pending item in its own place and
 * length, watching the new job — and keeps the clip it replaces in its plan,
 * so a failed regeneration can be undone with `restorePrevious` rather than
 * leaving a hole where a good clip was.
 */
export function regenerateItem(timeline: Timeline, itemId: string, jobId: string, plan: Record<string, unknown>): Timeline {
  const item = findItem(timeline, itemId);
  if (!item || item.type !== 'media') return timeline;
  const pending: TimelineItem = {
    id: item.id,
    trackId: item.trackId,
    from: item.from,
    durationInFrames: item.durationInFrames,
    type: 'pending',
    kind: 'shot',
    label: `Regenerating ${item.origin?.scene !== undefined ? `scene ${item.origin.scene + 1}` : (item.label ?? 'clip')}`,
    jobIds: [jobId],
    plan: { expect: item.mediaKind, ...plan, previous: item },
  };
  return replaceItem(timeline, pending);
}

/** Puts back the clip a regeneration replaced. */
export function restorePrevious(timeline: Timeline, pendingId: string): Timeline {
  const item = findItem(timeline, pendingId);
  if (!item || item.type !== 'pending') return timeline;
  const previous = item.plan['previous'] as MediaItem | undefined;
  if (!previous || previous.type !== 'media') return timeline;
  return replaceItem(timeline, { ...previous, from: item.from, trackId: item.trackId });
}

// ---- Working on a selection (docs/editor.md, multi-select) ----

/**
 * Moves several items by the same number of frames, keeping their tracks and
 * their spacing — a group drag. All or nothing: a locked item, one pushed
 * before zero, or one landing on an item outside the group refuses the move,
 * so a group never ends up half-moved.
 */
export function moveItems(timeline: Timeline, itemIds: readonly string[], delta: number): Timeline {
  const ids = new Set(itemIds);
  const group = timeline.items.filter((i) => ids.has(i.id));
  if (group.length === 0 || delta === 0) return timeline;
  const shift = Math.round(delta);
  if (group.some((i) => isLocked(timeline, i.trackId) || i.from + shift < 0)) return timeline;
  for (const item of group) {
    if (!isFree(timeline, item.trackId, item.from + shift, item.durationInFrames, ids)) return timeline;
  }
  return { ...timeline, items: timeline.items.map((i) => (ids.has(i.id) ? { ...i, from: i.from + shift } : i)) };
}

/** The earliest `delta` a group can move by without refusing — the nearest legal slot for a group drag. */
export function nearestGroupDelta(timeline: Timeline, itemIds: readonly string[], delta: number): number {
  const wanted = Math.round(delta);
  if (moveItems(timeline, itemIds, wanted) !== timeline || wanted === 0) return wanted;
  for (let step = 1; step < 20000; step += 1) {
    for (const candidate of [wanted - Math.sign(wanted) * step, wanted + Math.sign(wanted) * step]) {
      if (Math.sign(candidate) !== Math.sign(wanted) && candidate !== 0) continue;
      if (candidate === 0 || moveItems(timeline, itemIds, candidate) !== timeline) return candidate;
    }
  }
  return 0;
}

/** Copies of the whole selection, placed straight after it, spacing kept. Returns the copies' ids. */
export function duplicateItems(timeline: Timeline, itemIds: readonly string[]): { timeline: Timeline; copyIds: string[] } {
  const group = timeline.items.filter((i) => itemIds.includes(i.id) && i.type !== 'pending');
  if (group.length === 0) return { timeline, copyIds: [] };
  const start = Math.min(...group.map((i) => i.from));
  const end = Math.max(...group.map((i) => itemEnd(i)));
  let next = timeline;
  const copyIds: string[] = [];
  for (const item of group) {
    const copy = { ...item, id: makeId(), from: item.from - start + end } as TimelineItem;
    const placed = addItem(next, copy);
    if (placed !== next) copyIds.push(copy.id);
    next = placed;
  }
  return { timeline: next, copyIds };
}

/**
 * Closes the gaps between the selected items on each track: every selected
 * item after the first slides left to meet the one before it, as long as
 * nothing unselected sits in the gap.
 */
export function closeGaps(timeline: Timeline, itemIds: readonly string[]): Timeline {
  const ids = new Set(itemIds);
  let next = timeline;
  const tracks = new Set(timeline.items.filter((i) => ids.has(i.id)).map((i) => i.trackId));
  for (const trackId of tracks) {
    if (isLocked(next, trackId)) continue;
    let cursor: number | null = null;
    for (const item of itemsOnTrack(next, trackId)) {
      if (!ids.has(item.id)) {
        cursor = null;
        continue;
      }
      if (cursor !== null && item.from > cursor) {
        const moved = { ...item, from: cursor } as TimelineItem;
        next = replaceItem(next, moved);
        cursor = itemEnd(moved);
      } else {
        cursor = itemEnd(item);
      }
    }
  }
  return next;
}

/** Applies the same change to every item of the selection that has the field. */
export function updateItems(timeline: Timeline, itemIds: readonly string[], patch: (item: TimelineItem) => Partial<TimelineItem> | null): Timeline {
  let next = timeline;
  for (const id of itemIds) {
    const item = findItem(next, id);
    if (!item || isLocked(next, item.trackId)) continue;
    const change = patch(item);
    if (change) next = updateItem(next, id, change);
  }
  return next;
}

/** Every item whose box meets the rectangle [fromFrame, toFrame) × the given tracks — a marquee. */
export function itemsInRange(timeline: Timeline, trackIds: readonly string[], fromFrame: number, toFrame: number): string[] {
  const lo = Math.min(fromFrame, toFrame);
  const hi = Math.max(fromFrame, toFrame);
  const tracks = new Set(trackIds);
  return timeline.items.filter((i) => tracks.has(i.trackId) && i.from < hi && itemEnd(i) > lo).map((i) => i.id);
}

/** Moves a track to another place in the stack. Order is layering: later tracks draw on top. */
export function moveTrack(timeline: Timeline, trackId: string, toIndex: number): Timeline {
  const from = timeline.tracks.findIndex((t) => t.id === trackId);
  if (from < 0) return timeline;
  const to = Math.max(0, Math.min(timeline.tracks.length - 1, Math.round(toIndex)));
  if (to === from) return timeline;
  const tracks = [...timeline.tracks];
  const [track] = tracks.splice(from, 1);
  tracks.splice(to, 0, track!);
  return { ...timeline, tracks };
}
