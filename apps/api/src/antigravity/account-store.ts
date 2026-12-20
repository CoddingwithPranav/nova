import { Injectable, Logger } from '@nestjs/common';
import type { CredentialDto } from '@homelab/shared';
import type {
  AccountSecrets,
  AccountStore,
  AccountUpsert,
  AntigravityAccount,
} from '@homelab/antigravity';
import { CredentialsService } from '../credentials/credentials.service.js';

/**
 * Antigravity accounts, kept as credential rows.
 *
 * This is what replaces `auth-core`'s file-backed account pool. The standalone
 * server wrote every refresh token into one `0600` JSON file and hashed
 * `email:addedAt` for an id because its only handle on an account was a
 * position in an array. Here each account is a `Credential` row: the refresh
 * token is sealed with AES-256-GCM like every other secret in the lab, the row
 * id *is* the account id, and the scheduler can ration work against it because
 * a pooled credential is already what "one worker" means (docs/adr/0018).
 *
 * **Two switches, and they are not the same** — the distinction
 * `docs/publishing-switches.md` draws, one level down:
 *
 * - `metadata.enabled` is **structural**. False and the account is not used at
 *   all: not by a node, not by the chat page, not by a readiness read.
 * - `poolSlots` is **operational**. Zero keeps the account out of *node*
 *   scheduling while leaving it usable interactively — which is exactly what
 *   you want for an account you are nursing through a rate limit but still
 *   want to ask a question of.
 *
 * Everything mutable lives in `metadata`, which is stored in the clear on
 * purpose: a cooldown, a verification flag and a project id are not secrets,
 * and keeping them readable is what lets an operator see why an account is
 * being skipped without decrypting anything.
 */
@Injectable()
export class AntigravityAccountStore implements AccountStore {
  private readonly logger = new Logger(AntigravityAccountStore.name);

  constructor(private readonly vault: CredentialsService) {}

  async list(): Promise<AntigravityAccount[]> {
    const rows = await this.vault.list('antigravity');
    return rows.map((row) => toAccount(row));
  }

  /**
   * The credentials for one request, opened at the moment of use.
   *
   * `vault.resolve` is the decrypt path, and the only one. Nothing here
   * retains the plaintext.
   */
  async secrets(id: string): Promise<AccountSecrets> {
    const values = await this.vault.resolve(id, 'antigravity');
    return {
      refreshToken: values['refreshToken'] ?? '',
      projectId: values['projectId'] || null,
      managedProjectId: values['managedProjectId'] || null,
    };
  }

  /**
   * Records a completed consent, merging into the row that already holds it.
   *
   * Matched on email first, then on an identical refresh token — the same two
   * tests the standalone server used, and for the same reason: consenting
   * twice with one Google account must not produce two rows that then
   * contend for the same session. The row keeps its original `addedAt`, so a
   * reconnect does not make a long-standing account look new.
   */
  async upsert(account: AccountUpsert): Promise<AntigravityAccount> {
    const rows = await this.vault.list('antigravity');

    let existing = account.email
      ? rows.find((row) => row.metadata['email'] === account.email)
      : undefined;

    if (!existing) {
      for (const row of rows) {
        const secrets = await this.secrets(row.id).catch(() => null);
        if (secrets?.refreshToken === account.refreshToken) {
          existing = row;
          break;
        }
      }
    }

    const now = Date.now();

    // The readable half. `refreshToken` is deliberately absent: it is declared
    // `secret: true`, so `create` seals it and keeps it out of metadata, and
    // `annotate` takes it under `secrets`. Naming it in both would store an
    // unsealed copy beside the sealed one.
    const readable: Record<string, string> = {
      email: account.email ?? '',
      projectId: account.projectId ?? '',
      managedProjectId: account.managedProjectId ?? '',
    };

    if (existing) {
      await this.vault.annotate(existing.id, {
        secrets: { refreshToken: account.refreshToken },
        metadata: {
          ...readable,
          enabled: 'true',
          // Clear the reasons it was last refused: a fresh consent is the
          // operator having done something about them.
          verificationRequired: 'false',
          verificationUrl: '',
          accountIneligible: 'false',
          cooldownUntil: '',
          cooldownReason: '',
          lastUsed: String(now),
        },
      });
      return toAccount(await this.vault.get(existing.id));
    }

    const created = await this.vault.create({
      // The email is the only name an operator will recognise. A row named
      // "Antigravity 1" is a row nobody can tell apart from the next one.
      name: account.email ?? `Antigravity ${rows.length + 1}`,
      type: 'antigravity',
      values: { ...readable, refreshToken: account.refreshToken },
    });

    await this.vault.annotate(created.id, {
      metadata: {
        enabled: 'true',
        // The first account connected is the default, and nothing demotes it
        // except another being promoted.
        isDefault: rows.length === 0 ? 'true' : 'false',
        addedAt: String(now),
        lastUsed: String(now),
      },
    });

    return toAccount(await this.vault.get(created.id));
  }

