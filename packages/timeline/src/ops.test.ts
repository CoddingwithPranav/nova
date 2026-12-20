import { describe, expect, it } from 'vitest';
import { durationOf, emptyTimeline, timelineSchema, valueAt, type MediaItem, type Timeline } from '@homelab/shared';
import {
  addItem,
  addTrack,
  closeGaps,
  deleteItems,
  detachAudio,
  duplicate,
  duplicateItems,
  findItem,
  insertAfter,
  itemsInRange,
  moveItem,
  moveItems,
  moveTrack,
  nearestGroupDelta,
  regenerateItem,
  resolvePending,
  restorePrevious,
  setSpeed,
  split,
  splitAt,
  trimEnd,
  trimStart,
  updateItems,
  updateTrack,
} from './ops.js';
import { applyKeepRanges, captionsFromWords, cutToBeats, reframeKeyframes, snapCandidates, snapFrame, splitAtFrames, validateTimeline, wordsFromSegments } from './smart.js';
import { createHistory, push, redo, undo } from './history.js';

function clip(id: string, from: number, duration: number, extra: Partial<MediaItem> = {}): MediaItem {
  return {
    id,
    trackId: 'v1',
    from,
    durationInFrames: duration,
    type: 'media',
    mediaKind: 'video',
    assetId: `asset-${id}`,
    sourceInFrames: 0,
    sourceDurationInFrames: 300,
    speed: 1,
    volume: 1,
    fadeInFrames: 0,
    fadeOutFrames: 0,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    filters: { brightness: 1, contrast: 1, saturation: 1, sepia: 0, grayscale: 0, hue: 0 },
    keyframes: {},
    ...extra,
  };
}

function withClips(...clips: MediaItem[]): Timeline {
  return { ...emptyTimeline('9:16', 30), items: clips };
}

describe('schema', () => {
  it('round-trips an empty timeline and a populated one', () => {
    const t = withClips(clip('a', 0, 90), clip('b', 90, 60));
    expect(timelineSchema.parse(JSON.parse(JSON.stringify(t)))).toEqual(t);
    expect(timelineSchema.parse(emptyTimeline('16:9'))).toMatchObject({ width: 1920, height: 1080 });
  });
});

describe('placing and moving', () => {
  it('drops an item onto a free slot, or the nearest one when occupied', () => {
    let t = withClips(clip('a', 0, 90));
    t = addItem(t, clip('b', 30, 60));
    expect(findItem(t, 'b')!.from).toBe(90);
  });

  it('refuses a track of the wrong kind and a locked track', () => {
    const t = withClips();
    expect(addItem(t, { ...clip('a', 0, 30), trackId: 'a1' }).items).toHaveLength(0);
    expect(addItem(updateTrack(t, 'v1', { locked: true }), clip('a', 0, 30)).items).toHaveLength(0);
  });

  it('moves between tracks and never overlaps', () => {
    let t = withClips(clip('a', 0, 90), clip('b', 100, 50));
    t = moveItem(t, 'b', { from: 40 });
    const b = findItem(t, 'b')!;
    expect(b.from + b.durationInFrames <= 0 || b.from >= 90).toBe(true);
    const added = addTrack(t, 'video');
    t = moveItem(added.timeline, 'b', { from: 40, trackId: added.trackId });
    expect(findItem(t, 'b')).toMatchObject({ trackId: added.trackId, from: 40 });
  });
});

describe('trimming', () => {
  it('trims the start into the source and cannot reveal before frame 0 of it', () => {
    let t = withClips(clip('a', 30, 90));
    t = trimStart(t, 'a', 45);
    expect(findItem(t, 'a')).toMatchObject({ from: 45, durationInFrames: 75, sourceInFrames: 15 });
    t = trimStart(t, 'a', 0);
    expect(findItem(t, 'a')).toMatchObject({ from: 30, sourceInFrames: 0, durationInFrames: 90 });
  });

  it('clamps the end to the source length and to the next item', () => {
    let t = withClips(clip('a', 0, 90, { sourceDurationInFrames: 100 }));
    t = trimEnd(t, 'a', 500);
    expect(findItem(t, 'a')!.durationInFrames).toBe(100);
    t = withClips(clip('a', 0, 90), clip('b', 120, 30));
    t = trimEnd(t, 'a', 200);
    expect(findItem(t, 'a')!.durationInFrames).toBe(120);
  });

  it('respects speed when revealing source', () => {
    let t = withClips(clip('a', 0, 50, { speed: 2, sourceDurationInFrames: 120 }));
    t = trimEnd(t, 'a', 500);
    expect(findItem(t, 'a')!.durationInFrames).toBe(60);
  });
});

