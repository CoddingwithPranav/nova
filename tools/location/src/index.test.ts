import { describe, expect, it } from 'vitest';
import type { Place } from '@homelab/shared';
import { locate, type LocationDeps } from './index.js';

const home: Place = { id: 'home', name: 'Kathmandu', country: 'Nepal', latitude: 27.7, longitude: 85.3, timezone: 'Asia/Kathmandu' };
const office: Place = { id: 'office', name: 'Pokhara', country: 'Nepal', latitude: 28.2, longitude: 83.98, timezone: 'Asia/Kathmandu' };

function deps(places: Place[] = [home, office], homeId: string | null = 'home'): LocationDeps {
  return {
    places: async () => ({ homeId, places }),
    search: async (query) => ({ name: query, region: null, country: 'France', latitude: 48.85, longitude: 2.35, timezone: 'Europe/Paris' }),
    reverse: async (latitude, longitude) => ({ name: 'Lalitpur', region: 'Bagmati', country: 'Nepal', latitude, longitude, timezone: 'Asia/Kathmandu' }),
  };
}

describe('locate', () => {
  it('is home when nothing is said', async () => {
    expect(await locate({}, deps())).toMatchObject({ name: 'Kathmandu', timezone: 'Asia/Kathmandu', source: 'home' });
  });

  it('is the device when a position is given, with its accuracy', async () => {
    const found = await locate({ latitude: 27.67, longitude: 85.32, accuracyMeters: 30 }, deps());
    expect(found).toMatchObject({ name: 'Lalitpur', source: 'device', accuracyMeters: 30 });
  });

  it('reads a saved place, and searches a name', async () => {
    expect(await locate({ source: 'place', place: 'office' }, deps())).toMatchObject({ name: 'Pokhara', source: 'place' });
    expect(await locate({ source: 'search', query: 'Paris' }, deps())).toMatchObject({ timezone: 'Europe/Paris', source: 'search' });
  });

  it('says what to do when there is no home, or no such place', async () => {
    await expect(locate({}, deps([], null))).rejects.toThrow(/No home place/);
    await expect(locate({ source: 'place', place: 'gone' }, deps())).rejects.toThrow(/No saved place/);
    await expect(locate({ source: 'device' }, deps())).rejects.toThrow(/No device position/);
  });
});
