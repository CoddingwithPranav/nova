import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { nextStanding, readYoutubeChannelPage, standingOf } from './channel-standing.js';

// Captured 2026-11-06 from www.youtube.com/channel/<id>, signed out: WildVista
// (terminated 2026-11-05), CrystalCut (live), and an id that never existed.
const fixture = (name: string) => readFileSync(new URL(`../fixtures/youtube-channel/${name}.html`, import.meta.url), 'utf8');

describe('readYoutubeChannelPage', () => {
  it('reads a terminated channel off its alert', () => {
    expect(readYoutubeChannelPage(fixture('terminated'))).toEqual({
      state: 'terminated',
      title: null,
      message: "This account has been terminated for violating YouTube or Google's Terms of Service.",
    });
  });

  it('reads a live channel off its metadata', () => {
    expect(readYoutubeChannelPage(fixture('live'))).toMatchObject({ state: 'live', title: 'CrystalCut' });
  });

  it('tells a channel that does not exist from a terminated one', () => {
    expect(readYoutubeChannelPage(fixture('missing'))).toEqual({ state: 'gone', title: null, message: 'This channel does not exist.' });
  });

  it('calls a page it cannot read unknown, never a verdict', () => {
    expect(readYoutubeChannelPage('<html>Before you continue to YouTube</html>').state).toBe('unknown');
    expect(readYoutubeChannelPage('<script>var ytInitialData = {nope;</script>').state).toBe('unknown');
  });
});

describe('nextStanding', () => {
  const t0 = new Date('2026-11-05T00:00:00Z');
  const t1 = new Date('2026-11-06T00:00:00Z');

  it('marks a transition and keeps `since` while nothing changes', () => {
    const first = nextStanding(null, { state: 'live', title: 'X', message: null }, t0);
    expect(first.changed).toBe(true);
    const same = nextStanding(first.standing, { state: 'live', title: 'X', message: null }, t1);
    expect(same).toEqual({ standing: { ...first.standing, checkedAt: t1.toISOString() }, changed: false });
    const gone = nextStanding(same.standing, { state: 'terminated', title: null, message: 'terminated' }, t1);
    expect(gone.changed).toBe(true);
    expect(gone.standing.since).toBe(t1.toISOString());
  });

  it('lets an unreadable page move only the attempt time', () => {
    const live = nextStanding(null, { state: 'live', title: 'X', message: null }, t0).standing;
    const next = nextStanding(live, { state: 'unknown', title: null, message: null }, t1);
    expect(next).toEqual({ standing: { ...live, checkedAt: t1.toISOString() }, changed: false });
  });

  it('reads a stored standing, and nothing from a malformed one', () => {
    const live = nextStanding(null, { state: 'live', title: 'X', message: null }, t0).standing;
    expect(standingOf({ channelId: 'UC1', standing: live })).toEqual(live);
    expect(standingOf({ standing: { state: 'banana' } })).toBeNull();
    expect(standingOf(null)).toBeNull();
  });
});
