import { describe, expect, it } from 'vitest';
import { storyboardSchema, timelineSchema } from '@homelab/shared';
import { appendStoryboard, buildIdeaProject, storyboardToTimeline } from './storyboard.js';
import { extendFrameInput } from './smart.js';

describe('storyboardToTimeline', () => {
  it('lays shots end to end with their captions, generating nothing', () => {
    const board = storyboardSchema.parse({
      aspect: '9:16',
      style: 'Warm film look.',
      shots: [
        { prompt: 'A kettle boils', durationSeconds: 4, caption: 'Morning' },
        { prompt: 'Steam fills the window', durationSeconds: 6, camera: 'dolly-in' },
      ],
    });
    const t = storyboardToTimeline(board, 30);
    expect(timelineSchema.safeParse(t).success).toBe(true);
    const shots = t.items.filter((i) => i.type === 'pending');
    expect(shots.map((s) => [s.from, s.durationInFrames])).toEqual([[0, 120], [120, 180]]);
    expect(shots.every((s) => s.type === 'pending' && s.jobIds.length === 0 && s.kind === 'shot')).toBe(true);
    expect(shots[1]!.type === 'pending' && shots[1]!.plan['prompt']).toBe('Steam fills the window Warm film look.');
    expect(t.items.filter((i) => i.type === 'text').map((i) => i.type === 'text' && i.text)).toEqual(['Morning']);
    expect([t.width, t.height]).toEqual([1080, 1920]);
  });
});

describe('appendStoryboard', () => {
  it('adds scenes after the project\'s end and continues its scene numbers', () => {
    const board = storyboardSchema.parse({ shots: [{ prompt: 'one', durationSeconds: 2, caption: 'Hi' }, { prompt: 'two', durationSeconds: 3 }] });
    const first = storyboardToTimeline(board, 30);
    const t = appendStoryboard(first, board);
    const shots = t.items.filter((i) => i.type === 'pending').sort((a, b) => a.from - b.from);
    expect(shots.map((s) => [s.from, s.type === 'pending' && s.plan['scene']])).toEqual([[0, 0], [60, 1], [150, 2], [210, 3]]);
    expect(t.items.filter((i) => i.type === 'text')).toHaveLength(2);
    expect(timelineSchema.safeParse(t).success).toBe(true);
  });
});

describe('extendFrameInput', () => {
  const clip = (extra: Record<string, unknown>) => ({
    id: 'a', trackId: 'v1', from: 0, type: 'media', mediaKind: 'video', assetId: 'x', speed: 1, volume: 1, fadeInFrames: 0, fadeOutFrames: 0,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }, crop: { left: 0, top: 0, right: 0, bottom: 0 },
    filters: { brightness: 1, contrast: 1, saturation: 1, sepia: 0, grayscale: 0, hue: 0 }, keyframes: {}, ...extra,
  }) as never;

  it('uses lastFrame for a clip that plays to its end — a timestamp seek there overshoots', () => {
    expect(extendFrameInput(clip({ sourceInFrames: 0, durationInFrames: 240, sourceDurationInFrames: 240 }), 30)).toEqual({ operation: 'lastFrame' });
    expect(extendFrameInput(clip({ sourceInFrames: 0, durationInFrames: 225, sourceDurationInFrames: 240 }), 30)).toEqual({ operation: 'lastFrame' });
  });

  it('takes a frame just inside the cut of a trimmed clip', () => {
    expect(extendFrameInput(clip({ sourceInFrames: 0, durationInFrames: 150, sourceDurationInFrames: 240 }), 30)).toEqual({ operation: 'extractFrame', atSeconds: 4.9 });
  });
});

describe('buildIdeaProject', () => {
  const board = storyboardSchema.parse({
    shots: [
      { prompt: 'a kettle', durationSeconds: 4, voice: 'Every morning starts here.' },
      { prompt: 'steam', durationSeconds: 3 },
      { prompt: 'first sip', durationSeconds: 5, voice: 'And this is why.' },
    ],
  });

  it('lays scenes, a voice line at each voiced scene, and music under everything — all separate', () => {
    const { timeline, scenes, voices, music } = buildIdeaProject(board, { fps: 30, voice: true, music: true });
    expect(timeline.tracks.map((t) => t.name)).toEqual(expect.arrayContaining(['Voice', 'Music']));
    expect(scenes.map((s) => s.scene)).toEqual([0, 1, 2]);
    const froms = voices.map((v) => timeline.items.find((i) => i.id === v.itemId)!.from);
    expect(froms).toEqual([0, 210]);
    const bed = timeline.items.find((i) => i.id === music!.itemId)!;
    expect([bed.from, bed.durationInFrames]).toEqual([0, 360]);
    expect(timelineSchema.safeParse(timeline).success).toBe(true);
    expect(timeline.items.filter((i) => i.type === 'pending').every((i) => i.type === 'pending' && i.jobIds.length === 0)).toBe(true);
  });

  it('adds nothing it was not asked for', () => {
    const { voices, music, timeline } = buildIdeaProject(board, { voice: false, music: false });
    expect(voices).toEqual([]);
    expect(music).toBeNull();
    expect(timeline.tracks.filter((t) => t.kind === 'audio')).toHaveLength(1);
  });
});
