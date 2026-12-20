import { parseRefreshParts, type AntigravityTokenExchangeResult } from '@cortexkit/antigravity-auth-core';
import { AccountSelectionError } from './errors.js';

export type ExchangeSuccess = Extract<AntigravityTokenExchangeResult, { type: 'success' }>;

/**
 * One connected Google account, as everything above this package sees it.
 *
 * **`id` is the credential row's id**, not a hash. The standalone server
 * derived one from `sha256(email:addedAt)` because its only handle on an
 * account was a position in a JSON array, and a position changes when another
 * account is removed. The lab has a real identity already — the credential
 * row — and it is the same value the scheduler assigns (`assignedCredentialId`),
 * the node names (`credentialId`), and a conversation pins. Carrying a second
 * id beside it would mean two spellings of the same account, which is how a
 * request ends up on the wrong one.
 *
 * Nothing secret is on this type. The refresh token lives sealed in the vault
 * and is read through `AccountStore.secrets`, at the moment of a request.
 */
export interface AntigravityAccount {
  id: string;
  email: string | null;
  label: string | null;
  enabled: boolean;
  isDefault: boolean;
  projectId: string | null;
  managedProjectId: string | null;
  /** Google wants a person to confirm something before this account may generate. */
  verificationRequired: boolean;
  verificationUrl: string | null;
  /** Google has said this account is not entitled to Antigravity at all. */
  accountIneligible: boolean;
  /**
   * How many node jobs may run on this account at once — the scheduler's
   * ration (ADR 0018). Zero keeps it out of node work while leaving it usable
   * interactively. Absent in a single-credential store, which has no vault to
   * read it from.
   */
  poolSlots?: number;
  /** Epoch millis until which this account must not be asked again. */
  cooldownUntil: number | null;
  cooldownReason: string | null;
  addedAt: number;
  lastUsed: number;
}

/** The credentials one request needs. Read late, never held. */
export interface AccountSecrets {
  refreshToken: string;
  projectId: string | null;
  managedProjectId: string | null;
}

/** What a connect produced, before it is given a row. */
export interface AccountUpsert {
  email: string | null;
  label: string | null;
  refreshToken: string;
  projectId: string | null;
  managedProjectId: string | null;
}

/**
 * Where accounts are kept.
 *
 * An interface rather than an implementation because this package must not
 * reach the database: the API implements it over the credential vault, and a
 * test implements it over a Map. It replaces `auth-core`'s file-backed
 * `loadAccountStorage`/`mutateAccountStorage` outright, which is what moves
 * the refresh tokens from a `0600` JSON file into AES-256-GCM rows.
 */
export interface AccountStore {
  list(): Promise<AntigravityAccount[]>;
  secrets(id: string): Promise<AccountSecrets>;
  /** Adds, or merges into the row that already holds this account. */
  upsert(account: AccountUpsert): Promise<AntigravityAccount>;
  patch(
    id: string,
    changes: Partial<
      Pick<
        AntigravityAccount,
        | 'enabled'
        | 'isDefault'
        | 'lastUsed'
        | 'projectId'
        | 'managedProjectId'
        | 'cooldownUntil'
        | 'cooldownReason'
        | 'verificationRequired'
        | 'verificationUrl'
        | 'accountIneligible'
      >
    >,
  ): Promise<AntigravityAccount>;
  /** Writes a rotated refresh token back. Separate because it touches the sealed half. */
  rotate(id: string, secrets: Partial<AccountSecrets>): Promise<void>;
  remove(id: string): Promise<boolean>;
}

/**
 * Reads an OAuth exchange into something the store can hold.
 *
 * `auth-core` packs the refresh token together with the two project ids into
 * one opaque string; `parseRefreshParts` is the only thing that knows the
 * format, and the projects it carries beat the ones on the exchange result
 * because they are what the token was actually issued against.
 */
export function accountFromExchange(result: ExchangeSuccess): AccountUpsert {
  const refresh = parseRefreshParts(result.refresh);
  if (!refresh.refreshToken) throw new AccountSelectionError('OAuth exchange returned no refresh token');

  return {
    email: result.email ?? null,
    label: result.label ?? null,
    refreshToken: refresh.refreshToken,
    projectId: refresh.projectId ?? result.projectId ?? null,
    managedProjectId: refresh.managedProjectId ?? null,
  };
}

