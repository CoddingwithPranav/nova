import type { Prisma, PrismaClient } from '@homelab/db';

/**
 * Pools where one credential *is* one upstream account.
 *
 * Benching a credential only means what it says where that credential is the
 * thing the provider rate-limited. It is true of Antigravity: the row is the
 * Google account, and its id is the account id (ADR 0032). It is **not** true
 * of the AI gateway, whose one credential fronts every signed-in provider
 * account behind it and which does its own walk between them
 * (`withAccountFallback`) — benching that row because one Flow account was
 * rate-limited would stop Gemini, Qwen and ChatGPT work that was fine.
 */
export const ACCOUNT_POOLS: readonly string[] = ['antigravity'];

/**
 * When a provider told us to wait on an account, read off its credential row.
 *
 * `metadata.cooldownUntil` is an epoch-milliseconds string, written by
 * `AntigravityGateway.recordCooldown` in the API process and — since a node's
 * 429 happens in the worker, where the tool's account store is read-only —
 * by `recordAccountCooldown` below. It is metadata rather than a secret on
 * purpose: an operator has to be able to see why an account is being skipped
 * without decrypting anything (ADR 0032).
 *
 * Here rather than in `packages/antigravity` because the scheduler must not
 * learn what an Antigravity account is: it reads one documented metadata key
 * off a credential row, which any pooled provider may write.
 */
export function coolingUntil(metadata: Prisma.JsonValue | null | undefined): number {
  const raw = readable(metadata)['cooldownUntil'];
  const at = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  return Number.isFinite(at) ? at : 0;
}

function readable(metadata: Prisma.JsonValue | null | undefined): Record<string, unknown> {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {};
}

/** A metadata flag as `toAccount` reads one: the string "true"/"false", absent meaning the default. */
function flag(metadata: Prisma.JsonValue | null | undefined, key: string, fallback: boolean): boolean {
  const raw = readable(metadata)[key];
  if (raw === undefined || raw === '') return fallback;
  return raw === true || raw === 'true';
}

/**
 * Whether the provider has said this account cannot work at all.
 *
 * The same three flags `isUsable` reads in `packages/antigravity`, from the
 * same metadata keys — an account Google will not serve, one it wants a
 * person to verify, and one the operator switched off. They are checked here
 * too because admission must not hand work to an account that will refuse it:
 * two accounts signed in but not entitled to Antigravity 403'd every job they
 * were given, which is worse than the rate limit they were added to relieve.
 *
 * Cooldown is deliberately *not* folded in here — that one is temporary and
 * changes the ordering rather than the membership.
 */
export function providerBenched(metadata: Prisma.JsonValue | null | undefined): boolean {
  return (
    !flag(metadata, 'enabled', true) ||
    flag(metadata, 'accountIneligible', false) ||
    flag(metadata, 'verificationRequired', false)
  );
}

/**
 * Benches an account until `until`, on its own row.
 *
 * The worker's tool context opens a credential read-only — the plaintext must
 * not end up in `Job.input` — so a node that is rate-limited cannot write its
 * own cooldown, and before this nothing outside the API process ever learned
 * of one. Without it the admission loop would hand the same cooling account to
 * the retry, and to the next job, until the operator noticed.
 *
 * Never widens an existing cooldown backwards: two jobs rate-limited seconds
 * apart must not shorten each other's wait.
 */
export async function recordAccountCooldown(
  prisma: PrismaClient,
  credentialId: string,
  until: number,
  reason = 'rate-limit',
): Promise<void> {
  const row = await prisma.credential.findUnique({ where: { id: credentialId }, select: { metadata: true } });
  if (!row) return;
  const current = coolingUntil(row.metadata);
  if (current >= until) return;
  const metadata =
    row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? { ...(row.metadata as Record<string, unknown>) }
      : {};
  metadata['cooldownUntil'] = String(Math.round(until));
  metadata['cooldownReason'] = reason;
  await prisma.credential.update({ where: { id: credentialId }, data: { metadata: metadata as Prisma.InputJsonValue } });
}

/** Whether any credential of this type is free to take work now. */
export async function anyAccountUsable(prisma: PrismaClient, type: string, now = Date.now()): Promise<boolean> {
  const rows = await prisma.credential.findMany({
    where: { type, poolSlots: { gt: 0 } },
    select: { metadata: true },
  });
  return rows.some((row) => coolingUntil(row.metadata) <= now);
}

/** One pooled credential and how many slots it offers for a lane. */
export interface PoolMemberRow {
  id: string;
  type: string;
  poolSlots: number;
  poolLanes: unknown;
  metadata: Prisma.JsonValue | null;
}

/**
 * How recently benched an account has to be to lose its place in the queue.
 *
 * Long enough to outlast the cooldowns a provider actually hands out — 60 s
 * is Google's usual `Retry-After` — so an account whose quota is genuinely
 * spent stops being chosen the instant each one lapses.
 */
export const RECENTLY_COOLED_MS = 30 * 60_000;

/**
 * Which credentials may take work for each pool key, right now, in the order
 * they should be handed out.
 *
 * Pure, and exported, because the rule it encodes is worth a test and the
 * admission loop it came from is a closure over a database and a queue. Two
 * things take a credential out: `poolSlots: 0` (the operator's own switch,
 * via `laneSlotsFor`) and a live cooldown (the provider's).
 *
 * **And one thing moves a credential to the back: having just been benched.**
 * The rows arrive oldest-first, deliberately — a single-job lab then stays on
 * one account and keeps its session warm. But an account whose quota is spent
 * is handed a fresh 60-second cooldown on every request, and oldest-first put
 * it at the front again the moment each one lapsed: nova span for nine hours
 * on one exhausted account with two healthy ones sitting idle, failing every
 * attempt within two seconds of admission. So an account benched in the last
 * half hour goes behind every account that was not. A pool with no recent
 * cooldowns is ordered exactly as before.
 */
function cooledRank(row: PoolMemberRow, now: number): number {
  const until = coolingUntil(row.metadata);
  return until > 0 && now - until < RECENTLY_COOLED_MS ? 1 : 0;
}

export function poolMembersFrom(
  rows: readonly PoolMemberRow[],
  lanesByType: ReadonlyMap<string, ReadonlySet<string | null>>,
  laneSlotsFor: (row: { type: string; poolSlots: number; poolLanes: unknown }, lane: string | null) => number,
  now = Date.now(),
): Map<string, Array<{ credentialId: string; slots: number }>> {
  const membership = new Map<string, Array<{ credentialId: string; slots: number }>>();
  for (const [type, lanes] of lanesByType) {
    for (const lane of lanes) membership.set(lane ? `${type}:${lane}` : type, []);
  }
  // Stable: `sort` keeps the incoming order within each group, so untouched
  // accounts stay oldest-first and only the recently benched are moved.
  const ordered = [...rows].sort((a, b) => cooledRank(a, now) - cooledRank(b, now));
  for (const row of ordered) {
    // An account the provider told us to wait on is not a member until it
    // has. Same effect as `poolSlots: 0`, decided by the provider rather than
    // the operator — and what makes a rate-limited job's retry land on
    // another account instead of the one still counting down.
    if (providerBenched(row.metadata)) continue;
    if (coolingUntil(row.metadata) > now) continue;
    for (const lane of lanesByType.get(row.type) ?? []) {
      const slots = laneSlotsFor(row, lane);
      if (slots <= 0) continue;
      membership.get(lane ? `${row.type}:${lane}` : row.type)?.push({ credentialId: row.id, slots });
    }
  }
  return membership;
}
