import { randomBytes } from 'node:crypto';
import {
  credentialTypeSpec,
  isOAuthCredentialType,
  oauthNeedsRefresh,
  poolLanesSchema,
  publicFieldNames,
  secretFieldNames,
  type CreateCredentialInput,
  type CredentialDto,
  type UpdateCredentialInput,
} from '@homelab/shared';
import { open, seal, type SealedSecret } from './envelope.js';
import {
  OAuthGrantError,
  refreshTokens,
  type OAuthTokenSet,
  type TokenHttp,
} from './oauth.js';
import type { Keyring } from './keyring.js';

/**
 * The credential vault: the one place a secret is written, read or decrypted.
 *
 * It takes a `PrismaClient` rather than importing one, because only
 * `packages/db` may depend on `@prisma/client` — and because both the API
 * (which writes) and the worker (which resolves) need the same object.
 */

/** The subset of Prisma this needs, so a test can supply a fake. */
export interface CredentialStore {
  credential: {
    findMany(args?: unknown): Promise<CredentialRow[]>;
    findUnique(args: unknown): Promise<CredentialRow | null>;
    create(args: unknown): Promise<CredentialRow>;
    update(args: unknown): Promise<CredentialRow>;
    delete(args: unknown): Promise<CredentialRow>;
  };
}

export interface CredentialRow {
  id: string;
  name: string;
  type: string;
  description: string | null;
  category: string | null;
  ciphertext: Uint8Array;
  iv: Uint8Array;
  authTag: Uint8Array;
  keyId: string;
  hint: string;
  secretFields: string[];
  metadata: unknown;
  status: 'UNTESTED' | 'OK' | 'FAILED';
  lastTestedAt: Date | null;
  lastTestError: string | null;
  lastUsedAt: Date | null;
  rotatedAt: Date | null;
  poolSlots: number;
  poolLanes: unknown;
  bannedAt: Date | null;
  banReason: string | null;
  banClearedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export class CredentialNotFoundError extends Error {
  constructor(readonly id: string) {
    super(`No credential ${id}. It may have been deleted after this workflow was saved.`);
    this.name = 'CredentialNotFoundError';
  }
}

export class CredentialTypeMismatchError extends Error {
  constructor(id: string, expected: string, actual: string) {
    super(
      `Credential ${id} is a "${actual}" credential, but a "${expected}" one is required here.`,
    );
    this.name = 'CredentialTypeMismatchError';
  }
}

/**
 * An OAuth credential whose access could not be renewed.
 *
 * `permanent` distinguishes a revoked grant — which only a person pressing
 * Connect again can repair — from a token endpoint having a bad minute. The
 * worker turns the first into a `ToolPermanentError` so it does not burn three
 * attempts and three resource reservations arriving at the same answer.
 */
export class CredentialRefreshError extends Error {
  constructor(
    readonly id: string,
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
    this.name = 'CredentialRefreshError';
  }
}

export class CredentialFieldsMissingError extends Error {
  constructor(id: string, readonly missing: string[]) {
    super(`Credential ${id} is missing required field(s): ${missing.join(', ')}`);
    this.name = 'CredentialFieldsMissingError';
  }
}

/**
 * Ids are minted here rather than by a database default because the id is part
 * of the ciphertext's additional authenticated data — so it has to exist before
 * the seal, which happens before the insert.
 */
export function createCredentialId(): string {
  return randomBytes(12).toString('hex');
}

export interface VaultOptions {
  /**
   * The guarded HTTP client, for refreshing OAuth tokens on read.
   *
   * Optional, and absent in every context that only reads key-shaped
   * credentials — the rotation script, the tests. A vault without it simply
   * hands back whatever tokens are stored, which is correct for every
   * `auth: 'fields'` type and detectably wrong for an expired OAuth one.
   */
  http?: TokenHttp;
}

export class CredentialVault {
  private readonly http: TokenHttp | undefined;

  constructor(
    private readonly store: CredentialStore,
    private readonly keyring: Keyring,
    options: VaultOptions = {},
  ) {
    this.http = options.http;
  }

  async list(type?: string): Promise<CredentialDto[]> {
    const rows = await this.store.credential.findMany({
      ...(type ? { where: { type } } : {}),
      orderBy: [{ type: 'asc' }, { name: 'asc' }],
    });
    return rows.map(toDto);
  }

