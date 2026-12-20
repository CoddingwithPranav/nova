import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseReverse, parseSearch } from './index.js';

/** Captured from the live services on 2026-09-25 — the shapes are theirs, not the docs'. */
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

describe('parseSearch', () => {
  it('reads Open-Meteo search results, zone included', () => {
    expect(parseSearch(fixture('open-meteo-search-kathmandu.json'))[0]).toEqual({
      name: 'Kathmandu',
      region: 'Bagmati Province',
      country: 'Nepal',
      latitude: 27.70169,
      longitude: 85.3206,
      timezone: 'Asia/Kathmandu',
    });
  });

  it('treats a name that matched nothing as an empty list — the body has no results key at all', () => {
    expect(parseSearch(fixture('open-meteo-search-none.json'))).toEqual([]);
  });
});

describe('parseReverse', () => {
  it('names a point the way a person would, not the administrative unit', () => {
    expect(parseReverse(fixture('nominatim-reverse-kathmandu.json'))).toEqual({
      name: 'Kathmandu',
      region: 'Bagamati Province',
      country: 'Nepal',
    });
  });

  it('returns nothing for an error body', () => {
    expect(parseReverse({ error: 'Unable to geocode' })).toBeNull();
  });
});
