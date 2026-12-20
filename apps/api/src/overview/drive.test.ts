import { describe, expect, it } from 'vitest';
import { folderUrl, groupByPrefix, parseAbout } from './drive.js';

describe('parseAbout', () => {
  it('reads Drive’s string byte counts, and a missing limit as unlimited', () => {
    expect(
      parseAbout({
        user: { emailAddress: 'me@example.com' },
        storageQuota: { limit: '16106127360', usage: '1234', usageInDrive: '1000', usageInDriveTrash: '34' },
      }),
    ).toEqual({ email: 'me@example.com', quota: { used: 1234, total: 16106127360, inDrive: 1000, inTrash: 34 } });
    expect(parseAbout({ storageQuota: { usage: '5' } }).quota).toEqual({ used: 5, total: null, inDrive: 0, inTrash: 0 });
    expect(parseAbout({}).email).toBeNull();
  });
});

describe('groupByPrefix', () => {
  it('groups by the first key segment, largest first', () => {
    expect(
      groupByPrefix([
        { storageKey: 'artifacts/j1/a1/clip.mp4', bytes: 300n },
        { storageKey: 'uploads/u1/still.png', bytes: 500 },
        { storageKey: 'artifacts/j2/a2/clip.mp4', bytes: 400n },
        { storageKey: 'loose.bin', bytes: 1 },
      ]),
    ).toEqual([
      { name: 'artifacts', bytes: 700, count: 2 },
      { name: 'uploads', bytes: 500, count: 1 },
      { name: 'loose.bin', bytes: 1, count: 1 },
    ]);
  });
});

describe('folderUrl', () => {
  it('links the folder in Drive, or nothing without one', () => {
    expect(folderUrl('abc def')).toBe('https://drive.google.com/drive/folders/abc%20def');
    expect(folderUrl(null)).toBeNull();
  });
});
