import { describe, expect, it } from 'vitest';
import { CAPTION_DESIGNS, CAPTION_PRESETS, TEXT_FONTS, captionFrame, fontOf, weightFor } from './timeline.js';

const words = [
  { text: 'one', startFrame: 0, endFrame: 10 },
  { text: 'two', startFrame: 12, endFrame: 20 },
  { text: 'three', startFrame: 20, endFrame: 30 },
];

describe('captionFrame', () => {
  it('shows the whole line and marks the spoken word', () => {
    expect(captionFrame(words, 'karaoke', 15)).toEqual({ shown: [0, 1, 2], active: 1 });
  });
  it('reveals words as they are said', () => {
    expect(captionFrame(words, 'reveal', 13)).toEqual({ shown: [0, 1], active: 1 });
  });
  it('shows one word at a time, holding the last across a pause', () => {
    expect(captionFrame(words, 'word', 11)).toEqual({ shown: [0], active: 0 });
    expect(captionFrame(words, 'word', 25)).toEqual({ shown: [2], active: 2 });
  });
});

describe('designs and fonts', () => {
  it('every caption design names a font the lab ships', () => {
    for (const preset of CAPTION_PRESETS) expect(TEXT_FONTS.some((f) => f.family === CAPTION_DESIGNS[preset].font)).toBe(true);
  });
  it('picks the nearest weight, the heavier on a tie, and falls back to Inter', () => {
    expect(weightFor('Poppins', 800)).toBe(900);
    expect(weightFor('Anton', 900)).toBe(400);
    expect(fontOf('Comic Sans').family).toBe('Inter');
  });
});
