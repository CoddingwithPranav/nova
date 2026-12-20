import type { PrismaClient } from '@homelab/db';
import { PLATFORMS, type SocialPlatform } from '@homelab/shared';

/**
 * Records what a channel earned, from a completed Earnings report.
 *
 * The same shape as `ingestSocialOutput`: the tool never writes the database,
 * and the recording happens *after* the job has been completed rather than
 * inside that write — a failure here must not fail, and so retry, a report
 * that has already been paid for in quota.
 *
 * The reading goes on `AccountMetricSnapshot`, beside followers, because it is
 * the same thing: one dated reading of an account's own numbers. A separate
 * table would need its own cadence, its own cascade and its own join on the
 * Performance page for no gain.
 */

/** The tool whose output this reads, and the operation that produces it. */
export const REVENUE_TOOL_ID = 'youtube.analytics';
export const REVENUE_OPERATION = 'revenue';

/**
 * Money is stored as integer millionths. A float here is a rounding bug later.
 *
 * An empty or blank string is *no reading*, not zero — `Number('')` is 0, and
 * recording that would make a field the API left out indistinguishable from a
 * channel that earned nothing.
 */
export function toMicros(value: unknown): bigint | null {
  if (typeof value === 'string' && value.trim() === '') return null;
  const amount = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(amount)) return null;
  return BigInt(Math.round(amount * 1_000_000));
}

/** Whether this completed job is an Earnings report worth recording. */
export function isRevenueReport(toolId: string, input: unknown): boolean {
  if (toolId !== REVENUE_TOOL_ID) return false;
  const operation = input && typeof input === 'object' ? (input as Record<string, unknown>)['operation'] : null;
  return operation === REVENUE_OPERATION;
}

/** Whole days between two `YYYY-MM-DD` dates, inclusive — the window the figures cover. */
export function windowDays(startDate: unknown, endDate: unknown): number | null {
  if (typeof startDate !== 'string' || typeof endDate !== 'string') return null;
  const from = Date.parse(startDate);
  const to = Date.parse(endDate);
  if (Number.isNaN(from) || Number.isNaN(to) || to < from) return null;
  return Math.round((to - from) / 86_400_000) + 1;
}

interface RevenueJob {
  input: unknown;
  output: unknown;
}

export async function ingestRevenueOutput(
  prisma: PrismaClient,
  job: RevenueJob,
): Promise<string | null> {
  const input = (job.input ?? {}) as Record<string, unknown>;
  const output = (job.output ?? {}) as Record<string, unknown>;

  const credentialId = typeof input['account'] === 'string' ? input['account'] : null;
  if (!credentialId) return null;

  // `monetized` is the whole point of the reading: false is a real answer (a
  // non-YPP channel), and must be recorded rather than skipped — otherwise
  // every pass asks again and the Performance page cannot tell "earns
  // nothing" from "never looked".
  const monetized = typeof output['monetized'] === 'boolean' ? output['monetized'] : null;
  if (monetized === null) return null;

  const totals = (output['totals'] ?? null) as Record<string, unknown> | null;
  const platform: SocialPlatform = 'YOUTUBE';

  await prisma.accountMetricSnapshot.create({
    data: {
      credentialId,
      platform,
      monetized,
      estimatedRevenueMicros: totals ? toMicros(totals['estimatedRevenue']) : null,
      grossRevenueMicros: totals ? toMicros(totals['grossRevenue']) : null,
      revenueWindowDays: windowDays(output['startDate'], output['endDate']),
    },
  });

  return monetized
    ? `Recorded earnings for this ${PLATFORMS[platform].label} channel`
    : `Recorded this ${PLATFORMS[platform].label} channel as not monetised`;
}
