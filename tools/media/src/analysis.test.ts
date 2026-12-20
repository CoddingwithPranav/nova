import { describe, expect, it } from 'vitest';
import { detectBeats, keepRanges, parseSceneCuts, parseSilences } from './analysis.js';

// Captured from ffmpeg-static 5.3.0: 1.5 s tone, 1.2 s silence, 1 s tone,
// `-af silencedetect=noise=-35dB:d=0.4 -f null -`.
const SILENCE = `[silencedetect @ 0x7f3280003380] silence_start: 1.499932
[silencedetect @ 0x7f3280003380] silence_end: 2.700068 | silence_duration: 1.200136
`;

// Captured: 2 s testsrc2 then 2 s red, `-vf "select='gt(scene,0.3)',showinfo"`.
const SCENES = `[Parsed_showinfo_1 @ 0x7fc6a00035c0] n:   0 pts:  25600 pts_time:2       duration:    512 duration_time:0.04    fmt:yuv420p cl:left sar:1/1 s:320x240 i:P iskey:0 type:B checksum:217CA531 plane_checksum:[EFD7F182 22B45F86 B1DB541A] mean:[81 90 240] stdev:[0.0 0.0 0.0]
`;

describe('silence', () => {
  it('reads silencedetect', () => {
    expect(parseSilences(SILENCE, 3.7)).toEqual([{ start: 1.499932, end: 2.700068 }]);
  });

  it('runs an unterminated silence to the end', () => {
    expect(parseSilences('[silencedetect @ 0x1] silence_start: 3\n', 5)).toEqual([{ start: 3, end: 5 }]);
  });

  it('keeps the complement, padded', () => {
    expect(keepRanges([{ start: 1.5, end: 2.7 }], 3.7, 0.1)).toEqual([
      { start: 0, end: 1.6 },
      { start: 2.6, end: 3.7 },
    ]);
  });

  it('drops a sliver between two silences', () => {
    expect(keepRanges([{ start: 1, end: 2 }, { start: 2.1, end: 3 }], 4, 0)).toEqual([
      { start: 0, end: 1 },
      { start: 3, end: 4 },
    ]);
  });
});

describe('scenes', () => {
  it('reads showinfo pts_time', () => {
    expect(parseSceneCuts(SCENES)).toEqual([2]);
  });
});

describe('beats', () => {
  it('finds 120 BPM in a click track', () => {
    const rate = 22050;
    const seconds = 8;
    const samples = new Float32Array(rate * seconds);
    // A 10 ms click every half second, starting at 0.25 s.
    for (let beat = 0.25; beat < seconds; beat += 0.5) {
      const at = Math.round(beat * rate);
      for (let i = 0; i < rate * 0.01; i += 1) samples[at + i] = Math.sin(i * 0.9) * 0.8;
    }
    const { bpm, beats } = detectBeats(samples, rate);
    expect(bpm).toBeGreaterThan(115);
    expect(bpm).toBeLessThan(125);
    // Beats land within 30 ms of the clicks — about one hop.
    const clicks = beats.filter((b) => b > 1 && b < 7);
    for (const b of clicks) {
      const nearest = Math.round((b - 0.25) / 0.5) * 0.5 + 0.25;
      expect(Math.abs(b - nearest)).toBeLessThan(0.03);
    }
    expect(clicks.length).toBeGreaterThan(8);
  });

  it('answers nothing for silence', () => {
    expect(detectBeats(new Float32Array(22050 * 2), 22050).beats).toEqual([]);
  });
});
