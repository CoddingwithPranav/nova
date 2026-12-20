import { describe, expect, it } from 'vitest';
import { emptyTimeline, textStyleSchema, type CaptionItem, type TextItem, type Timeline } from '@homelab/shared';
import { assColour, assSupports, assTime, buildAss } from './ass.js';
import { whyNotFfmpeg } from './compile.js';

const title = (extra: Partial<TextItem> = {}): TextItem => ({
  id: 't', trackId: 't1', from: 30, durationInFrames: 60, type: 'text', text: 'Hi {there}',
  style: textStyleSchema.parse({ size: 100, animation: 'pop' }), transform: { x: 0, y: -400, scale: 1, rotation: 0, opacity: 1 }, keyframes: {}, ...extra,
});
const caption = (preset: CaptionItem['preset']): CaptionItem => ({
  id: 'c', trackId: 't1', from: 0, durationInFrames: 30, type: 'caption', preset, position: 0.72,
  words: [{ text: 'one', startFrame: 0, endFrame: 10 }, { text: 'two', startFrame: 10, endFrame: 30 }],
});
const with_ = (...items: Timeline['items']): Timeline => ({ ...emptyTimeline('9:16', 30), items });

describe('ass', () => {
  it('formats colours and times the ASS way', () => {
    expect(assColour('#ff8000')).toBe('&H000080FF&');
    expect(assColour('#000000b3')).toBe('&H4C000000&');
    expect(assTime(3725.456)).toBe('1:02:05.46');
  });

  it('places a popping title where the Player does', () => {
    const doc = buildAss(with_(title()))!;
    expect(doc).toContain('PlayResX: 1080');
    expect(doc).toMatch(/Dialogue: 1,0:00:01.00,0:00:03.00,Default,,0,0,0,,\{.*\\pos\(540,560\).*\\t\(0,260,\\fscx100\\fscy100\)\}Hi \(there\)/);
  });

  it('carries the font, weight, italic, spacing, uppercase and shadow', () => {
    const doc = buildAss(with_(title({ text: 'Big news', style: textStyleSchema.parse({ font: 'Poppins', weight: 800, italic: true, letterSpacing: 4, uppercase: true, shadow: { color: '#ff0000', blur: 8, x: 4, y: 6 } }) })))!;
    const line = doc.split('\n').find((l) => l.startsWith('Dialogue'))!;
    expect(line).toContain('\\fnPoppins');
    expect(line).toContain('\\b900'); // Poppins ships 700 and 900; 800 draws the nearest
    expect(line).toContain('\\i1');
    expect(line).toContain('\\fsp4');
    expect(line).toContain('\\4c&H000000FF&\\xshad4\\yshad6');
    expect(line).toMatch(/\}BIG NEWS$/);
  });

  it('draws a glow as a soft outline in its colour', () => {
    const doc = buildAss(with_(title({ style: textStyleSchema.parse({ font: 'Righteous', stroke: '#00e5ff', strokeWidth: 3, shadow: { color: '#00e5ff', blur: 30, x: 0, y: 0 } }) })))!;
    expect(doc).toContain('\\3c&H00FFE500&\\bord10\\blur15');
  });

  it('karaoke writes one line per word window with the spoken word highlighted', () => {
    const lines = buildAss(with_(caption('karaoke')))!.split('\n').filter((l) => l.startsWith('Dialogue'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('{\\c&H0000E6FF&\\fscx110\\fscy110}ONE');
    expect(lines[1]).toContain('{\\c&H0000E6FF&\\fscx110\\fscy110}TWO');
  });

  it('one-word shows only the word being said, and reveal adds words as they come', () => {
    const one = buildAss(with_(caption('one-word')))!.split('\n').filter((l) => l.startsWith('Dialogue'));
    expect(one.map((l) => l.replace(/\{[^}]*\}/g, '').split(',').pop())).toEqual(['ONE', 'TWO']);
    expect(one[0]).toContain('\\fnAnton');
    const reveal = buildAss(with_(caption('reveal')))!.split('\n').filter((l) => l.startsWith('Dialogue'));
    expect(reveal[0]!.replace(/\{[^}]*\}/g, '')).toMatch(/,ONE$/);
    expect(reveal[1]!.replace(/\{[^}]*\}/g, '')).toMatch(/,ONE TWO$/);
  });

  it('leaves what libass cannot draw to Remotion', () => {
    expect(assSupports(title({ style: textStyleSchema.parse({ animation: 'typewriter' }) }))).toMatch(/types/);
    expect(assSupports(title({ transform: { x: 0, y: 0, scale: 1, rotation: 10, opacity: 1 } }))).toMatch(/rotated/);
    expect(whyNotFfmpeg(with_(title(), caption('bold-centre')))).toBeNull();
    expect(whyNotFfmpeg(with_(title({ keyframes: { y: [{ frame: 0, value: 0, easing: 'linear' }] } })))).toMatch(/keyframed/);
    expect(buildAss(with_())).toBeNull();
  });
});