/**
 * The account a request will run on, and the reasons it might not be one.
 *
 * Every guard the standalone server had, with its wording kept — an operator
 * who has seen "Selected account requires verification" once should not have
 * to learn a second phrasing for it. Unnamed means the default account;
 * **there is no walking to another one**. A quota, verification, eligibility
 * or policy failure on the chosen account is reported, never retried
 * elsewhere, because Google treats an unofficial client spraying accounts as
 * exactly what it looks like.
 */
export function selectAccount(
  accounts: readonly AntigravityAccount[],
  id?: string | null,
): AntigravityAccount {
  const account = id
    ? accounts.find((candidate) => candidate.id === id)
    : (accounts.find((candidate) => candidate.isDefault) ?? accounts[0]);

  if (!account) {
    throw new AccountSelectionError(
      id ? 'Account not found' : 'No default Antigravity account is configured',
    );
  }
  if (!account.enabled) throw new AccountSelectionError('Selected account is disabled');
  if (account.accountIneligible) throw new AccountSelectionError('Selected account is ineligible');
  if (account.verificationRequired) {
    throw new AccountSelectionError('Selected account requires verification');
  }
  return account;
}

/** An account that could take work right now, cooldown included. */
export function isUsable(account: AntigravityAccount, now = Date.now()): boolean {
  return (
    account.enabled &&
    !account.accountIneligible &&
    !account.verificationRequired &&
    (account.cooldownUntil === null || account.cooldownUntil <= now)
  );
}

/**
 * How long to bench an account after Google asked us to wait.
 *
 * `Retry-After` is either seconds or an HTTP date, and providers send both. A
 * value that cannot be read at all becomes a minute rather than zero — an
 * unparseable header is still the provider saying "not yet".
 */
export function cooldownMsFrom(retryAfter: string | null | undefined): number {
  if (!retryAfter) return 60_000;

  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.max(1000, seconds * 1000);

  const date = Date.parse(retryAfter);
  if (Number.isFinite(date)) return Math.max(1000, date - Date.now());

  return 60_000;
}

/**
 * An `AccountStore` over one credential's decrypted values.
 *
 * The lab has two callers that hold a credential's *values* but no vault: a
 * tool, whose `ctx.credentials.get` is read-only by design (the plaintext must
 * not end up in `Job.input`), and the credential Test probe, which is a pure
 * function of the values it was handed. Both need the transport, and the
 * transport needs a store, so this is it.
 *
 * **`rotate` cannot persist, and that is a deliberate, bounded loss.** Google's
 * refresh-token grant echoes the token back rather than reissuing one
 * (`payload.refresh_token ?? refreshToken` in `auth-core`), so on the ordinary
 * path there is nothing to write. In the rare case Google does rotate, the old
 * token stays valid — Google invalidates on revocation, six months unused, or
 * a password change, not on reissue — and the next interactive turn or Test,
 * which run against the vault-backed store, write the new one. `onRotate` is
 * how a caller notices rather than finding out later.
 */
export function credentialAccountStore(
  credentialId: string,
  values: Readonly<Record<string, string>>,
  onRotate?: (secrets: Partial<AccountSecrets>) => void,
): AccountStore {
  const refreshToken = values['refreshToken'] ?? '';
  if (!refreshToken) {
    throw new AccountSelectionError(
      'That Antigravity credential has no refresh token. Reconnect the account on the Antigravity page.',
    );
  }

  let secrets: AccountSecrets = {
    refreshToken,
    projectId: values['projectId'] || null,
    managedProjectId: values['managedProjectId'] || null,
  };

  const row: AntigravityAccount = {
    id: credentialId,
    email: values['email'] || null,
    label: null,
    enabled: true,
    isDefault: true,
    projectId: secrets.projectId,
    managedProjectId: secrets.managedProjectId,
    verificationRequired: false,
    verificationUrl: null,
    accountIneligible: false,
    // A cooldown lives on the credential row, which this caller cannot read.
    // The scheduler's pool is what keeps a tool job off a busy account, and a
    // 429 here classifies as RATE_LIMITED with the provider's own wait.
    cooldownUntil: null,
    cooldownReason: null,
    addedAt: 0,
    lastUsed: 0,
  };

  const notImplemented = (what: string) => async (): Promise<never> => {
    throw new AccountSelectionError(
      `A single-credential Antigravity store cannot ${what}. Use the Antigravity page.`,
    );
  };

  return {
    list: async () => [row],
    secrets: async () => secrets,
    upsert: notImplemented('add an account'),
    patch: async () => row,
    rotate: async (_id, changes) => {
      secrets = { ...secrets, ...changes };
      if (changes.refreshToken && changes.refreshToken !== refreshToken) onRotate?.(changes);
    },
    remove: notImplemented('remove an account'),
  };
}
