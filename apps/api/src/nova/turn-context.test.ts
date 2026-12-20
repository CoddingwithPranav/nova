import { describe, expect, it } from 'vitest';
import { turnContext } from './nova.service.js';

/**
 * What Nova is told each turn that she cannot know herself. The failures this
 * guards: answering the date from training, and "weather at home" as a guess.
 */
describe('turnContext', () => {
  const places = {
    homeId: 'home',
    places: [
      { id: 'home', name: 'Kathmandu', latitude: 27.7, longitude: 85.3, timezone: 'Asia/Kathmandu' },
      { id: 'tokyo', name: 'Tokyo', latitude: 35.68, longitude: 139.69, timezone: 'Asia/Tokyo' },
    ],
  };
  const now = new Date('2026-09-25T03:00:00Z');

  it('states the date and time at home, and every saved place by id', () => {
    const text = turnContext(places, undefined, now);
    expect(text).toMatch(/Friday,? 25 September 2026/);
    expect(text).toContain('08:45');
    expect(text).toContain('at home in Kathmandu');
    expect(text).toContain('home = Kathmandu (home), Asia/Kathmandu');
    expect(text).toContain('tokyo = Tokyo, Asia/Tokyo');
    expect(text).toContain('"here" means home');
  });

  it('says where the device is when shared, and admits when home is unknown', () => {
    const text = turnContext({ homeId: null, places: [] }, { latitude: 27.67, longitude: 85.32, accuracy: 30 }, now);
    expect(text).toContain('UTC');
    expect(text).toContain('No places are saved yet');
    expect(text).toContain('27.6700, 85.3200 (±30 m)');
  });
});
