import { accountStatusRows, autoFor, FINE_CHECK_STATES, RECOVERABLE_PROVIDERS, type AccountLight, type RecoverySettings, FRESH_FINE_MS, GATEWAY_PROVIDER_LABEL, GATEWAY_PROVIDER_ORDER, NEEDS_PERSON, type AccountCheckLike, type AccountStatus, type AccountStatusRow, type FlowLimitLike, type GatewayRoster } from '@homelab/shared';

/**
 * The phone's account rows are the lab's one account status
 * (`packages/shared/src/gateway-accounts.ts`), so the Accounts list, the Review
 * tab's chip and the dashboard cannot disagree. `accountRows` computes it here
 * only as the fallback while `GET /gateway/account-status` has not answered.
 */
export const FINE_STATES = FINE_CHECK_STATES;
export { FRESH_FINE_MS };
export const PROVIDER_LABEL = GATEWAY_PROVIDER_LABEL;
export const PROVIDER_ORDER = GATEWAY_PROVIDER_ORDER;

export type CheckRow = AccountCheckLike;
export type LimitRow = FlowLimitLike;

export interface AccountRow extends AccountStatusRow {
  /** When a flag lifts on its own, for a flagged row. */
  flaggedUntil: string | null;
}

const withFlag = (row: AccountStatusRow): AccountRow => ({ ...row, flaggedUntil: row.state === 'flagged' ? row.until : null });

/** One gateway's accounts as rows, worst first — computed on the phone. */
export function accountRows(roster: GatewayRoster | undefined, limits: LimitRow[] | undefined, checks: CheckRow[] | undefined, now = Date.now(), credentialId = ''): AccountRow[] {
  return accountStatusRows(credentialId, roster, limits, checks, now).map(withFlag);
}

/** The shared status's rows for one gateway. */
export function rowsFromStatus(status: AccountStatus | undefined, credentialId: string | null | undefined): AccountRow[] | null {
  if (!status) return null;
  return status.rows.filter((row) => !credentialId || row.credentialId === credentialId).map(withFlag);
}

/** A row's light; a row from an older API has none, and reads from its standing. */
export function lightOfRow(row: Pick<AccountRow, 'state'> & { light?: AccountLight }): AccountLight {
  return row.light ?? (NEEDS_PERSON.has(row.state) ? 'red' : 'green');
}

/**
 * How many rows need a person — the Review tab's chip. Only red: a yellow row
 * is one the lab is re-checking or waiting out by itself (docs/account-recovery.md).
 */
export function needingCount(rows: AccountRow[]): number {
  return rows.filter((row) => lightOfRow(row) === 'red').length;
}

/** The theme's state colour for a light. */
export function lightTone(light: AccountLight): 'completed' | 'queued' | 'failed' {
  return light === 'green' ? 'completed' : light === 'yellow' ? 'queued' : 'failed';
}

export type AutoChoice = 'default' | 'on' | 'off';

/** An account's own Auto switch, as the three choices the ⋯ menu offers. */
export function autoChoiceOf(override: boolean | null | undefined): AutoChoice {
  return override === true ? 'on' : override === false ? 'off' : 'default';
}

export function autoValueOf(choice: AutoChoice): boolean | null {
  return choice === 'on' ? true : choice === 'off' ? false : null;
}

/** Each provider's switch for the automatic checks, as the screen's toggles show it. */
export function providerSwitches(settings: RecoverySettings | undefined): Array<{ provider: string; label: string; on: boolean }> {
  return RECOVERABLE_PROVIDERS.map((provider) => ({
    provider,
    label: PROVIDER_LABEL[provider] ?? provider,
    on: settings ? autoFor(settings, provider, undefined) : true,
  }));
}

/** The whole `auto` map with one provider changed — a settings save sends the map whole. */
export function withProviderAuto(settings: RecoverySettings | undefined, provider: string, on: boolean): Record<string, boolean> {
  return { ...(settings?.auto ?? {}), [provider]: on };
}

/** Whether a lab event is about the accounts — the Accounts screen refreshes on it. */
export function isAccountEvent(event: unknown): boolean {
  return typeof event === 'object' && event !== null && (event as { type?: unknown }).type === 'account.status';
}
