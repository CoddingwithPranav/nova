import { describe, expect, it, vi } from 'vitest';
import { isTransientDbError, withDbRetry } from './db-retry.js';

describe('isTransientDbError', () => {
  it('recognises a Postgres connection blip by message', () => {
    expect(isTransientDbError(new Error("Can't reach database server at `postgres`:5432"))).toBe(true);
    expect(isTransientDbError(new Error('getaddrinfo EAI_AGAIN postgres'))).toBe(true);
    expect(isTransientDbError(new Error('connect ECONNREFUSED 172.19.0.5:5432'))).toBe(true);
  });

  it('does not flag an ordinary validation or constraint error', () => {
    expect(isTransientDbError(new Error('Unique constraint failed on the fields: (`id`)'))).toBe(false);
    expect(isTransientDbError(new Error('Record to update not found.'))).toBe(false);
  });
});

describe('withDbRetry', () => {
  it('returns the result on the first try when nothing fails', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    await expect(withDbRetry(fn, { baseDelayMs: 1 })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries a transient error and succeeds once the blip clears', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("Can't reach database server at `postgres`"))
      .mockRejectedValueOnce(new Error('getaddrinfo EAI_AGAIN postgres'))
      .mockResolvedValue('ok');
    await expect(withDbRetry(fn, { baseDelayMs: 1 })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('throws a non-transient error immediately, without retrying', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('Unique constraint failed'));
    await expect(withDbRetry(fn, { baseDelayMs: 1 })).rejects.toThrow('Unique constraint failed');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('gives up after the configured attempts and throws the last error', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
    await expect(withDbRetry(fn, { attempts: 3, baseDelayMs: 1 })).rejects.toThrow('ECONNREFUSED');
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