  async patch(
    id: string,
    changes: Partial<AntigravityAccount>,
  ): Promise<AntigravityAccount> {
    // Promoting one account demotes every other, in the same pass. Two
    // defaults is a state `selectAccount` would resolve by array order, which
    // is to say unpredictably.
    if (changes.isDefault === true) {
      for (const row of await this.vault.list('antigravity')) {
        if (row.id !== id && row.metadata['isDefault'] === 'true') {
          await this.vault.annotate(row.id, { metadata: { isDefault: 'false' } });
        }
      }
    }

    const metadata: Record<string, string> = {};
    if (changes.enabled !== undefined) metadata['enabled'] = String(changes.enabled);
    if (changes.isDefault !== undefined) metadata['isDefault'] = String(changes.isDefault);
    if (changes.lastUsed !== undefined) metadata['lastUsed'] = String(changes.lastUsed);
    if (changes.projectId !== undefined) metadata['projectId'] = changes.projectId ?? '';
    if (changes.managedProjectId !== undefined) {
      metadata['managedProjectId'] = changes.managedProjectId ?? '';
    }
    if (changes.cooldownUntil !== undefined) {
      metadata['cooldownUntil'] = changes.cooldownUntil === null ? '' : String(changes.cooldownUntil);
    }
    if (changes.cooldownReason !== undefined) {
      metadata['cooldownReason'] = changes.cooldownReason ?? '';
    }
    if (changes.verificationRequired !== undefined) {
      metadata['verificationRequired'] = String(changes.verificationRequired);
    }
    if (changes.verificationUrl !== undefined) {
      metadata['verificationUrl'] = changes.verificationUrl ?? '';
    }
    if (changes.accountIneligible !== undefined) {
      metadata['accountIneligible'] = String(changes.accountIneligible);
    }

    if (Object.keys(metadata).length > 0) await this.vault.annotate(id, { metadata });
    return toAccount(await this.vault.get(id));
  }

  /**
   * Writes back a rotated refresh token and whichever project Google resolved.
   *
   * Google's refresh grant normally echoes the token rather than reissuing
   * one, so this is usually a no-op on the secret and a project write. When it
   * *is* a rotation, this is the path that keeps it — which is why the
   * interactive turn and the Test button matter: a node holds values, not a
   * vault, and cannot.
   */
  async rotate(id: string, secrets: Partial<AccountSecrets>): Promise<void> {
    const metadata: Record<string, string> = {};
    if (secrets.projectId !== undefined) metadata['projectId'] = secrets.projectId ?? '';
    if (secrets.managedProjectId !== undefined) {
      metadata['managedProjectId'] = secrets.managedProjectId ?? '';
    }

    const sealed: Record<string, string> = {};
    if (secrets.refreshToken) {
      const current = await this.secrets(id).catch(() => null);
      // Only when it actually changed. `annotate` re-seals the whole blob, and
      // doing that on every request would rewrite the row for nothing.
      if (current && current.refreshToken !== secrets.refreshToken) {
        sealed['refreshToken'] = secrets.refreshToken;
        this.logger.log(`Google reissued the refresh token for account ${id}; stored.`);
      }
    }

    if (Object.keys(metadata).length === 0 && Object.keys(sealed).length === 0) return;
    await this.vault.annotate(id, {
      ...(Object.keys(sealed).length ? { secrets: sealed } : {}),
      ...(Object.keys(metadata).length ? { metadata } : {}),
    });
  }

  /**
   * Forgets an account.
   *
   * Its conversations are deliberately left behind: `credentialId` on
   * `AntigravityConversation` is not a cascading relation, so the transcripts
   * stay readable and pinned to an account that no longer exists. That is what
   * an operator expects of a chat log, and it is what the standalone server's
   * maintenance notes committed to.
   */
  async remove(id: string): Promise<boolean> {
    try {
      await this.vault.remove(id);
      return true;
    } catch {
      return false;
    }
  }
}

function flag(metadata: Record<string, string>, key: string, fallback: boolean): boolean {
  const value = metadata[key];
  if (value === 'true') return true;
  if (value === 'false') return false;
  // **Absent means the default**, validated one field at a time — the same
  // rule the publishing switches follow. An account connected before a field
  // existed must keep working, and a mangled value must fail towards the lab
  // working rather than towards an account nobody can use.
  return fallback;
}

function epoch(metadata: Record<string, string>, key: string): number | null {
  const value = Number(metadata[key]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function toAccount(row: CredentialDto): AntigravityAccount {
  const metadata = row.metadata;
  return {
    id: row.id,
    email: metadata['email'] || null,
    label: row.name || null,
    enabled: flag(metadata, 'enabled', true),
    isDefault: flag(metadata, 'isDefault', false),
    projectId: metadata['projectId'] || null,
    managedProjectId: metadata['managedProjectId'] || null,
    verificationRequired: flag(metadata, 'verificationRequired', false),
    verificationUrl: metadata['verificationUrl'] || null,
    accountIneligible: flag(metadata, 'accountIneligible', false),
    // What the scheduler rations node work with: zero means the account is
    // usable interactively and invisible to every node (ADR 0018). The DTO
    // has always promised this field; it was never filled.
    poolSlots: row.poolSlots,
    cooldownUntil: epoch(metadata, 'cooldownUntil'),
    cooldownReason: metadata['cooldownReason'] || null,
    addedAt: epoch(metadata, 'addedAt') ?? Date.parse(row.createdAt),
    lastUsed: epoch(metadata, 'lastUsed') ?? Date.parse(row.createdAt),
  };
}
