import { hkdfSync, randomBytes } from 'node:crypto';

/**
 * The master keys that seal credential secrets, and how a per-row key is
 * derived from them.
 *
 * Several keys may be loaded at once. The first is active — it seals every new
 * write — and all of them can open. That is what makes rotation a background
 * pass rather than a stop-the-world migration: a half-rotated table holds rows
 * sealed under both keys and every one of them still decrypts.
 */

export const KEY_BYTES = 32;

export interface Keyring {
  /** Which key seals new writes. Stored on the row so a read knows what to use. */
  activeKeyId: string;
  keyIds: string[];
  /** Throws for an unknown id — a row nothing can open must be loud, not null. */
  keyFor(keyId: string): Buffer;
}

export class MissingKeyError extends Error {
  constructor(readonly keyId: string) {
    super(
      `No master key "${keyId}" is loaded, so credentials sealed with it cannot be read. ` +
        `Add it back to CREDENTIAL_MASTER_KEYS — removing a key before rotating off it is not recoverable.`,
    );
    this.name = 'MissingKeyError';
  }
}

/**
 * Parses `CREDENTIAL_MASTER_KEYS`.
 *
 * Format: `v2:<base64 32 bytes>,v1:<base64 32 bytes>` — newest first. A bare
 * base64 value with no `id:` prefix is accepted and named `v1`, so a lab that
 * never rotates never has to think about ids.
 *
 * Generate one with `openssl rand -base64 32`.
 */
export function loadKeyring(env: NodeJS.ProcessEnv = process.env): Keyring {
  const raw = env['CREDENTIAL_MASTER_KEYS']?.trim();
  if (!raw) {
    throw new Error(
      'CREDENTIAL_MASTER_KEYS is not set, so the credential vault cannot be opened. ' +
        'Run `pnpm tools:init` to generate one, or set it to `openssl rand -base64 32`.',
    );
  }

  const keys = new Map<string, Buffer>();
  const order: string[] = [];

  for (const entry of raw.split(',').map((part) => part.trim()).filter(Boolean)) {
    // Only the first colon separates the id: base64 itself never contains one.
    const separator = entry.indexOf(':');
    const keyId = separator === -1 ? 'v1' : entry.slice(0, separator);
    const material = separator === -1 ? entry : entry.slice(separator + 1);

    if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyId)) {
      throw new Error(`Invalid master key id "${keyId}" in CREDENTIAL_MASTER_KEYS`);
    }
    if (keys.has(keyId)) {
      throw new Error(`Duplicate master key id "${keyId}" in CREDENTIAL_MASTER_KEYS`);
    }

    const bytes = Buffer.from(material, 'base64');
    if (bytes.length !== KEY_BYTES) {
      // Naming the length without printing the value: the diagnostic a
      // mis-pasted key needs, with nothing a log should not hold.
      throw new Error(
        `Master key "${keyId}" is ${bytes.length} bytes after base64 decoding; ${KEY_BYTES} are required.`,
      );
    }
    keys.set(keyId, bytes);
    order.push(keyId);
  }

  const activeKeyId = order[0];
  if (!activeKeyId) throw new Error('CREDENTIAL_MASTER_KEYS contained no usable key');

  return {
    activeKeyId,
    keyIds: order,
    keyFor(keyId) {
      const key = keys.get(keyId);
      if (!key) throw new MissingKeyError(keyId);
      return key;
    },
  };
}

/**
 * Derives the key that actually encrypts one row.
 *
 * HKDF rather than scrypt: the input is already 256 bits of random, so there is
 * no weak password to stretch, and the worker derives on the hot path every
 * time a node resolves a credential. Scrypt is deliberately slow, which is
 * right for a human's passphrase and wrong for this.
 *
 * The key id is the salt, so two master keys never derive the same subkey.
 */
export function deriveKey(master: Buffer, keyId: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', master, Buffer.from(keyId, 'utf8'), Buffer.from('homelab:credential:v1'), KEY_BYTES),
  );
}

/** A fresh master key, formatted for the env var. Used by `pnpm tools:init`. */
export function generateMasterKey(keyId = 'v1'): string {
  return `${keyId}:${randomBytes(KEY_BYTES).toString('base64')}`;
}
