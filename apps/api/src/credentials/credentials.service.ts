import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  CredentialVault,
  loadKeyring,
  open,
  seal,
  type Keyring,
  type OAuthTokenSet,
  type SealedSecret,
} from '@homelab/credentials';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';
import {
  OAUTH_PENDING_SUFFIX,
  CREDENTIAL_TYPES,
  type CreateCredentialInput,
  type CredentialDto,
  type CredentialTypeSpec,
  type TestCredentialResult,
  type UpdateCredentialInput,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { workflowsUsingCredential } from '../common/graph-usage.js';
import { credentialFieldsFor } from '../common/tool-credential-fields.js';
import { probeCredential } from './credential-tests.js';

/**
 * The API's view of the vault.
 *
 * Every method here returns a `CredentialDto`, which by construction carries no
 * ciphertext and no plaintext. The only path from a stored secret to anything
 * outside this process runs through the worker's `ctx.credentials`, and there
 * it goes to the provider rather than to a client.
 */
@Injectable()
export class CredentialsService {
  private readonly logger = new Logger(CredentialsService.name);
  private readonly vault: CredentialVault;
  private readonly keyring: Keyring;

  constructor(private readonly db: PrismaService) {
    // Loaded once at construction, so a missing or malformed master key fails
    // at boot with one clear message rather than on whichever request happens
    // to touch a credential first.
    // The guarded client is handed in so the vault can renew an expired OAuth
    // token at the moment a credential is read. Without it an OAuth credential
    // still resolves — to whatever tokens are stored, which is correct for a
    // freshly connected one and detectably stale for any other.
    this.keyring = loadKeyring();
    this.vault = new CredentialVault(db.client, this.keyring, {
      http: new GuardedHttpClient({ policy: loadSsrfPolicy() }),
    });
  }

  /**
   * Opens a credential to its plaintext, for a caller inside this process that
   * genuinely needs to authenticate somewhere.
   *
   * There is exactly one such caller today: the dynamic option sets, which
   * fetch a provider's live model list on behalf of a node inspector. What
   * comes back is handed straight to a provider adapter and never retained,
   * never logged, and never serialised into a response — the same discipline
   * `ctx.credentials.get` follows in the worker.
   *
   * Named `resolve`, not `get`, because `get` on this service already means
   * "the safe DTO" and the two must not be confusable at a call site.
   */
  resolve(
    id: string,
    expectedType?: string,
    options?: { renew?: boolean },
  ): Promise<Readonly<Record<string, string>>> {
    return this.vault.resolve(id, expectedType, options);
  }

  /**
   * The ids of every credential of one type, oldest first.
   *
   * For the dynamic option sets, which need to know whether "which account?"
   * has a single possible answer before they decide to ask. Ids only — the
   * safe DTO list is `list()`, and this must not become a second route to it.
   */
  async idsOfType(type: string): Promise<string[]> {
    const rows = await this.db.client.credential.findMany({
      where: { type },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row) => row.id);
  }

  /** Writes a token set onto a credential after a completed consent screen. */
  storeOAuthTokens(
    id: string,
    tokens: OAuthTokenSet,
    extra?: { secrets?: Record<string, string>; metadata?: Record<string, string> },
  ): Promise<CredentialDto> {
    return this.vault.storeOAuthTokens(id, tokens, extra);
  }

  /**
   * Seals a settings snapshot under the vault's own key.
   *
   * Here rather than in the backup service so the keyring never leaves the
   * vault's owner. The AAD binds the ciphertext to the snapshot's id, so one
   * snapshot's bytes cannot be passed off as another's.
   */
  sealBackup(id: string, document: unknown): Omit<SealedSecret, 'hint'> {
    const { ciphertext, iv, authTag, keyId } = seal(
      { document: JSON.stringify(document) },
      { id, type: 'settings-backup' },
      this.keyring,
    );
    return { ciphertext, iv, authTag, keyId };
  }

  /** Opens a sealed snapshot. Throws if this lab does not hold the key it was sealed with. */
  openBackup(id: string, sealed: Omit<SealedSecret, 'hint'>): unknown {
    const opened = open({ ...sealed, hint: '' }, { id, type: 'settings-backup' }, this.keyring);
    return JSON.parse(opened['document'] ?? 'null');
  }

  /** The provider catalogue the settings UI renders. Static, from code. */
  catalogue(): CredentialTypeSpec[] {
    return [...CREDENTIAL_TYPES];
  }

  list(type?: string): Promise<CredentialDto[]> {
    return this.vault.list(type);
  }

  async get(id: string): Promise<CredentialDto> {
    try {
      return await this.vault.get(id);
    } catch {
      throw new NotFoundException(`No credential ${id}`);
    }
  }

  async create(input: CreateCredentialInput, userId?: string): Promise<CredentialDto> {
    try {
      const created = await this.vault.create(input, userId);
      // The name and type are safe to log; nothing else about it is.
      this.logger.log(`Created ${created.type} credential "${created.name}"`);
      return created;
    } catch (cause) {
      throw asHttpError(cause);
    }
  }

  async update(id: string, input: UpdateCredentialInput): Promise<CredentialDto> {
    await this.get(id);
    try {
      return await this.vault.update(id, input);
    } catch (cause) {
      throw asHttpError(cause);
    }
  }

  /**
   * Clears a policy-risk bench. `bannedAt` itself is left in place — it is
   * the account's own history — and `banClearedAt` is what admission and the
   * DTO both read to know the account may post again.
   */
  async unban(id: string, userId?: string): Promise<CredentialDto> {
    await this.get(id);
    await this.db.client.credential.updateMany({ where: { id, bannedAt: { not: null } }, data: { banClearedAt: new Date() } });
    this.logger.log(`Credential ${id} unbanned${userId ? ` by ${userId}` : ''}`);
    return this.get(id);
  }

  async remove(id: string): Promise<{ deleted: true; usedBy: string[] }> {
    const credential = await this.get(id);
    // Deleting a credential a saved workflow still names is allowed — refusing
    // would make a credential undeletable because of a workflow the operator
    // has forgotten. But the affected workflows are named in the response, and
    // each of them will show a red node the moment it is opened, because
    // validateGraph is given the vault's id set on every save and every run.
    const usedBy = await this.workflowsUsing(id);
    await this.vault.remove(id);
    this.logger.warn(
      `Deleted ${credential.type} credential "${credential.name}"` +
        (usedBy.length > 0 ? ` — still referenced by ${usedBy.length} workflow(s)` : ''),
    );
    return { deleted: true, usedBy };
  }

  /**
   * Merges what a provider said about an account into its row.
   *
   * Exposed for the one caller outside this module that manages accounts a
   * provider *issues* rather than ones a person types: Antigravity, whose
   * refresh token rotates and whose cooldown and verification state come back
   * from Google. `update` cannot take these — it accepts only the fields a
   * type declares and drops the rest as unknown — and `test` already uses
   * this path internally for a social account's identity.
   */
  async annotate(
    id: string,
    extra: { secrets?: Record<string, string>; metadata?: Record<string, string> },
  ): Promise<void> {
    await this.get(id);
    await this.vault.annotate(id, extra);
  }

  /** Which saved workflows name this credential in their current version. */
  async workflowsUsing(id: string): Promise<string[]> {
    const usages = await workflowsUsingCredential(this.db.client, id, credentialFieldsFor);
    return usages.map((usage) => usage.name);
  }

  /**
   * Decrypts, calls the provider, records the verdict, and returns only the
   * verdict. The plaintext exists for the duration of the probe and is never
   * part of the response.
   */
  async test(id: string): Promise<TestCredentialResult> {
    const credential = await this.get(id);
    const values = await this.vault.resolve(id);

    const result = await probeCredential(credential.type, values);
    // A social account's test is a read of who it is, so a passing one also
    // refreshes what the account picker shows — a renamed channel, a follower
    // count, a Page added since the connect.
    if (result.ok && result.identity) {
      await this.vault
        .annotate(id, { metadata: result.identity.metadata, ...(result.identity.secrets ? { secrets: result.identity.secrets } : {}) })
        .catch(() => undefined);
      // A row still named "(connecting…)" is one whose identity could not be
      // read at connect time — the API was not enabled yet, usually. The
      // first Test that can read it finishes the naming the connect began.
      await this.adoptAccountName(credential, result.identity.metadata);
    }
    if (!result.supported) {
      return { status: 'UNTESTED', message: result.message, checkedAt: new Date().toISOString() };
    }

    const updated = await this.vault.recordTest(id, result);
    return {
      status: updated.status,
      message: result.message,
      checkedAt: updated.lastTestedAt ?? new Date().toISOString(),
      ...(result.suggestedPoolLanes ? { suggestedPoolLanes: result.suggestedPoolLanes } : {}),
    };
  }

  /**
   * Names a credential made by "Connect another account" after the account
   * that consented, so the node's picker says whose channel it is. A no-op
   * for a row the operator named themselves.
   */
  async adoptAccountName(
    credential: CredentialDto,
    metadata: Record<string, string>,
  ): Promise<CredentialDto> {
    const accountName = metadata['accountHandle'] ?? metadata['accountName'];
    if (!credential.name.endsWith(OAUTH_PENDING_SUFFIX) || !accountName) return credential;
    const taken = new Set((await this.list(credential.type)).map((row) => row.name));
    let name = accountName.slice(0, 80);
    for (let n = 2; taken.has(name); n += 1) name = `${accountName.slice(0, 74)} (${n})`;
    return this.update(credential.id, { name });
  }

  /** Records why an account could not be read, where the row shows it. */
  recordIdentityFailure(id: string, message: string): Promise<CredentialDto> {
    return this.vault.recordTest(id, { ok: false, message });
  }

  /**
   * Every credential id that exists, with its type — what `validateGraph`
   * needs to tell a stale reference from a good one.
   */
  async idsForValidation(): Promise<Map<string, { type: string; name: string }>> {
    const rows = await this.db.client.credential.findMany({ select: { id: true, type: true, name: true } });
    return new Map(rows.map((row) => [row.id, { type: row.type, name: row.name }] as const));
  }
}

/** A vault error the operator caused is a 400, not a 500. */
function asHttpError(cause: unknown): Error {
  const error = cause as Error;
  if (
    error.name === 'CredentialFieldsMissingError' ||
    error.name === 'CredentialTypeMismatchError' ||
    /Unknown credential type/.test(error.message)
  ) {
    return new BadRequestException(error.message);
  }
  // Prisma's unique-constraint code for [type, name].
  if ((cause as { code?: string }).code === 'P2002') {
    return new BadRequestException('A credential of this type already has that name');
  }
  return error;
}