describe('split', () => {
  it('cuts in two with the source offset carried to the right half', () => {
    const t0 = withClips(clip('a', 10, 100, { sourceInFrames: 20, fadeInFrames: 5, fadeOutFrames: 5 }));
    const { timeline: t, rightId } = split(t0, 'a', 40);
    expect(findItem(t, 'a')).toMatchObject({ from: 10, durationInFrames: 30, sourceInFrames: 20, fadeInFrames: 5, fadeOutFrames: 0 });
    expect(findItem(t, rightId!)).toMatchObject({ from: 40, durationInFrames: 70, sourceInFrames: 50, fadeInFrames: 0, fadeOutFrames: 5 });
  });

  it('is a no-op at an edge and splits keyframes', () => {
    const t0 = withClips(clip('a', 0, 100, { keyframes: { x: [{ frame: 0, value: 0, easing: 'linear' }, { frame: 100, value: 100, easing: 'linear' }] } }));
    expect(split(t0, 'a', 0).rightId).toBeNull();
    const { timeline, rightId } = split(t0, 'a', 50);
    expect((findItem(timeline, rightId!) as MediaItem).keyframes.x).toEqual([{ frame: 50, value: 100, easing: 'linear' }]);
  });

  it('splits everything under the playhead', () => {
    const t = splitAt(withClips(clip('a', 0, 100), { ...clip('b', 0, 100), trackId: 'v1', from: 100 }), 50);
    expect(t.items).toHaveLength(3);
  });

  it('moves an outgoing transition to the right half', () => {
    const t0: Timeline = { ...withClips(clip('a', 0, 100), clip('b', 100, 50)), transitions: [{ id: 'x', fromItemId: 'a', toItemId: 'b', type: 'fade', durationInFrames: 10 }] };
    const { timeline, rightId } = split(t0, 'a', 40);
    expect(timeline.transitions[0]!.fromItemId).toBe(rightId);
  });
});

describe('delete', () => {
  it('ripple closes the gap; plain delete leaves it', () => {
    const t0 = withClips(clip('a', 0, 30), clip('b', 30, 30), clip('c', 60, 30));
    expect(findItem(deleteItems(t0, ['b']), 'c')!.from).toBe(60);
    expect(findItem(deleteItems(t0, ['b'], { ripple: true }), 'c')!.from).toBe(30);
    const both = deleteItems(t0, ['a', 'b'], { ripple: true });
    expect(findItem(both, 'c')!.from).toBe(0);
  });
});

describe('speed, duplicate, detach, insert', () => {
  it('speed keeps the source stretch', () => {
    const t = setSpeed(withClips(clip('a', 0, 60)), 'a', 2);
    expect(findItem(t, 'a')).toMatchObject({ speed: 2, durationInFrames: 30 });
  });

  it('duplicates right after', () => {
    const { timeline, copyId } = duplicate(withClips(clip('a', 0, 60)), 'a');
    expect(findItem(timeline, copyId!)!.from).toBe(60);
  });

  it('detaches audio onto an audio track and mutes the video', () => {
    const { timeline, audioId } = detachAudio(withClips(clip('a', 12, 60)), 'a');
    expect(findItem(timeline, audioId!)).toMatchObject({ trackId: 'a1', mediaKind: 'audio', from: 12, durationInFrames: 60 });
    expect((findItem(timeline, 'a') as MediaItem).volume).toBe(0);
  });

  it('inserts after an item and pushes later ones right', () => {
    const t = insertAfter(withClips(clip('a', 0, 30), clip('b', 30, 30)), 'a', clip('n', 0, 20));
    expect(findItem(t, 'n')!.from).toBe(30);
    expect(findItem(t, 'b')!.from).toBe(50);
  });
});

describe('pending', () => {
  it('resolves into media and slides later items when longer', () => {
    const t0: Timeline = {
      ...withClips(clip('b', 60, 30)),
      items: [
        { id: 'p', trackId: 'v1', from: 0, durationInFrames: 60, type: 'pending', kind: 'generate', label: 'x', jobIds: ['j'], plan: {} },
        clip('b', 60, 30),
      ],
    };
    const t = resolvePending(t0, 'p', { assetId: 'art', mediaKind: 'video', sourceDurationInFrames: 240 });
    expect(findItem(t, 'p')).toMatchObject({ type: 'media', assetId: 'art', durationInFrames: 240 });
    expect(findItem(t, 'b')!.from).toBe(240);
  });

  it('moves an audio result off a video track', () => {
    const t0: Timeline = { ...withClips(), items: [{ id: 'p', trackId: 'v1', from: 0, durationInFrames: 60, type: 'pending', kind: 'music', label: 'm', jobIds: [], plan: {} }] };
    const t = resolvePending(t0, 'p', { assetId: 'track', mediaKind: 'audio', sourceDurationInFrames: 900 });
    expect(t.items.find((i) => i.type === 'media')).toMatchObject({ trackId: 'a1', mediaKind: 'audio' });
  });
});

