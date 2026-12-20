import { describe, expect, it } from 'vitest';
import { pickSong, songKey } from './music-pick.js';

const chart = [
  { title: 'Song A (From "Film")', artist: 'Singer' },
  { title: 'Song B', artist: 'Band' },
  { title: 'Song C', artist: 'Duo' },
];
const picked = (title: string, artist: string, daysAgo: number) => ({
  value: { key: songKey(title, artist) },
  createdAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
});
const since = new Date(Date.now() - 60 * 86_400_000);

describe('music.pick', () => {
  it('takes the top song nobody picked lately', () => {
    expect(pickSong(chart, [], since)).toEqual({ index: 0, repeated: false });
    expect(pickSong(chart, [picked('song a', 'SINGER', 3)], since)).toEqual({ index: 1, repeated: false });
  });

  it('lets a song come back once it is older than the window', () => {
    expect(pickSong(chart, [picked('Song A', 'Singer', 90)], since)).toEqual({ index: 0, repeated: false });
  });

  it('repeats the longest-ago pick when the whole chart was picked lately', () => {
    const history = [picked('Song A', 'Singer', 2), picked('Song B', 'Band', 40), picked('Song C', 'Duo', 10)];
    expect(pickSong(chart, history, since)).toEqual({ index: 1, repeated: true });
  });
});
