import { describe, expect, it } from 'vitest';
import { decide, partsSince } from './songs.js';

const entry = (title: string, seconds: number, minutesAgo: number) => ({
  value: { title, theme: '', seconds, audio: `a-${title}`, loop: `l-${title}` },
  createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
});
const mixed = (minutesAgo: number) => ({ value: { songs: 3 }, createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() });

describe('songs.collect', () => {
  it('counts only the songs since the last mix, oldest first', () => {
    const parts = partsSince([entry('new2', 200, 10), entry('old', 200, 500), entry('new1', 200, 100)], [mixed(300)]);
    expect(parts.map((part) => part.title)).toEqual(['new1', 'new2']);
  });

  it('counts every song when no mix was made yet, and drops one with no files', () => {
    const broken = { value: { title: 'x', seconds: 100 }, createdAt: new Date().toISOString() };
    expect(partsSince([entry('a', 100, 5), broken], []).map((part) => part.title)).toEqual(['a']);
  });

  it('waits below the target and says how far there is to go', () => {
    const parts = partsSince([entry('a', 600, 3), entry('b', 600, 2)], []);
    expect(decide(parts, 45)).toMatchObject({ decision: 'WAIT', minutes: 20 });
    expect(decide(parts, 45).reason).toMatch(/2 songs, 20 of 45 minutes/);
  });

  it('compiles once the songs reach the target', () => {
    const parts = partsSince(Array.from({ length: 15 }, (_, index) => entry(`s${index}`, 185, 20 - index)), []);
    expect(decide(parts, 45)).toMatchObject({ decision: 'COMPILE', minutes: 46.3 });
  });
});
