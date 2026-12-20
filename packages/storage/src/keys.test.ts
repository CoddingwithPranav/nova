import { describe, expect, it } from 'vitest';
import { assertSafeKey, jobPrefixOf, objectKeyFor, objectPrefixOf } from './keys.js';

describe('objectKeyFor', () => {
  it('puts the artifact id between the job and the filename', () => {
    expect(objectKeyFor({ jobId: 'job1', artifactId: 'art1', filename: 'echo.txt' })).toBe(
      'artifacts/job1/art1/echo.txt',
    );
  });

  it('keeps two artifacts of one job apart when they share a filename', () => {
    // The old kind/job/filename layout gave these the same key, so the second
    // write silently destroyed the first — which is what a retry does.
    const first = objectKeyFor({ jobId: 'job1', artifactId: 'art1', filename: 'echo.txt' });
    const second = objectKeyFor({ jobId: 'job1', artifactId: 'art2', filename: 'echo.txt' });
    expect(first).not.toBe(second);
  });

  it('sanitises a filename that would climb out of the namespace', () => {
    expect(objectKeyFor({ jobId: 'job1', artifactId: 'art1', filename: '../../etc/passwd' })).toBe(
      'artifacts/job1/art1/passwd',
    );
  });

  it('sanitises a unicode filename rather than signing it into a header', () => {
    expect(objectKeyFor({ jobId: 'job1', artifactId: 'art1', filename: 'отчёт.pdf' })).toBe(
      'artifacts/job1/art1/_____.pdf',
    );
  });

  it('refuses an id that is not id-shaped', () => {
    // Ids come from the database, so this can only fire if something upstream
    // is passing user input where a cuid belongs.
    expect(() => objectKeyFor({ jobId: 'a/../b', artifactId: 'art1', filename: 'x' })).toThrow(
      /Unsafe jobId/,
    );
  });
});

describe('objectPrefixOf', () => {
  it('reports the directory part of a key', () => {
    // Derived from the key, so it stays right for a row written under an older
    // layout instead of being re-guessed from kind and job id.
    expect(objectPrefixOf('artifacts/job1/art1/echo.txt')).toBe('artifacts/job1/art1');
  });

  it('handles a key with no separator', () => {
    expect(objectPrefixOf('loose.txt')).toBe('');
  });
});

describe('jobPrefixOf', () => {
  it('addresses everything one job produced', () => {
    expect(jobPrefixOf('job1')).toBe('artifacts/job1/');
  });
});

describe('assertSafeKey', () => {
  it.each([
    ['..', '../secrets'],
    ['a nested ..', 'artifacts/../../secrets'],
    ['a leading slash', '/etc/passwd'],
    ['a single dot', 'artifacts/./x'],
    ['an empty segment', 'artifacts//x'],
    ['an empty key', ''],
  ])('refuses %s', (_label, key) => {
    expect(() => assertSafeKey(key)).toThrow();
  });

  it('accepts an ordinary artifact key', () => {
    expect(assertSafeKey('artifacts/job1/art1/echo.txt')).toBe('artifacts/job1/art1/echo.txt');
  });
});
