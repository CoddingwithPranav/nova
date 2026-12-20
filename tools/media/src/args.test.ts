import { describe, expect, it } from 'vitest';
import { buildArgs, joinSlackSeconds, MAX_RUN_MS, MIN_RUN_MS, runBudgetMs } from './args.js';

describe('voiceover', () => {
  it('places each line at its own scene, keeps the picture and lays the video sound low', () => {
    const args = buildArgs({ operation: 'voiceover', inputs: ['v.mp4', 'l1.mp3', 'l2.mp3'], output: 'o.mp4', options: { slotSeconds: 7.6 } });
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('[0:a]volume=0.25[bed]');
    expect(graph).toContain('[1:a]atrim=end=7.2,asetpts=PTS-STARTPTS,adelay=300:all=1[v0]');
    expect(graph).toContain('[2:a]atrim=end=7.2,asetpts=PTS-STARTPTS,adelay=7900:all=1[v1]');
    expect(graph).toContain('[bed][v0][v1]amix=inputs=3:duration=first:normalize=0[out]');
    expect(args.slice(args.indexOf('-c:v'), args.indexOf('-c:v') + 2)).toEqual(['-c:v', 'copy']);
  });

  it('refuses without a slot length', () => {
    expect(() => buildArgs({ operation: 'voiceover', inputs: ['v.mp4', 'l1.mp3'], output: 'o.mp4', options: {} })).toThrow(/slot length/);
  });
});

describe('a long encode', () => {
  it('gives a ten-minute film far more than a Short, within bounds', () => {
    expect(runBudgetMs(40)).toBe(MIN_RUN_MS);
    expect(runBudgetMs(null)).toBe(MIN_RUN_MS);
    // The LittHam film: 60 shots of ~9.6 s — the flat 15 minutes killed its stitch on nova.
    expect(runBudgetMs(576)).toBe(576 * 8 * 1000);
    expect(runBudgetMs(3 * 3600)).toBe(MAX_RUN_MS);
  });

  it('joins and captions with a fast preset unless one is asked for', () => {
    const shape = { width: 1280, height: 720, fps: 30, video: [true, true], audio: [true, true], seconds: [10, 10] };
    const joined = buildArgs({ operation: 'concat', inputs: ['a.mp4', 'b.mp4'], output: 'o.mp4', options: {}, concatShape: shape });
    expect(joined.slice(joined.indexOf('-preset'), joined.indexOf('-preset') + 2)).toEqual(['-preset', 'veryfast']);
    const chosen = buildArgs({ operation: 'concat', inputs: ['a.mp4', 'b.mp4'], output: 'o.mp4', options: { preset: 'slow' }, concatShape: shape });
    expect(chosen.slice(chosen.indexOf('-preset'), chosen.indexOf('-preset') + 2)).toEqual(['-preset', 'slow']);
    const captioned = buildArgs({ operation: 'addSubtitles', inputs: ['a.mp4', 'c.srt'], output: 'o.mp4', options: {} });
    expect(captioned).toContain('veryfast');
    const audio = buildArgs({ operation: 'concat', inputs: ['a.m4a', 'b.m4a'], output: 'o.m4a', options: {}, concatShape: { ...shape, video: [false, false] } });
    expect(audio).not.toContain('-preset');
  });
});

describe('a join\'s length check', () => {
  it('allows a film\'s sixty clips their padding, and still catches a broken timeline', () => {
    expect(joinSlackSeconds(4)).toBe(1);
    // The LittHam film: 601.1 s joined from clips adding up to 599.3 s.
    expect(601.1 - 599.3).toBeLessThan(joinSlackSeconds(60));
    expect(146 - 20).toBeGreaterThan(joinSlackSeconds(4));
  });
});

describe('a ducked mix', () => {
  it('levels both tracks, sets the music under, and dips it while the voice speaks', () => {
    const args = buildArgs({ operation: 'mixAudio', inputs: ['voice.m4a', 'score.m4a'], output: 'o.m4a', options: { duck: true, mixDuration: 'first' } });
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('[0:a]loudnorm=I=-16:TP=-1.5:LRA=11,volume=1,asplit=2[voice][key]');
    expect(graph).toContain('[1:a]loudnorm=I=-16:TP=-1.5:LRA=11,volume=0.3[bedraw]');
    expect(graph).toContain('[bedraw][key]sidechaincompress');
    expect(graph).toContain('amix=inputs=2:duration=first:normalize=0');
  });
});

describe('addSubtitles with no captions', () => {
  it('copies the video as it is when captions are optional', () => {
    const args = buildArgs({ operation: 'addSubtitles', inputs: ['a.mp4'], output: 'o.mp4', options: { passThrough: true } });
    expect(args.join(' ')).toContain('-i a.mp4 -c copy');
    expect(args).not.toContain('-vf');
  });

  it('still refuses when they are not', () => {
    expect(() => buildArgs({ operation: 'addSubtitles', inputs: ['a.mp4'], output: 'o.mp4', options: {} })).toThrow(/needs an \.srt/);
  });
});