  async get(id: string): Promise<CredentialDto> {
    return toDto(await this.requireRow(id));
  }

  async create(input: CreateCredentialInput, userId?: string): Promise<CredentialDto> {
    const spec = credentialTypeSpec(input.type);
    if (!spec) throw new Error(`Unknown credential type "${input.type}"`);

    const { secrets, metadata } = split(input.type, input.values);
    assertComplete(input.type, secrets, metadata);

    const id = createCredentialId();
    const sealed = seal(secrets, { id, type: input.type }, this.keyring);

    const row = await this.store.credential.create({
      data: {
        id,
        name: input.name,
        type: input.type,
        description: input.description ?? null,
        category: input.category ?? null,
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        authTag: sealed.authTag,
        keyId: sealed.keyId,
        hint: sealed.hint,
        secretFields: Object.keys(secrets).sort(),
        metadata,
        // A pooled type defaults to one slot, so adding a second Kaggle
        // account doubles the lab's generation throughput without the operator
        // having to discover a setting. Every other type defaults to zero and
        // stays out of the scheduler's way.
        poolSlots: input.poolSlots ?? (spec.pooled ? 1 : 0),
        // A type with lanes starts at its own defaults, so the gateway's
        // Gemini and Flow work run side by side from the first run.
        poolLanes: input.poolLanes ?? defaultLanes(spec),
        ...(userId ? { userId } : {}),
      },
    });
    return toDto(row);
  }

  /**
   * A partial update. Absent secret fields keep their stored value, which is
   * what lets an operator change an SMTP port without retyping the password
   * beside it — the single most common reason a settings form gets abandoned.
   */
  async update(id: string, input: UpdateCredentialInput): Promise<CredentialDto> {
    const row = await this.requireRow(id);

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data['name'] = input.name;
    if (input.description !== undefined) data['description'] = input.description;
    if (input.category !== undefined) data['category'] = input.category;
    // Deliberately outside the `values` block below: changing how many jobs an
    // account takes is not a change to the secret, and must not invalidate the
    // last successful test.
    if (input.poolSlots !== undefined) data['poolSlots'] = input.poolSlots;
    // `{}` rather than a database null for "no lanes": writing a JSON null
    // through Prisma needs `Prisma.DbNull`, which only `packages/db` may
    // import, and an empty object reads the same to everyone downstream.
    if (input.poolLanes !== undefined) data['poolLanes'] = input.poolLanes ?? {};

    if (input.values) {
      const incoming = split(row.type, input.values);
      const existingSecrets = this.openRow(row);
      const secrets = { ...existingSecrets, ...incoming.secrets };
      const metadata = { ...asMetadata(row.metadata), ...incoming.metadata };
      assertComplete(row.type, secrets, metadata);

      const sealed = seal(secrets, { id: row.id, type: row.type }, this.keyring);
      data['ciphertext'] = sealed.ciphertext;
      data['iv'] = sealed.iv;
      data['authTag'] = sealed.authTag;
      data['keyId'] = sealed.keyId;
      data['hint'] = sealed.hint;
      data['secretFields'] = Object.keys(secrets).sort();
      data['metadata'] = metadata;
      // Any change to the material invalidates what the last test proved.
      data['status'] = 'UNTESTED';
      data['lastTestError'] = null;
    }

    return toDto(await this.store.credential.update({ where: { id }, data }));
  }

  async remove(id: string): Promise<void> {
    await this.requireRow(id);
    await this.store.credential.delete({ where: { id } });
  }

  async recordTest(id: string, result: { ok: boolean; message: string }): Promise<CredentialDto> {
    return toDto(
      await this.store.credential.update({
        where: { id },
        data: {
          status: result.ok ? 'OK' : 'FAILED',
          lastTestedAt: new Date(),
          lastTestError: result.ok ? null : result.message.slice(0, 500),
        },
      }),
    );
  }

