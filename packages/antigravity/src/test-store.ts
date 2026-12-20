import type {
  AccountSecrets,
  AccountStore,
  AccountUpsert,
  AntigravityAccount,
} from './accounts.js';

/**
 * An `AccountStore` in a Map, for tests.
 *
 * Exported from the package rather than hidden in a test file because the API
 * module's own tests need it too, and a second hand-rolled fake would be a
 * second opinion about what the store promises.
 */
export class MemoryAccountStore implements AccountStore {
  private readonly rows = new Map<string, AntigravityAccount>();
  private readonly secretRows = new Map<string, AccountSecrets>();
  private sequence = 0;

  async list(): Promise<AntigravityAccount[]> {
    return [...this.rows.values()];
  }

  async secrets(id: string): Promise<AccountSecrets> {
    const found = this.secretRows.get(id);
    if (!found) throw new Error('Account not found');
    return found;
  }

  async upsert(account: AccountUpsert): Promise<AntigravityAccount> {
    const existing = [...this.rows.values()].find(
      (row) =>
        (account.email !== null && row.email === account.email) ||
        this.secretRows.get(row.id)?.refreshToken === account.refreshToken,
    );

    const now = Date.now();
    const id = existing?.id ?? `cred-${++this.sequence}`;
    const row: AntigravityAccount = {
      id,
      email: account.email,
      label: account.label,
      enabled: true,
      isDefault: existing?.isDefault ?? this.rows.size === 0,
      projectId: account.projectId,
      managedProjectId: account.managedProjectId,
      verificationRequired: false,
      verificationUrl: null,
      accountIneligible: false,
      cooldownUntil: null,
      cooldownReason: null,
      addedAt: existing?.addedAt ?? now,
      lastUsed: now,
    };

    this.rows.set(id, row);
    this.secretRows.set(id, {
      refreshToken: account.refreshToken,
      projectId: account.projectId,
      managedProjectId: account.managedProjectId,
    });
    return row;
  }

  async patch(
    id: string,
    changes: Partial<AntigravityAccount>,
  ): Promise<AntigravityAccount> {
    const row = this.rows.get(id);
    if (!row) throw new Error('Account not found');

    if (changes.isDefault) {
      for (const [otherId, other] of this.rows) {
        if (otherId !== id) this.rows.set(otherId, { ...other, isDefault: false });
      }
    }

    const next = { ...row, ...changes };
    this.rows.set(id, next);
    return next;
  }

  async rotate(id: string, secrets: Partial<AccountSecrets>): Promise<void> {
    const current = this.secretRows.get(id);
    if (!current) throw new Error('Account not found');
    this.secretRows.set(id, { ...current, ...secrets });
  }

  async remove(id: string): Promise<boolean> {
    this.secretRows.delete(id);
    return this.rows.delete(id);
  }
}
