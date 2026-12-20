import { describe, expect, it } from 'vitest';
import { formatTranscript, toSrt, toVtt } from './subtitles.js';

const segments = [
  { start: 0, end: 1.5, text: 'Hello there.' },
  { start: 3661.25, end: 3662, text: 'An hour later.' },
];

describe('subtitles', () => {
  it('writes SRT with comma milliseconds and 1-based cues', () => {
    expect(toSrt(segments)).toBe(
      '1\n00:00:00,000 --> 00:00:01,500\nHello there.\n\n2\n01:01:01,250 --> 01:01:02,000\nAn hour later.\n',
    );
  });

  it('writes VTT with its header and dot milliseconds', () => {
    expect(toVtt(segments).startsWith('WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nHello there.\n')).toBe(true);
  });

  it('passes plain text through and nests JSON', () => {
    expect(formatTranscript('Hi', segments, 'text')).toBe('Hi');
    expect(JSON.parse(formatTranscript('Hi', segments, 'json'))).toEqual({ text: 'Hi', segments });
  });
});