describe('regenerate', () => {
  it('turns a clip back into a pending shot in place, and can put it back', () => {
    const origin = { prompt: 'a kettle', scene: 0 };
    const t0 = withClips(clip('a', 30, 90, { origin }));
    const t1 = regenerateItem(t0, 'a', 'job-2', { prompt: 'a red kettle' });
    expect(findItem(t1, 'a')).toMatchObject({ type: 'pending', from: 30, durationInFrames: 90, jobIds: ['job-2'], label: 'Regenerating scene 1' });
    const back = restorePrevious(t1, 'a');
    expect(findItem(back, 'a')).toMatchObject({ type: 'media', assetId: 'asset-a', origin });
  });

  it('carries the origin onto the resolved clip', () => {
    const t0: Timeline = { ...withClips(), items: [{ id: 'p', trackId: 'v1', from: 0, durationInFrames: 60, type: 'pending', kind: 'shot', label: 's', jobIds: ['j'], plan: {} }] };
    const t = resolvePending(t0, 'p', { assetId: 'x', mediaKind: 'video', sourceDurationInFrames: 240, origin: { prompt: 'p', scene: 2 } });
    expect((findItem(t, 'p') as MediaItem).origin).toEqual({ prompt: 'p', scene: 2 });
  });
});

describe('snapping', () => {
  it('snaps to the nearest candidate within the threshold', () => {
    const t = { ...withClips(clip('a', 0, 90)), markers: [{ frame: 200, kind: 'beat' as const }] };
    const c = snapCandidates(t, { playhead: 150 });
    expect(snapFrame(93, c, 5)).toEqual({ frame: 90, snapped: true });
    expect(snapFrame(197, c, 5)).toEqual({ frame: 200, snapped: true });
    expect(snapFrame(120, c, 5)).toEqual({ frame: 120, snapped: false });
  });
});

describe('keep ranges (silence cut)', () => {
  it('packs kept source stretches and ripples the track', () => {
    const t0 = withClips(clip('a', 0, 300), clip('b', 300, 30));
    const { timeline, removedFrames } = applyKeepRanges(t0, 'a', [{ start: 0, end: 2 }, { start: 4, end: 6 }]);
    const pieces = timeline.items.filter((i) => i.type === 'media' && i.assetId === 'asset-a').sort((x, y) => x.from - y.from) as MediaItem[];
    expect(pieces.map((p) => [p.from, p.durationInFrames, p.sourceInFrames])).toEqual([[0, 60, 0], [60, 60, 120]]);
    expect(removedFrames).toBe(180);
    expect(findItem(timeline, 'b')!.from).toBe(120);
  });
});

describe('scene and beat cuts', () => {
  it('splits at every frame inside', () => {
    const t = splitAtFrames(withClips(clip('a', 0, 300)), 'a', [100, 200, 400]);
    expect(t.items.map((i) => i.durationInFrames).sort((a, b) => a - b)).toEqual([100, 100, 100]);
  });

  it('lands each cut on a beat', () => {
    const t = cutToBeats(withClips(clip('a', 0, 100), clip('b', 100, 100), clip('c', 200, 100)), ['a', 'b', 'c'], [15, 45, 70, 110], 10);
    const a = findItem(t, 'a')!;
    const b = findItem(t, 'b')!;
    const c = findItem(t, 'c')!;
    expect([a.from, a.durationInFrames]).toEqual([0, 15]);
    expect([b.from, b.durationInFrames]).toEqual([15, 30]);
    expect([c.from, c.durationInFrames]).toEqual([45, 25]);
  });
});

describe('captions', () => {
  it('interpolates words across a segment by length', () => {
    const w = wordsFromSegments([{ start: 0, end: 2, text: 'hi there' }]);
    expect(w).toHaveLength(2);
    expect(w[0]!.start).toBe(0);
    expect(w[1]!.end).toBeCloseTo(2);
  });

  it('chunks at max words, sentence ends and pauses', () => {
    const words = [
      { text: 'one', start: 0, end: 0.3 },
      { text: 'two.', start: 0.3, end: 0.6 },
      { text: 'three', start: 0.6, end: 0.9 },
      { text: 'four', start: 2, end: 2.3 },
    ];
    const items = captionsFromWords(words, { fps: 30, trackId: 'c1', maxWords: 3 });
    expect(items.map((i) => i.words.map((w) => w.text))).toEqual([['one', 'two.'], ['three'], ['four']]);
    expect(items[0]!.from).toBe(0);
    expect(items[2]!.from).toBe(60);
  });
});

