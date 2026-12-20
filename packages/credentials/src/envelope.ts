import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { deriveKey, type Keyring } from './keyring.js';

/**
 * Sealing and opening a credential's secret fields.
 *
 * Pure: no database, no environment, no clock. Everything it needs arrives as
 * an argument, which is what makes the cryptography unit-testable rather than
 * something only observable through a running vault.
 */

/** GCM's standard nonce length. Anything else costs an extra GHASH round. */
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const ALGORITHM = 'aes-256-gcm';

export interface SealedSecret {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  /** Which master key sealed this. Rotation reads it to know what to open with. */
  keyId: string;
  /** First eight hex of SHA-256 of the plaintext. Safe to display. */
  hint: string;
}

/** Binds a ciphertext to the row it belongs to. */
export interface SecretAad {
  id: string;
  type: string;
}

export class CredentialDecryptError extends Error {
  constructor(id: string, cause?: unknown) {
    super(
      `Credential ${id} could not be decrypted. Either the master key that sealed it is no longer loaded, ` +
        `or the stored ciphertext has been altered.`,
    );
    this.name = 'CredentialDecryptError';
    this.cause = cause;
  }
}

/**
 * Encrypts a credential's secret fields as one blob.
 *
 * AES-256-GCM, so a tampered row fails loudly at `getAuthTag` verification
 * rather than decrypting into plausible garbage that a tool would then send to
 * a third party.
 *
 * The additional authenticated data is `${id}|${type}`. That is what stops a
 * ciphertext being copied from one row to another: a `groq` blob pasted into an
 * `smtp` row will not open, even though the key is the same. It is also why the
 * id has to exist before the seal, and therefore why the vault generates ids in
 * application code rather than leaving them to a database default.
 */
export function seal(
  plaintext: Record<string, string>,
  aad: SecretAad,
  keyring: Keyring,
): SealedSecret {
  const serialised = Buffer.from(JSON.stringify(plaintext), 'utf8');
  const keyId = keyring.activeKeyId;
  // Fresh per write, never reused: a repeated GCM nonce under the same key
  // leaks the XOR of the two plaintexts and forfeits authentication entirely.
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, deriveKey(keyring.keyFor(keyId), keyId), iv);
  cipher.setAAD(aadBytes(aad));

  const ciphertext = Buffer.concat([cipher.update(serialised), cipher.final()]);

  return {
    ciphertext,
    iv,
    authTag: cipher.getAuthTag(),
    keyId,
    hint: hintFor(plaintext),
  };
}

export function open(
  sealed: SealedSecret,
  aad: SecretAad,
  keyring: Keyring,
): Record<string, string> {
  if (sealed.iv.length !== IV_BYTES || sealed.authTag.length !== AUTH_TAG_BYTES) {
    // A malformed envelope is a corrupted row, not a wrong key. Saying so
    // saves an operator from a fruitless hunt through their key history.
    throw new CredentialDecryptError(aad.id, new Error('Malformed envelope'));
  }

  try {
    const decipher = createDecipheriv(
      ALGORITHM,
      deriveKey(keyring.keyFor(sealed.keyId), sealed.keyId),
      sealed.iv,
    );
    decipher.setAAD(aadBytes(aad));
    decipher.setAuthTag(sealed.authTag);

    const plain = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
    const parsed: unknown = JSON.parse(plain.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Sealed payload was not an object');
    }
    return parsed as Record<string, string>;
  } catch (cause) {
    // Deliberately uniform: distinguishing "wrong key" from "bad tag" in the
    // message would tell an attacker which of the two they had achieved.
    throw new CredentialDecryptError(aad.id, cause);
  }
}

/**
 * A short, stable fingerprint of the sealed values.
 *
 * Displayed so an operator can tell two saved keys apart and confirm a paste
 * without the API ever returning the secret. It is a hash, not a prefix — the
 * first characters of an API key are often the most identifying part of it.
 */
export function hintFor(plaintext: Record<string, string>): string {
  const canonical = Object.keys(plaintext)
    .sort()
    .map((key) => `${key}=${plaintext[key] ?? ''}`)
    .join('\n');
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 8);
}

/** Whether two secrets are the same, without either being logged or returned. */
export function sameSecret(a: Record<string, string>, b: Record<string, string>): boolean {
  const left = Buffer.from(hintFor(a), 'utf8');
  const right = Buffer.from(hintFor(b), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function aadBytes(aad: SecretAad): Buffer {
  return Buffer.from(`${aad.id}|${aad.type}`, 'utf8');
}
