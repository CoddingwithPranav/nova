import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const VALID = {
  DATABASE_URL: 'postgresql://homelab:homelab@localhost:5434/homelab',
  REDIS_URL: 'redis://localhost:6380',
  BETTER_AUTH_SECRET: 'a-secret-long-enough-to-pass',
};

describe('loadConfig', () => {
  it('applies defaults for everything optional', () => {
    const config = loadConfig(VALID);
    expect(config.API_PORT).toBe(3001);
    expect(config.CORS_ORIGIN).toBe('http://localhost:3000');
    expect(config.NODE_ENV).toBe('development');
  });

  it('coerces the port from a string, as the environment supplies it', () => {
    expect(loadConfig({ ...VALID, API_PORT: '4000' }).API_PORT).toBe(4000);
  });

  it('fails fast when the database URL is missing', () => {
    const { DATABASE_URL: _omitted, ...rest } = VALID;
    expect(() => loadConfig(rest)).toThrow(/DATABASE_URL/);
  });

  it('rejects a weak auth secret rather than booting with one', () => {
    expect(() => loadConfig({ ...VALID, BETTER_AUTH_SECRET: 'short' })).toThrow(
      /at least 16 characters/,
    );
  });
});
