import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CredentialDecryptError, hintFor, open, sameSecret, seal } from './envelope.js';
import { loadKeyring, MissingKeyError, type Keyring } from './keyring.js';

function keyring(spec: string): Keyring {
  return loadKeyring({ CREDENTIAL_MASTER_KEYS: spec } as NodeJS.ProcessEnv);
}

const KEY_A = `v1:${randomBytes(32).toString('base64')}`;
const KEY_B = `v2:${randomBytes(32).toString('base64')}`;
const AAD = { id: 'cred_abc123', type: 'groq' };
const SECRET = { apiKey: 'gsk_super_secret_value' };

describe('seal and open', () => {
  it('round-trips a secret', () => {
    const ring = keyring(KEY_A);
    expect(open(seal(SECRET, AAD, ring), AAD, ring)).toEqual(SECRET);
  });

  it('round-trips several fields and non-ASCII values', () => {
    const ring = keyring(KEY_A);
    const secret = { password: 'hunter2 — ünïcödé 🔑', token: '' };
    expect(open(seal(secret, AAD, ring), AAD, ring)).toEqual(secret);
  });

  it('never emits the plaintext in the ciphertext', () => {
    const ring = keyring(KEY_A);
    const sealed = seal(SECRET, AAD, ring);
    expect(sealed.ciphertext.toString('utf8')).not.toContain('gsk_super_secret_value');
    expect(sealed.ciphertext.toString('base64')).not.toContain('gsk_super_secret_value');
  });

  it('produces a different ciphertext every time, from a fresh nonce', () => {
    const ring = keyring(KEY_A);
    const first = seal(SECRET, AAD, ring);
    const second = seal(SECRET, AAD, ring);
    // A repeated GCM nonce under one key is catastrophic, so this is not a
    // style preference — it is the property the whole scheme rests on.
    expect(first.iv.equals(second.iv)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
    expect(open(first, AAD, ring)).toEqual(open(second, AAD, ring));
  });

  it('stamps the active key id on what it seals', () => {
    expect(seal(SECRET, AAD, keyring(`${KEY_B},${KEY_A}`)).keyId).toBe('v2');
  });
});

describe('tamper resistance', () => {
  it('refuses a ciphertext whose bytes were altered', () => {
    const ring = keyring(KEY_A);
    const sealed = seal(SECRET, AAD, ring);
    sealed.ciphertext[0] ^= 0xff;
    expect(() => open(sealed, AAD, ring)).toThrow(CredentialDecryptError);
  });

  it('refuses a swapped auth tag', () => {
    const ring = keyring(KEY_A);
    const sealed = seal(SECRET, AAD, ring);
    sealed.authTag[0] ^= 0xff;
    expect(() => open(sealed, AAD, ring)).toThrow(CredentialDecryptError);
  });

  it('refuses a ciphertext transplanted onto another row', () => {
    // The reason the id is the AAD: without it, an operator who could write to
    // the table could point a low-value credential's row at a high-value blob.
    const ring = keyring(KEY_A);
    const sealed = seal(SECRET, AAD, ring);
    expect(() => open(sealed, { id: 'cred_other', type: 'groq' }, ring)).toThrow(
      CredentialDecryptError,
    );
  });

  it('refuses a ciphertext relabelled as another type', () => {
    const ring = keyring(KEY_A);
    const sealed = seal(SECRET, AAD, ring);
    expect(() => open(sealed, { id: AAD.id, type: 'smtp' }, ring)).toThrow(CredentialDecryptError);
  });

  it('refuses a malformed envelope rather than guessing', () => {
    const ring = keyring(KEY_A);
    const sealed = seal(SECRET, AAD, ring);
    expect(() => open({ ...sealed, iv: Buffer.alloc(4) }, AAD, ring)).toThrow(
      CredentialDecryptError,
    );
  });

  it('says the same thing whichever way it failed', () => {
    // Distinguishing "wrong key" from "tampered bytes" would tell an attacker
    // which of the two they had achieved. Same row id in both, so any
    // difference in the message is a difference in the *reason*.
    const ring = keyring(KEY_A);
    const sealed = seal(SECRET, AAD, ring);

    const tamperedEnvelope = { ...sealed, ciphertext: Buffer.from(sealed.ciphertext) };
    tamperedEnvelope.ciphertext[0] ^= 0xff;

    const messageFor = (attempt: () => void): string => {
      try {
        attempt();
        return 'did not throw';
      } catch (error) {
        return (error as Error).message;
      }
    };

    const tampered = messageFor(() => open(tamperedEnvelope, AAD, ring));
    const wrongKey = messageFor(() => open(sealed, AAD, keyring(KEY_B)));

    expect(tampered).toBe(wrongKey);
    expect(tampered).not.toBe('did not throw');
  });

  it('never puts the secret in the failure message', () => {
    const ring = keyring(KEY_A);
    const sealed = seal(SECRET, AAD, ring);
    sealed.authTag[0] ^= 0xff;
    try {
      open(sealed, AAD, ring);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('gsk_');
    }
  });
});

describe('rotation', () => {
  it('opens a row sealed under an older key that is still loaded', () => {
    const old = keyring(KEY_A);
    const sealed = seal(SECRET, AAD, old);

    // v2 active, v1 still loaded — the state a table is in mid-rotation.
    const rotating = keyring(`${KEY_B},${KEY_A}`);
    expect(open(sealed, AAD, rotating)).toEqual(SECRET);
    expect(seal(SECRET, AAD, rotating).keyId).toBe('v2');
  });

  it('says exactly what is wrong when the sealing key was dropped too soon', () => {
    const sealed = seal(SECRET, AAD, keyring(KEY_A));
    expect(() => open(sealed, AAD, keyring(KEY_B))).toThrow(CredentialDecryptError);
  });
});

describe('hintFor', () => {
  it('is stable for the same secret and different for another', () => {
    expect(hintFor(SECRET)).toBe(hintFor({ apiKey: 'gsk_super_secret_value' }));
    expect(hintFor(SECRET)).not.toBe(hintFor({ apiKey: 'gsk_something_else' }));
  });

  it('does not begin with the secret it describes', () => {
    // A prefix would be the worst possible "safe" identifier: the first
    // characters of an API key are often the most identifying part of it.
    expect(SECRET.apiKey.startsWith(hintFor(SECRET))).toBe(false);
  });

  it('ignores field ordering, so a re-save does not look like a change', () => {
    expect(hintFor({ a: '1', b: '2' })).toBe(hintFor({ b: '2', a: '1' }));
  });

  it('is short enough to display', () => {
    expect(hintFor(SECRET)).toHaveLength(8);
  });
});

describe('sameSecret', () => {
  it('compares without revealing either value', () => {
    expect(sameSecret(SECRET, { apiKey: 'gsk_super_secret_value' })).toBe(true);
    expect(sameSecret(SECRET, { apiKey: 'other' })).toBe(false);
  });
});

describe('loadKeyring', () => {
  it('accepts a bare key and names it v1, so a lab need not think about ids', () => {
    const ring = keyring(randomBytes(32).toString('base64'));
    expect(ring.activeKeyId).toBe('v1');
  });

  it('treats the first key as active and keeps the rest readable', () => {
    const ring = keyring(`${KEY_B},${KEY_A}`);
    expect(ring.activeKeyId).toBe('v2');
    expect(ring.keyIds).toEqual(['v2', 'v1']);
  });

  it('refuses a key of the wrong length without printing it', () => {
    const short = Buffer.alloc(16).toString('base64');
    expect(() => keyring(`v1:${short}`)).toThrow(/16 bytes/);
    expect(() => keyring(`v1:${short}`)).not.toThrow(new RegExp(short));
  });

  it('refuses duplicate ids, which would silently shadow a key', () => {
    expect(() => keyring(`${KEY_A},${KEY_A}`)).toThrow(/Duplicate/);
  });

  it('refuses to start with no key at all', () => {
    expect(() => keyring('')).toThrow(/CREDENTIAL_MASTER_KEYS/);
    expect(() => loadKeyring({} as NodeJS.ProcessEnv)).toThrow(/CREDENTIAL_MASTER_KEYS/);
  });

  it('names the missing key when a row cannot be opened', () => {
    expect(() => keyring(KEY_A).keyFor('v9')).toThrow(MissingKeyError);
    expect(() => keyring(KEY_A).keyFor('v9')).toThrow(/not recoverable/);
  });
});
