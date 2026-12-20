import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Proving a webhook request came from who it claims.
 *
 * Pure, so every rejection case can be asserted directly. This is the only
 * authentication on the only unauthenticated route in the system, which makes
 * it worth testing as its own thing rather than through a controller.
 */

export interface SignatureCheck {
  ok: boolean;
  /** Why it failed. Logged, never returned to the caller. */
  reason?: string;
}

export interface HmacInput {
  /** The body exactly as received. A re-serialised body will not verify. */
  raw: Buffer;
  secret: string;
  provided: string | undefined;
  timestamp: string | undefined;
  /** Seconds. 0 disables the freshness check. */
  toleranceSec: number;
  now: Date;
}

/**
 * Verifies `HMAC-SHA256(secret, "<timestamp>.<raw body>")`.
 *
 * The timestamp is inside the signed material, not beside it. Signing the body
 * alone would make a captured request replayable for as long as the secret
 * lives — an attacker who once observed a valid call could repeat it forever.
 * Including it, and then bounding how old it may be, is what closes that.
 */
export function verifyHmac(input: HmacInput): SignatureCheck {
  if (!input.provided) return { ok: false, reason: 'no signature header' };

  if (input.toleranceSec > 0) {
    if (!input.timestamp) return { ok: false, reason: 'no timestamp header' };

    const sent = Number(input.timestamp);
    if (!Number.isFinite(sent)) return { ok: false, reason: 'timestamp is not a number' };

    // Seconds since the epoch, the convention every provider that does this
    // uses. Milliseconds would be off by a factor of 1000 and always stale.
    const ageSec = Math.abs(input.now.getTime() / 1000 - sent);
    if (ageSec > input.toleranceSec) {
      return { ok: false, reason: `timestamp is ${Math.round(ageSec)}s old` };
    }
  }

  const expected = sign(input.raw, input.secret, input.timestamp);
  return constantTimeEquals(normalise(input.provided), expected)
    ? { ok: true }
    : { ok: false, reason: 'signature does not match' };
}

/** The signature a caller should send. Used by the docs and the tests. */
export function sign(raw: Buffer, secret: string, timestamp: string | undefined): string {
  const material = timestamp ? Buffer.concat([Buffer.from(`${timestamp}.`), raw]) : raw;
  return createHmac('sha256', secret).update(material).digest('hex');
}

export function verifyBearer(provided: string | undefined, secret: string): SignatureCheck {
  if (!provided) return { ok: false, reason: 'no authorization header' };
  const token = provided.replace(/^Bearer\s+/i, '');
  return constantTimeEquals(token, secret) ? { ok: true } : { ok: false, reason: 'token mismatch' };
}

/** Accepts a bare hex digest or a `sha256=` prefixed one, as GitHub sends. */
function normalise(signature: string): string {
  return signature.trim().replace(/^sha256=/i, '').toLowerCase();
}

/**
 * Compares without leaking where the difference is.
 *
 * `timingSafeEqual` throws on a length mismatch, so the lengths are compared
 * first — and that comparison is safe to make in variable time, because the
 * length of a SHA-256 digest is not a secret.
 */
function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