  /**
   * Exchanges a reference for its plaintext. The worker's hot path.
   *
   * Returns both the secret fields and the non-secret ones as one object,
   * because a tool wants `{ host, port, user, password }` and does not care
   * which half of it was encrypted.
   */
  async resolve(
    id: string,
    expectedType?: string,
    /**
     * `renew: false` reads what is stored without touching the provider — for
     * the OAuth flow itself, which needs the app id of a credential that has
     * no tokens yet, and must not fail because it has none.
     */
    options: { renew?: boolean } = {},
  ): Promise<Readonly<Record<string, string>>> {
    const row = await this.requireRow(id);
    if (expectedType && row.type !== expectedType) {
      throw new CredentialTypeMismatchError(id, expectedType, row.type);
    }

    let metadata = asMetadata(row.metadata);
    let secrets = this.openRow(row);

    // An OAuth access token lives about an hour, so for a workflow that runs
    // on a schedule the stored one is almost always stale by the time it is
    // wanted. Renewing here — at the moment of use, inside the vault — is what
    // keeps that invisible to every tool: a node asks for a credential and
    // receives one that works, exactly as it does for an API key.
    const oauth = credentialTypeSpec(row.type)?.oauth;
    if (
      options.renew !== false &&
      isOAuthCredentialType(row.type) &&
      // Nothing to renew: a Facebook credential's Page tokens do not expire.
      oauth?.tokenStyle !== 'facebook' &&
      oauthNeedsRefresh(metadata, Date.now(), oauth?.refreshSkewMs)
    ) {
      const renewed = await this.refreshOAuth(row, metadata, secrets);
      if (renewed) {
        metadata = renewed.metadata;
        secrets = renewed.secrets;
      }
    }

    const resolved = { ...metadata, ...secrets };

    // Fire and forget: knowing a credential is in use is worth having, and it
    // is never worth failing a workflow run over.
    void this.store.credential
      .update({ where: { id }, data: { lastUsedAt: new Date() } })
      .catch(() => undefined);

    return Object.freeze(resolved);
  }

  /**
   * Exchanges the stored refresh token for a fresh access token, and persists
   * the result.
   *
   * **Concurrent refreshes are tolerated rather than locked.** Two workers
   * resolving the same credential at once will both exchange, and both will
   * succeed — providers keep a refresh token valid across concurrent
   * exchanges, and the loser's write is simply overwritten by an equally valid
   * token. The alternative is a distributed lock on the hot path of every node
   * run, which is a great deal of machinery to avoid one redundant HTTPS
   * request.
   *
   * Returns null when there is nothing to be done, so `resolve` falls through
   * to whatever is stored — which then fails at the provider with that
   * provider's own message, rather than here with a vaguer one.
   */
  private async refreshOAuth(
    row: CredentialRow,
    metadata: Record<string, string>,
    secrets: Record<string, string>,
  ): Promise<{ metadata: Record<string, string>; secrets: Record<string, string> } | null> {
    const spec = credentialTypeSpec(row.type)?.oauth;
    const refreshToken = secrets['refreshToken'];

    if (!spec || !this.http) return null;
    // Instagram renews by presenting the long-lived access token itself; it
    // has no refresh token to be missing.
    if (!refreshToken && spec.tokenStyle !== 'instagram') {
      // Connected without `access_type=offline`, or never connected at all.
      // No amount of retrying produces a refresh token that was never issued.
      throw new CredentialRefreshError(
        row.id,
        'This account has no refresh token, so its access cannot be renewed.',
        true,
      );
    }

    let tokens: OAuthTokenSet;
    try {
      tokens = await refreshTokens(this.http, {
        spec,
        clientId: metadata['clientId'] ?? secrets['clientId'] ?? '',
        clientSecret: secrets['clientSecret'] ?? '',
        ...(refreshToken ? { refreshToken } : {}),
        ...(secrets['accessToken'] ? { accessToken: secrets['accessToken'] } : {}),
      });
    } catch (error) {
      const permanent = error instanceof OAuthGrantError ? error.permanent : false;
      throw new CredentialRefreshError(
        row.id,
        error instanceof Error ? error.message : 'Could not renew this account\'s access',
        permanent,
      );
    }

    const nextSecrets = {
      ...secrets,
      accessToken: tokens.accessToken,
      // Kept when the provider omits it. Google returns a refresh token only
      // on first consent, so treating its absence as revocation would delete a
      // working grant on its very first renewal.
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    };
    const nextMetadata = {
      ...metadata,
      expiresAt: tokens.expiresAt,
      ...(tokens.scope ? { scope: tokens.scope } : {}),
    };

    const sealed = seal(nextSecrets, { id: row.id, type: row.type }, this.keyring);
    await this.store.credential.update({
      where: { id: row.id },
      data: {
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        authTag: sealed.authTag,
        keyId: sealed.keyId,
        hint: sealed.hint,
        metadata: nextMetadata,
      },
    });

    return { metadata: nextMetadata, secrets: nextSecrets };
  }