describe('reframe', () => {
  it('covers a portrait frame from landscape and never shows an edge', () => {
    const { scale, x } = reframeKeyframes([{ t: 0, cx: 0, cy: 0.5 }, { t: 1, cx: 1, cy: 0.5 }], { width: 1920, height: 1080 }, { width: 1080, height: 1920 }, 30, 0);
    expect(scale).toBeCloseTo(3.16, 1);
    const shownW = 1920 * (1080 / 1920) * scale;
    const maxX = (shownW - 1080) / 2;
    expect(x[0]!.value).toBeCloseTo(maxX, -1);
    expect(x[1]!.value).toBeCloseTo(-maxX, -1);
  });
});

describe('validation, history, reading', () => {
  it('reports overlaps and pending items', () => {
    const t: Timeline = { ...withClips(clip('a', 0, 60), clip('b', 30, 60)) };
    expect(validateTimeline(t).some((i) => i.message.includes('overlaps'))).toBe(true);
  });

  it('undoes and redoes, and a no-op push adds no step', () => {
    const a = withClips();
    const b = addItem(a, clip('x', 0, 10));
    let h = push(createHistory(a), b);
    expect(push(h, b)).toBe(h);
    h = undo(h);
    expect(h.present).toBe(a);
    expect(redo(h).present).toBe(b);
  });

  it('interpolates keyframes and measures duration', () => {
    const kf = [{ frame: 0, value: 0, easing: 'linear' as const }, { frame: 10, value: 100, easing: 'linear' as const }];
    expect(valueAt(kf, 5, 7)).toBe(50);
    expect(valueAt([], 5, 7)).toBe(7);
    expect(durationOf(withClips(clip('a', 0, 60), clip('b', 100, 20)))).toBe(120);
  });
});

describe('selections', () => {
  it('moves a group together, all or nothing', () => {
    const t0 = withClips(clip('a', 0, 30), clip('b', 40, 30), clip('c', 200, 30));
    const moved = moveItems(t0, ['a', 'b'], 60);
    expect([findItem(moved, 'a')!.from, findItem(moved, 'b')!.from]).toEqual([60, 100]);
    // b would land on c: nothing moves.
    expect(moveItems(t0, ['a', 'b'], 150)).toBe(t0);
    expect(moveItems(t0, ['a', 'b'], -10)).toBe(t0);
    // The nearest legal move short of the collision.
    expect(nearestGroupDelta(t0, ['a', 'b'], 150)).toBe(130);
  });

  it('duplicates a selection after itself, spacing kept', () => {
    const { timeline, copyIds } = duplicateItems(withClips(clip('a', 0, 30), clip('b', 40, 30)), ['a', 'b']);
    expect(copyIds).toHaveLength(2);
    expect(copyIds.map((id) => findItem(timeline, id)!.from)).toEqual([70, 110]);
  });

  it('closes gaps between selected items, not across unselected ones', () => {
    const t0 = withClips(clip('a', 0, 30), clip('b', 50, 30), clip('x', 100, 10), clip('c', 150, 30));
    const t = closeGaps(t0, ['a', 'b', 'c']);
    expect(findItem(t, 'b')!.from).toBe(30);
    expect(findItem(t, 'c')!.from).toBe(150);
  });

  it('applies one change to many, and finds a marquee\'s items', () => {
    const t0 = withClips(clip('a', 0, 30), clip('b', 40, 30));
    const t = updateItems(t0, ['a', 'b'], () => ({ volume: 0.5 }) as Partial<MediaItem>);
    expect(t.items.every((i) => i.type === 'media' && i.volume === 0.5)).toBe(true);
    expect(itemsInRange(t0, ['v1'], 20, 45)).toEqual(['a', 'b']);
    expect(itemsInRange(t0, ['a1'], 0, 100)).toEqual([]);
  });
});

describe('fit and tracks', () => {
  it('a slot-fitted result never outgrows its placeholder, and takes the asked volume', () => {
    const t0: Timeline = { ...withClips(clip('b', 90, 30)), items: [{ id: 'p', trackId: 'v1', from: 0, durationInFrames: 90, type: 'pending', kind: 'shot', label: 's', jobIds: ['j'], plan: {} }, clip('b', 90, 30)] };
    const t = resolvePending(t0, 'p', { assetId: 'x', mediaKind: 'video', sourceDurationInFrames: 240, fit: 'slot', volume: 0.4 });
    expect(findItem(t, 'p')).toMatchObject({ durationInFrames: 90, volume: 0.4 });
    expect(findItem(t, 'b')!.from).toBe(90);
  });

  it('moves a track in the stack', () => {
    const t = moveTrack(withClips(), 'a1', 0);
    expect(t.tracks.map((x) => x.id)).toEqual(['a1', 'v1', 't1']);
  });
});
