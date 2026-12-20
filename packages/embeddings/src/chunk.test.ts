import { describe, expect, it } from 'vitest';
import { chunk } from './chunk.js';

/**
 * What the chunker decides, retrieval can find; what it splits badly, nothing
 * can. These hold the two properties that matter: a heading stays with its
 * body, and nothing silently disappears.
 */

describe('chunking', () => {
  it('keeps a short document whole', () => {
    const out = chunk('One short paragraph about the sea.');
    expect(out).toHaveLength(1);
    expect(out[0]?.text).toBe('One short paragraph about the sea.');
  });

  it('is empty for empty input', () => {
    expect(chunk('')).toEqual([]);
    expect(chunk('   \n\n  ')).toEqual([]);
  });

  it('splits on headings, one section each', () => {
    const out = chunk('# First\nbody one\n\n# Second\nbody two');
    expect(out).toHaveLength(2);
    expect(out[0]?.text).toContain('First');
    expect(out[1]?.text).toContain('Second');
  });

  it('keeps a heading with its own body', () => {
    // The heading is often the only place the subject is named. Cut it off and
    // the section retrieves for nothing.
    const out = chunk('## Credentials\nA credential field is always a literal.');
    expect(out[0]?.text).toContain('Credentials');
    expect(out[0]?.text).toContain('always a literal');
  });

  it('splits a long section and overlaps the seam', () => {
    const paragraph = 'The sea is wide and grey. '.repeat(40);
    const out = chunk(paragraph, { maxChars: 300, overlapChars: 60 });

    expect(out.length).toBeGreaterThan(1);
    for (const piece of out) expect(piece.text.length).toBeLessThanOrEqual(400);
  });

  it('loses no words when it splits', () => {
    const text = Array.from({ length: 60 }, (_, i) => `sentence number ${i}.`).join(' ');
    const out = chunk(text, { maxChars: 200, overlapChars: 0 });

    const rejoined = out.map((piece) => piece.text).join(' ');
    for (let i = 0; i < 60; i += 1) expect(rejoined).toContain(`sentence number ${i}.`);
  });

  it('cuts a single sentence longer than the limit rather than dropping it', () => {
    const monster = `${'x'.repeat(900)}.`;
    const out = chunk(monster, { maxChars: 200 });

    expect(out.length).toBeGreaterThan(1);
    expect(out.map((p) => p.text).join('').length).toBeGreaterThanOrEqual(900);
  });

  it('numbers chunks in order, so a source id is stable', () => {
    const out = chunk('# A\nbody\n\n# B\nbody\n\n# C\nbody');
    expect(out.map((piece) => piece.index)).toEqual([0, 1, 2]);
  });
});