  /**
   * Writes a token set onto a credential after the OAuth callback.
   *
   * Separate from `update` because the values here come from a provider rather
   * than from a form, and because `update`'s partial-secret semantics — an
   * absent field keeps its stored value — are exactly wrong for a grant that
   * has just been replaced wholesale.
   */
  async storeOAuthTokens(
    id: string,
    tokens: OAuthTokenSet,
    /**
     * What the connect learned besides the tokens: the account's identity
     * (non-secret, so the node's picker can show whose channel it is) and, for
     * Facebook, the Page tokens (secret).
     */
    extra: { secrets?: Record<string, string>; metadata?: Record<string, string> } = {},
  ): Promise<CredentialDto> {
    const row = await this.requireRow(id);
    const secrets = {
      ...this.openRow(row),
      accessToken: tokens.accessToken,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      ...extra.secrets,
    };
    const metadata = {
      ...asMetadata(row.metadata),
      expiresAt: tokens.expiresAt,
      ...(tokens.scope ? { scope: tokens.scope } : {}),
      connectedAt: new Date().toISOString(),
      ...extra.metadata,
    };

    const sealed = seal(secrets, { id: row.id, type: row.type }, this.keyring);
    return toDto(
      await this.store.credential.update({
        where: { id },
        data: {
          ciphertext: sealed.ciphertext,
          iv: sealed.iv,
          authTag: sealed.authTag,
          keyId: sealed.keyId,
          hint: sealed.hint,
          secretFields: Object.keys(secrets).sort(),
          metadata,
          // A completed consent screen is a live proof the grant works, which
          // is more than the usual probe establishes.
          status: 'OK',
          lastTestedAt: new Date(),
          lastTestError: null,
        },
      }),
    );
  }

  /**
   * Re-seals secrets a provider rotated by itself, leaving the credential's
   * test status alone.
   *
   * Codex refreshes its own tokens and rewrites auth.json after a run
   * (docs/coding-agents.md); the copy the lab holds must follow, or the next
   * run presents a token that was already superseded. `update` would mark the
   * account untested for what is only a routine rotation, and
   * `storeOAuthTokens` assumes an access/refresh pair this file is not.
   */
  async replaceSecrets(id: string, secrets: Record<string, string>): Promise<void> {
    const row = await this.requireRow(id);
    const merged = { ...this.openRow(row), ...secrets };
    const sealed = seal(merged, { id: row.id, type: row.type }, this.keyring);
    await this.store.credential.update({
      where: { id },
      data: {
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        authTag: sealed.authTag,
        keyId: sealed.keyId,
        hint: sealed.hint,
        secretFields: Object.keys(merged).sort(),
      },
    });
  }

  /**
   * Merges what a provider said about an account into a credential — its
   * identity (metadata) and, for Facebook, its Page tokens (sealed).
   *
   * Separate from `update`, which accepts only the fields a type declares and
   * would drop every one of these as unknown.
   */
  async annotate(
    id: string,
    extra: { secrets?: Record<string, string>; metadata?: Record<string, string> },
  ): Promise<void> {
    const row = await this.requireRow(id);
    const data: Record<string, unknown> = {
      metadata: { ...asMetadata(row.metadata), ...extra.metadata },
    };
    if (extra.secrets && Object.keys(extra.secrets).length > 0) {
      const secrets = { ...this.openRow(row), ...extra.secrets };
      const sealed = seal(secrets, { id: row.id, type: row.type }, this.keyring);
      Object.assign(data, {
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        authTag: sealed.authTag,
        keyId: sealed.keyId,
        hint: sealed.hint,
        secretFields: Object.keys(secrets).sort(),
      });
    }
    await this.store.credential.update({ where: { id }, data });
  }

