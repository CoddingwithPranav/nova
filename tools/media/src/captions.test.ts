import { describe, expect, it } from 'vitest';
import { capcutAss, parseSrt } from './captions.js';

const SRT = '1\n00:00:00,300 --> 00:00:09,700\nThe detective found the missing laddoo under the table.\n\n2\n00:00:10,300 --> 00:00:19,700\nअरे! यह लड्डू तो गायब था।\n';

describe('CapCut captions', () => {
  it('reads SRT back into cues', () => {
    const cues = parseSrt(SRT);
    expect(cues).toHaveLength(2);
    expect(cues[0]).toMatchObject({ startSeconds: 0.3, endSeconds: 9.7 });
    expect(cues[1]!.text).toBe('अरे! यह लड्डू तो गायब था।');
  });

  it('shows at most three words at a time, the spoken one in yellow', () => {
    const ass = capcutAss(parseSrt(SRT), 1280, 720);
    const lines = ass.split('\n').filter((line) => line.startsWith('Dialogue:'));
    // One event per word: 9 English, 6 Hindi.
    expect(lines).toHaveLength(15);
    for (const line of lines) {
      const text = line.split(',,0,0,0,,')[1]!.replace(/\{[^}]*\}/g, '');
      expect(text.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(3);
      expect(line).toContain('\\c&H0000E6FF&');
    }
  });

  it('times a line to how long it takes to say, not the whole shot', () => {
    const ass = capcutAss(parseSrt(SRT), 1280, 720);
    const firstLine = ass.split('\n').filter((line) => line.startsWith('Dialogue:')).slice(0, 9);
    const lastEnd = firstLine.at(-1)!.split(',')[2]!;
    // Nine words at 2.5 a second is 3.6 s, plus a beat to read the last word — well before the shot's 9.7 s.
    expect(lastEnd).toBe('0:00:04.50');
  });
});
