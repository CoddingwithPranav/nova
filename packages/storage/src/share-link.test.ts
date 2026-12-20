import { describe, expect, it } from 'vitest';
import { signShare, verifyShare, shareUrl } from './share-link.js';

/**
 * A provider that only *fetches* — Instagram Login's Reels API takes a
 * `video_url` and nothing else — needs a URL the outside world can read
 * without a session. The link is the artifact id, an expiry, and an HMAC
 * over both under the worker/API shared secret.
 */
describe('artifact share links', () => {
  const secret = 'internal-token-of-at-least-sixteen';
  const id = 'clx0artifact0001';

  it('verifies what it signed, until it expires', () => {
    const exp = Date.now() + 60_000;
    const sig = signShare({ id, exp }, secret);
    expect(verifyShare({ id, exp, sig }, secret, Date.now())).toBe(true);
    expect(verifyShare({ id, exp, sig }, secret, exp + 1)).toBe(false);
  });

  it('refuses a signature moved to another artifact, another expiry, or another secret', () => {
    const exp = Date.now() + 60_000;
    const sig = signShare({ id, exp }, secret);
    expect(verifyShare({ id: 'other', exp, sig }, secret, Date.now())).toBe(false);
    expect(verifyShare({ id, exp: exp + 1, sig }, secret, Date.now())).toBe(false);
    expect(verifyShare({ id, exp, sig }, 'a-different-secret-value', Date.now())).toBe(false);
    expect(verifyShare({ id, exp, sig: 'nope' }, secret, Date.now())).toBe(false);
  });

  it('builds the URL under the public API prefix, keeping /api', () => {
    const url = shareUrl({ apiPublicUrl: 'https://lab.example/api/', id, exp: 1_700_000_000_000, sig: 'abc' });
    expect(url).toBe('https://lab.example/api/artifacts/clx0artifact0001/shared?exp=1700000000000&sig=abc');
  });
});
