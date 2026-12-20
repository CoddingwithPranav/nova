import { describe, expect, it } from 'vitest';
import { captionStyleOf, narrationSrt, reelLengthOf, sceneCaptionsSrt, TOPIC_SCENE_RUNS } from './topic-video.js';

describe('narrationSrt', () => {
  it('puts line N over scene N, starting with its voice', () => {
    expect(TOPIC_SCENE_RUNS).toBeCloseTo(14.35);
    const srt = narrationSrt(['पहली', '', 'तीसरी']);
    expect(srt).toBe('1\n00:00:00,300 --> 00:00:14,150\nपहली\n\n2\n00:00:29,000 --> 00:00:42,850\nतीसरी\n');
  });
});

describe('reelLengthOf', () => {
  it('sizes a video to the reel it came from', () => {
    expect(reelLengthOf(30)).toEqual({ sceneCount: 3, minSeconds: 27, maxSeconds: 33 });
    expect(reelLengthOf(15)).toMatchObject({ sceneCount: 2 });
    expect(reelLengthOf(47)?.sceneCount).toBe(4);
  });

  it('keeps every range inside what its scenes can run, beats at least 6 s', () => {
    for (let seconds = 1; seconds <= 200; seconds += 1) {
      const length = reelLengthOf(seconds)!;
      expect(length.sceneCount).toBeGreaterThanOrEqual(2);
      expect(length.sceneCount).toBeLessThanOrEqual(6);
      expect(length.minSeconds).toBeLessThanOrEqual(length.maxSeconds);
      expect(length.minSeconds).toBeGreaterThanOrEqual(length.sceneCount * 6);
      expect(length.maxSeconds).toBeLessThanOrEqual(length.sceneCount * TOPIC_SCENE_RUNS);
    }
  });

  it('answers null for an unknown length', () => {
    expect(reelLengthOf(null)).toBeNull();
    expect(reelLengthOf(0)).toBeNull();
    expect(reelLengthOf(Number.NaN)).toBeNull();
  });
});

describe('captionStyleOf', () => {
  it('reads the source caption look', () => {
    expect(captionStyleOf('bold centered captions on every beat')).toBe('bold-centre');
    expect(captionStyleOf('word-by-word karaoke highlight')).toBe('capcut');
    expect(captionStyleOf('small subtitles at the bottom')).toBe('bottom');
    expect(captionStyleOf(undefined)).toBe('bold-centre');
  });
});

describe('sceneCaptionsSrt', () => {
  it('times each line over its own scene and skips an empty one', () => {
    const srt = sceneCaptionsSrt(['चाय पियोगे?', '', 'Done!'], [8, 6, 9]);
    expect(srt).toBe('1\n00:00:00,300 --> 00:00:07,800\nचाय पियोगे?\n\n2\n00:00:14,300 --> 00:00:22,800\nDone!\n');
  });
});
