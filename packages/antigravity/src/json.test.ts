import { describe, expect, it } from 'vitest';
import { extractJsonBy, extractJsonFrom, extractJsonObjects, jsonNumber, jsonStrings } from './json.js';

describe('extractJsonFrom', () => {
  it('repairs a raw line break and a quotation mark inside a string', () => {
    expect(extractJsonFrom('{"a": "line one\nthe "eyes" glow"}', 0)).toEqual({ a: 'line one\nthe "eyes" glow' });
  });
});

describe('extractJsonBy', () => {
  it('skips an object that never closed for the complete one after it', () => {
    const reply = '{"title": "Half, "sections": [ … {"title": "Whole", "sections": [{"heading": "A"}], "promise": "p"}';
    expect(extractJsonBy(reply, ['title', 'sections', 'promise'])).toMatchObject({ title: 'Whole' });
  });

  it('prefers the wrapper to a nested object that happens to parse', () => {
    const reply = '```json\n{"researched": ["x"], "problems": [{"title": "t"}]}\n```';
    expect(extractJsonBy(reply, ['researched', 'problems'])).toHaveProperty('problems');
  });

  it('answers null when nothing carries a wanted field', () => {
    expect(extractJsonBy('{"other": 1}', ['title'])).toBeNull();
  });
});

describe('extractJsonObjects', () => {
  it('returns list items once each, never their nested objects', () => {
    const reply = '[{"title": "a", "problem": "p", "meta": {"title": "nested", "problem": "n"}}, {"title": "b", "problem": "q"}]';
    expect(extractJsonObjects(reply, ['title', 'problem']).map((item) => item['title'])).toEqual(['a', 'b']);
  });
});

describe('coercions', () => {
  it('reads bullet lines and clamps numbers', () => {
    expect(jsonStrings('- one\n2. two\n\n• three')).toEqual(['one', 'two', 'three']);
    expect(jsonNumber('$12.50', 0, 10, 1)).toBe(10);
    expect(jsonNumber('n/a', 0, 10, 3)).toBe(3);
  });
});
