import { describe, expect, it } from 'vitest';
import { emptyTimeline, valueAt, type MediaItem, type Timeline } from '@homelab/shared';
import { applyMotion, clearKeyframes, removeKeyframe, setKeyframe } from './keyframes.js';
import { cutWords, wordsInItem } from './smart.js';
import { findItem } from './ops.js';

function clip(extra: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'a', trackId: 'v1', from: 0, durationInFrames: 300, type: 'media', mediaKind: 'video', assetId: 'x',
    sourceInFrames: 0, sourceDurationInFrames: 300, speed: 1, volume: 1, fadeInFrames: 0, fadeOutFrames: 0,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }, crop: { left: 0, top: 0, right: 0, bottom: 0 },
    filters: { brightness: 1, contrast: 1, saturation: 1, sepia: 0, grayscale: 0, hue: 0 }, keyframes: {}, ...extra,
  };
}
const withItem = (item: MediaItem): Timeline => ({ ...emptyTimeline('9:16', 30), items: [item] });
const kf = (t: Timeline) => (findItem(t, 'a') as MediaItem).keyframes;

describe('keyframes', () => {
  it('adds sorted, replaces on the same frame, clamps to the item', () => {
    let t = setKeyframe(withItem(clip()), 'a', 'scale', 100, 2);
    t = setKeyframe(t, 'a', 'scale', 0, 1);
    t = setKeyframe(t, 'a', 'scale', 100, 3);
    t = setKeyframe(t, 'a', 'scale', 999, 4);
    expect(kf(t).scale!.map((k) => [k.frame, k.value])).toEqual([[0, 1], [100, 3], [300, 4]]);
  });

  it('removes one and clears a property', () => {
    let t = setKeyframe(setKeyframe(withItem(clip()), 'a', 'x', 0, 0), 'a', 'x', 50, 10);
    t = removeKeyframe(t, 'a', 'x', 50);
    expect(kf(t).x).toHaveLength(1);
    expect(kf(clearKeyframes(t, 'a', 'x')).x).toBeUndefined();
  });

  it('a zoom-in motion grows the picture over the item', () => {
    const t = applyMotion(withItem(clip()), 'a', 'zoom-in');
    expect(valueAt(kf(t).scale, 0, 1)).toBe(1);
    expect(valueAt(kf(t).scale, 300, 1)).toBeCloseTo(1.2);
  });
});

describe('text-based editing', () => {
  const transcript = [
    { text: 'So', start: 0.0, end: 0.3 },
    { text: 'um', start: 0.5, end: 0.9 },
    { text: 'this', start: 1.2, end: 1.5 },
    { text: 'works', start: 1.6, end: 2.0 },
  ];

  it('lists only the words the item plays', () => {
    const item = clip({ sourceInFrames: 15, durationInFrames: 30, transcript });
    expect(wordsInItem(item, 30).map((w) => w.text)).toEqual(['um', 'this']);
  });

  it('cutting a word removes it and the pause around it, keeping the transcript', () => {
    const { timeline, removedFrames } = cutWords(withItem(clip({ durationInFrames: 60, transcript })), 'a', [1], 0);
    // "um" plus its pauses: from the end of "So" (0.3) to the start of "this" (1.2) = 0.9 s.
    expect(removedFrames).toBe(27);
    const pieces = timeline.items.filter((i) => i.type === 'media') as MediaItem[];
    expect(pieces).toHaveLength(2);
    expect(pieces.every((p) => p.transcript?.length === 4)).toBe(true);
  });

  it('cuts adjacent words as one stretch', () => {
    const { timeline } = cutWords(withItem(clip({ durationInFrames: 60, transcript })), 'a', [1, 2], 0);
    expect(timeline.items).toHaveLength(2);
  });
});

describe('duckUnder', () => {
  it('dips music under a voice and brings it back', async () => {
    const { duckUnder } = await import('./keyframes.js');
    const music = clip({ id: 'm', trackId: 'a1', mediaKind: 'audio', durationInFrames: 300, volume: 0.8 });
    const voice = clip({ id: 'v', trackId: 'a1', mediaKind: 'audio', from: 60, durationInFrames: 60 });
    const t = duckUnder({ ...emptyTimeline('9:16', 30), items: [music, voice] }, 'm', ['v'], 0.25, 6);
    const keys = (findItem(t, 'm') as MediaItem).keyframes.volume!;
    expect(keys.map((k) => [k.frame, k.value])).toEqual([[54, 0.8], [60, 0.2], [120, 0.2], [126, 0.8]]);
    expect(valueAt(keys, 90, 0.8)).toBeCloseTo(0.2);
    expect(valueAt(keys, 200, 0.8)).toBeCloseTo(0.8);
  });
});