  /**
   * Re-seals every row that is not already under the active key.
   *
   * Idempotent and resumable: an interrupted run leaves a mix of old and new
   * key ids, all of which still open, so it can simply be run again.
   */
  async rotate(): Promise<{ rotated: number; remaining: number }> {
    const rows = await this.store.credential.findMany({
      where: { keyId: { not: this.keyring.activeKeyId } },
    });

    let rotated = 0;
    for (const row of rows) {
      const secrets = this.openRow(row);
      const sealed = seal(secrets, { id: row.id, type: row.type }, this.keyring);
      await this.store.credential.update({
        where: { id: row.id },
        data: {
          ciphertext: sealed.ciphertext,
          iv: sealed.iv,
          authTag: sealed.authTag,
          keyId: sealed.keyId,
          rotatedAt: new Date(),
        },
      });
      rotated += 1;
    }

    const remaining = await this.store.credential.findMany({
      where: { keyId: { not: this.keyring.activeKeyId } },
    });
    return { rotated, remaining: remaining.length };
  }

  private async requireRow(id: string): Promise<CredentialRow> {
    const row = await this.store.credential.findUnique({ where: { id } });
    if (!row) throw new CredentialNotFoundError(id);
    return row;
  }

  private openRow(row: CredentialRow): Record<string, string> {
    return open(sealedOf(row), { id: row.id, type: row.type }, this.keyring);
  }
}

function sealedOf(row: CredentialRow): SealedSecret {
  return {
    ciphertext: Buffer.from(row.ciphertext),
    iv: Buffer.from(row.iv),
    authTag: Buffer.from(row.authTag),
    keyId: row.keyId,
    hint: row.hint,
  };
}

/** Splits submitted values by whether the type declares the field secret. */
function split(
  type: string,
  values: Record<string, string>,
): { secrets: Record<string, string>; metadata: Record<string, string> } {
  const secretNames = new Set(secretFieldNames(type));
  const publicNames = new Set(publicFieldNames(type));

  const secrets: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    // A field the type does not declare is dropped rather than stored: it
    // would never be read, and a secret in an unexpected field is worse
    // than a rejected form.
    if (secretNames.has(name)) secrets[name] = value;
    else if (publicNames.has(name)) metadata[name] = value;
  }
  return { secrets, metadata };
}

function assertComplete(
  type: string,
  secrets: Record<string, string>,
  metadata: Record<string, string>,
): void {
  const spec = credentialTypeSpec(type);
  const present = { ...metadata, ...secrets };
  const missing = (spec?.fields ?? [])
    .filter((field) => field.required && !(present[field.name] ?? '').trim())
    .map((field) => field.name);

  if (missing.length > 0) {
    throw new CredentialFieldsMissingError(type, missing);
  }
}

function asMetadata(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

/**
 * The API shape. Every field is named explicitly rather than spread from the
 * row — a column added later must not become visible by default, and `...row`
 * would put the ciphertext on the wire the day someone forgets.
 */
function toDto(row: CredentialRow): CredentialDto {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    description: row.description,
    category: row.category,
    hint: row.hint,
    secretFields: row.secretFields,
    metadata: asMetadata(row.metadata),
    status: row.status,
    lastTestedAt: row.lastTestedAt?.toISOString() ?? null,
    lastTestError: row.lastTestError,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    poolSlots: row.poolSlots,
    poolLanes: asLanes(row.poolLanes),
    // Null once cleared — `bannedAt` itself is never un-set on the row (it is
    // the account's own history), so the DTO computes "currently benched"
    // rather than passing the raw column through.
    bannedAt: row.bannedAt && !row.banClearedAt ? row.bannedAt.toISOString() : null,
    banReason: row.bannedAt && !row.banClearedAt ? row.banReason : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The type's declared lane defaults as a `poolLanes` value; `{}` for a type without lanes. */
function defaultLanes(spec: { lanes: { name: string; defaultSlots: number }[] }): Record<string, number> {
  return Object.fromEntries(spec.lanes.map((lane) => [lane.name, lane.defaultSlots]));
}

/** Only a non-empty, well-formed `{ lane: integer }` survives; anything else reads as no lanes. */
function asLanes(value: unknown): Record<string, number> | null {
  const parsed = poolLanesSchema.safeParse(value);
  if (!parsed.success || Object.keys(parsed.data).length === 0) return null;
  return parsed.data;
}
