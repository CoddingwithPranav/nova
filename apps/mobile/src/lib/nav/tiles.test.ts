import { drawerTiles, failedRuns, liveRuns } from './tiles';

describe('drawer tiles', () => {
  it('lists every top-level destination once, chats included', () => {
    const tiles = drawerTiles({ waitingReviews: 0, failedRuns: 0 });
    expect(tiles.map((tile) => tile.key)).toEqual(['performance', 'notifications', 'tools', 'files', 'apps', 'runs', 'review', 'accounts', 'settings', 'chats']);
    expect(new Set(tiles.map((tile) => tile.label)).size).toBe(tiles.length);
  });

  it('routes every tile but chats to a screen', () => {
    for (const tile of drawerTiles({ waitingReviews: 0, failedRuns: 0 })) {
      if (tile.key === 'chats') expect(tile.href).toBeNull();
      else expect(tile.href).toMatch(/^\//);
    }
  });

  it('badges failed runs as an alert and waiting reviews as signal', () => {
    const tiles = drawerTiles({ waitingReviews: 3, failedRuns: 2 });
    expect(tiles.find((tile) => tile.key === 'runs')).toMatchObject({ badge: 2, tone: 'alert' });
    expect(tiles.find((tile) => tile.key === 'review')).toMatchObject({ badge: 3, tone: 'signal' });
    expect(tiles.filter((tile) => tile.badge > 0)).toHaveLength(2);
  });

  it('badges unread notifications', () => {
    expect(drawerTiles({ waitingReviews: 0, failedRuns: 0, unreadNotifications: 5 }).find((tile) => tile.key === 'notifications')).toMatchObject({ badge: 5, href: '/notifications' });
  });
});

describe('run counts', () => {
  it('reads failed and live runs from the stats map, missing as zero', () => {
    expect(failedRuns({ FAILED: 4 })).toBe(4);
    expect(failedRuns(undefined)).toBe(0);
    expect(liveRuns({ RUNNING: 2, QUEUED: 1, FAILED: 9 })).toBe(3);
    expect(liveRuns({})).toBe(0);
  });
});
