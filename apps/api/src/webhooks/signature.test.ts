import { describe, expect, it } from 'vitest';
import { sign, verifyBearer, verifyHmac } from './signature.js';

const SECRET = 'a-shared-secret-value';
const BODY = Buffer.from('{"orderId":"A1"}');
const NOW = new Date('2026-08-27T10:00:00.000Z');
const TIMESTAMP = String(Math.floor(NOW.getTime() / 1000));

const valid = () => sign(BODY, SECRET, TIMESTAMP);

const check = (over: Partial<Parameters<typeof verifyHmac>[0]> = {}) =>
  verifyHmac({
    raw: BODY,
    secret: SECRET,
    provided: valid(),
    timestamp: TIMESTAMP,
    toleranceSec: 300,
    now: NOW,
    ...over,
  });

describe('verifyHmac', () => {
  it('accepts a correctly signed, fresh request', () => {
    expect(check()).toEqual({ ok: true });
  });

  it('accepts the sha256= prefix some senders use', () => {
    expect(check({ provided: `sha256=${valid()}` })).toEqual({ ok: true });
    expect(check({ provided: `SHA256=${valid().toUpperCase()}` })).toEqual({ ok: true });
  });

  it('rejects a body that was altered after signing', () => {
    expect(check({ raw: Buffer.from('{"orderId":"A2"}') }).ok).toBe(false);
  });

  it('rejects the wrong secret', () => {
    expect(check({ secret: 'not-the-secret' }).ok).toBe(false);
  });

  it('rejects a missing signature', () => {
    expect(check({ provided: undefined })).toEqual({ ok: false, reason: 'no signature header' });
  });

  it('rejects a signature of the right shape but wrong value', () => {
    expect(check({ provided: 'f'.repeat(64) }).ok).toBe(false);
  });

  it('rejects a signature of the wrong length without throwing', () => {
    // timingSafeEqual throws on unequal lengths; a length guard has to come
    // first or a short signature is a 500 instead of a 401.
    expect(() => check({ provided: 'abc' })).not.toThrow();
    expect(check({ provided: 'abc' }).ok).toBe(false);
  });
});

describe('replay protection', () => {
  it('rejects a request older than the tolerance', () => {
    // The attack this stops: an attacker who once captured a valid call
    // repeating it forever.
    const old = String(Math.floor(NOW.getTime() / 1000) - 3600);
    const result = verifyHmac({
      raw: BODY,
      secret: SECRET,
      provided: sign(BODY, SECRET, old),
      timestamp: old,
      toleranceSec: 300,
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/old/);
  });

  it('rejects a timestamp too far in the future as well as too far past', () => {
    // A clock skewed forward is as suspicious as one skewed back, and allowing
    // it would let an attacker mint long-lived signatures.
    const future = String(Math.floor(NOW.getTime() / 1000) + 3600);
    expect(
      verifyHmac({
        raw: BODY,
        secret: SECRET,
        provided: sign(BODY, SECRET, future),
        timestamp: future,
        toleranceSec: 300,
        now: NOW,
      }).ok,
    ).toBe(false);
  });

  it('accepts a small skew within tolerance', () => {
    const slightly = String(Math.floor(NOW.getTime() / 1000) - 60);
    expect(
      verifyHmac({
        raw: BODY,
        secret: SECRET,
        provided: sign(BODY, SECRET, slightly),
        timestamp: slightly,
        toleranceSec: 300,
        now: NOW,
      }),
    ).toEqual({ ok: true });
  });

  it('requires a timestamp when the check is on', () => {
    expect(check({ timestamp: undefined }).reason).toBe('no timestamp header');
  });

  it('rejects a timestamp that is not a number', () => {
    expect(check({ timestamp: 'yesterday' }).reason).toMatch(/not a number/);
  });

  it('signs the body alone when the check is disabled', () => {
    // Some senders cannot add a timestamp header. Turning tolerance off must
    // still verify the body rather than accepting anything.
    const unsigned = sign(BODY, SECRET, undefined);
    expect(
      verifyHmac({
        raw: BODY,
        secret: SECRET,
        provided: unsigned,
        timestamp: undefined,
        toleranceSec: 0,
        now: NOW,
      }),
    ).toEqual({ ok: true });

    expect(
      verifyHmac({
        raw: Buffer.from('tampered'),
        secret: SECRET,
        provided: unsigned,
        timestamp: undefined,
        toleranceSec: 0,
        now: NOW,
      }).ok,
    ).toBe(false);
  });
});

describe('the signed material', () => {
  it('includes the timestamp, so a signature is not reusable at another time', () => {
    // If the body alone were signed, the same signature would be valid for
    // every replay regardless of tolerance.
    const t1 = sign(BODY, SECRET, '1000');
    const t2 = sign(BODY, SECRET, '2000');
    expect(t1).not.toBe(t2);
  });

  it('is stable for the same inputs', () => {
    expect(sign(BODY, SECRET, TIMESTAMP)).toBe(sign(BODY, SECRET, TIMESTAMP));
  });
});

describe('verifyBearer', () => {
  it('accepts the token with or without the Bearer prefix', () => {
    expect(verifyBearer('Bearer tok_123', 'tok_123')).toEqual({ ok: true });
    expect(verifyBearer('tok_123', 'tok_123')).toEqual({ ok: true });
  });

  it('rejects a wrong or absent token', () => {
    expect(verifyBearer('Bearer nope', 'tok_123').ok).toBe(false);
    expect(verifyBearer(undefined, 'tok_123').ok).toBe(false);
  });

  it('does not throw on a length mismatch', () => {
    expect(() => verifyBearer('Bearer x', 'a-much-longer-token')).not.toThrow();
  });
});
