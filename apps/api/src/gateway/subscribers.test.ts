import { describe, expect, it } from 'vitest';
import { subscribersOf } from './gateway.service.js';

describe('subscribersOf', () => {
  it('reads the channel switcher byline', () => {
    expect(subscribersOf('No subscribers')).toBe(0);
    expect(subscribersOf('12 subscribers')).toBe(12);
    expect(subscribersOf('1 subscriber')).toBe(1);
    expect(subscribersOf('1.2K subscribers')).toBe(1200);
    expect(subscribersOf('@Demo Kitchen34')).toBeNull();
    expect(subscribersOf(null)).toBeNull();
  });
});
