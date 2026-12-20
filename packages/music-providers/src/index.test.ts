import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpClient } from '@homelab/tool-sdk';
import {
  appleGlobalChart,
  dedupeHits,
  parseAppleChart,
  rankAcrossCharts,
  deezerTrack,
  interleave,
  licenseLabel,
  parseDeezerList,
  parseItunesList,
  parseOpenverseAudio,
  parseOpenverseSearch,
  searchOpenverse,
  MusicSourceError,
} from './index.js';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as never;

/** Answers every request with one captured body, remembering the URL. */
function fakeHttp(body: unknown, status = 200): HttpClient & { urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    request: async (url: string) => {
      urls.push(url);
      return {
        status,
        statusText: '',
        headers: {},
        url,
        redirects: [],
        durationMs: 1,
        body: Buffer.from(JSON.stringify(body)),
      };
    },
  };
}

describe('Openverse (captured 2026-09-27)', () => {
  it('reads whole CC tracks with their licence and credit', () => {
    const hits = parseOpenverseSearch(fixture('openverse-search-lofi.json'));
    expect(hits.length).toBeGreaterThan(0);
    const first = hits[0]!;
    expect(first).toMatchObject({
      source: 'openverse',
      title: 'Lofi House',
      artist: 'AstroShroom',
      durationSec: 123,
      copyrighted: false,
      isPreview: false,
      license: 'CC BY-SA 3.0',
    });
    expect(first.audioUrl).toContain('jamendo.com');
    expect(first.attribution).toContain('AstroShroom');
  });

  it('reads one track by id, the way an import re-resolves it', () => {
    expect(parseOpenverseAudio(fixture('openverse-audio.json'))?.id).toBe(
      'f102eb5d-b008-4a74-aa3d-1120fba29d08',
    );
  });

  it('asks only for music that may be used commercially and adapted (no BY-ND)', async () => {
    const http = fakeHttp(fixture('openverse-search-lofi.json'));
    await searchOpenverse('lofi', { http });
    expect(http.urls[0]).toContain('license_type=commercial%2Cmodification');
    expect(http.urls[0]).toContain('category=music');
  });

  it('needs no credit for CC0', () => {
    expect(licenseLabel('cc0', '1.0')).toBe('CC0');
    expect(
      parseOpenverseAudio({
        id: 'x',
        url: 'https://a/b.mp3',
        license: 'cc0',
        title: 't',
        creator: 'c',
      })?.attribution,
    ).toBeNull();
  });
});

describe('Deezer (captured 2026-09-27)', () => {
  it('reads search results as copyrighted previews', () => {
    const hits = parseDeezerList(fixture('deezer-search-blinding-lights.json'));
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]).toMatchObject({
      source: 'deezer',
      copyrighted: true,
      isPreview: true,
      license: '©',
    });
    expect(hits[0]!.audioUrl).toMatch(/dzcdn\.net/);
  });

  it('reads the global chart', () => {
    expect(parseDeezerList(fixture('deezer-chart-global.json'))[0]?.title).toBe(
      'Dracula (with JENNIE)',
    );
  });

  it('re-reads a track by id for a fresh preview URL', async () => {
    const hit = await deezerTrack('3818963601', { http: fakeHttp(fixture('deezer-track.json')) });
    expect(hit?.id).toBe('3818963601');
  });

  it('turns an error body into an error', () => {
    expect(() => parseDeezerList({ error: { message: 'Quota limit exceeded' } })).toThrow(
      MusicSourceError,
    );
  });
});

describe('iTunes (captured 2026-09-27)', () => {
  it('reads songs with a larger artwork', () => {
    const hits = parseItunesList(fixture('itunes-search-blinding-lights.json'));
    expect(hits[0]).toMatchObject({
      source: 'itunes',
      title: 'Blinding Lights',
      copyrighted: true,
      durationSec: 215,
    });
    expect(hits[0]!.artworkUrl).toContain('300x300bb');
    expect(parseItunesList(fixture('itunes-lookup.json'))[0]?.id).toBe('1513133940');
  });
});

describe('mixing', () => {
  it('drops the same song from a second source', () => {
    const [d] = parseDeezerList(fixture('deezer-search-blinding-lights.json'));
    const same = { ...d!, source: 'itunes' as const, id: '1' };
    expect(dedupeHits([d!, same])).toHaveLength(1);
  });

  it('alternates two lists', () => {
    expect(interleave([1, 3, 5], [2])).toEqual([1, 2, 3, 5]);
  });
});

describe('the global chart from Apple (captured 2026-09-27)', () => {
  it('reads a storefront chart as ranked ids', () => {
    const entries = parseAppleChart(fixture('apple-chart-gb.json'));
    expect(entries).toHaveLength(5);
    expect(entries[0]).toMatchObject({ rank: 1, title: 'Patient Zero' });
  });

  it('ranks a song charting in two places above one charting in one', () => {
    const [a, b] = parseItunesList(fixture('itunes-lookup-gb.json'));
    const chart = (ids: string[]) => ({
      entries: ids.map((id, i) => ({ id, rank: i + 1, title: '', artist: '' })),
      hits: [a!, b!],
    });
    // a tops one chart; b is second in one and first in the other.
    const ranked = rankAcrossCharts([chart([a!.id, b!.id]), chart([b!.id, 'x'])]);
    expect(ranked.map((h) => h.id)).toEqual([b!.id, a!.id]);
  });

  it('builds the chart through the lookup, per storefront', async () => {
    const urls: string[] = [];
    const http = {
      request: async (url: string) => {
        urls.push(url);
        const body = url.includes('rss.marketingtools')
          ? fixture('apple-chart-gb.json')
          : fixture('itunes-lookup-gb.json');
        return {
          status: 200,
          statusText: '',
          headers: {},
          url,
          redirects: [],
          durationMs: 1,
          body: Buffer.from(JSON.stringify(body)),
        };
      },
    };
    const hits = await appleGlobalChart({ http }, ['gb']);
    expect(hits.length).toBe(5);
    expect(hits[0]!.title).toBe('Patient Zero');
    expect(urls.some((u) => u.includes('country=gb'))).toBe(true);
  });

  it("reads Deezer's empty answer from a country it does not serve as no songs", () => {
    expect(parseDeezerList(fixture('deezer-chart-empty-in.json'))).toEqual([]);
  });
});
