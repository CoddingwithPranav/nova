import { toolResult } from '@homelab/shared';
import { defineTool, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { z } from 'zod';
import { antigravityCredentialField, classified, resolveAccount, unprobedHealth } from './common.js';

/**
 * Whether an account can generate, before a run commits to it.
 *
 * The node exists for the same reason `apiwrapper.gateway-health` does: a
 * content run is a quarter-hour of quota, and finding out at the third node
 * that the account was never eligible wastes the two before it. It is also the
 * only check that means anything here — **OAuth success is not model access.**
 * An account can refresh its token and resolve its project and still be
 * refused at generation, so "connected" and "usable" are different facts.
 *
 * It reads a summary and spends no generation quota.
 */

const inputSchema = z.object({
  credentialId: antigravityCredentialField,
  // Deliberately not a `.default()` on a threshold that gates the run: an
  // untouched form must not fail a run for being under a number nobody chose.
  minimumRemaining: ui(
    z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe('Fail when the tightest quota bucket is below this percentage.'),
    { control: 'number', label: 'Require at least (%)' },
  ),
});

const bucketSchema = z.object({
  group: z.string(),
  bucket: z.string(),
  remainingPercent: z.number().nullable(),
  resetsAt: z.string().nullable(),
});

const outputSchema = z.object({
  ready: z.boolean(),
  accountId: z.string(),
  /** The tightest bucket across every group — the one that will run out first. */
  lowestRemainingPercent: z.number().nullable(),
  buckets: z.array(bucketSchema),
});

interface QuotaSummary {
  summary?: {
    groups?: {
      displayName?: string;
      buckets?: { displayName?: string; remainingFraction?: number; resetTime?: string }[];
    }[];
  };
}

export const antigravityQuotaTool = defineTool({
  id: 'antigravity.quota',
  name: 'Antigravity Quota',
  description:
    'Reads a connected Google Antigravity account’s remaining quota, and can fail a run before it starts when the account is nearly spent.',
  version: '1.0.0',
  category: 'utility',
  inputSchema,
  outputSchema,
  timeoutMs: 90_000,
  retry: { attempts: 2, backoffMs: 10_000 },
  // A read. Re-running it changes nothing.
  idempotent: true,
  // **No pool slot.** This must run even when every account is busy, because
  // it is what says whether waiting for one is worth it — the same reasoning
  // that keeps the gateway health node out of its own lanes.
  healthCheck: unprobedHealth,
  node: { icon: 'Gauge', brand: 'antigravity' },
  execute: async (raw, ctx: ToolContext) => {
    const input = raw as z.infer<typeof inputSchema>;
    // No pool slot means the scheduler assigns no account, so an unset field
    // has nothing to fall back to — say that, not "no account was available".
    if (!input.credentialId && !ctx.assignedCredentialId) {
      throw new ToolPermanentError('Choose which Antigravity account to read.', undefined, {
        remediation: 'Pick an account in the node’s Account field — quota is per account.',
      });
    }
    const { gateway, accountId } = await resolveAccount(ctx, input.credentialId);

    await ctx.reportProgress(30, 'Reading quota');
    const summary = (await classified(() => gateway.quota(accountId))) as QuotaSummary;

    const buckets = (summary.summary?.groups ?? []).flatMap((group) =>
      (group.buckets ?? []).map((bucket) => ({
        group: group.displayName ?? 'Unknown',
        bucket: bucket.displayName ?? 'Unknown',
        remainingPercent:
          typeof bucket.remainingFraction === 'number'
            ? Math.round(bucket.remainingFraction * 100)
            : null,
        resetsAt: bucket.resetTime ?? null,
      })),
    );

    const known = buckets
      .map((bucket) => bucket.remainingPercent)
      .filter((percent): percent is number => percent !== null);
    const lowest = known.length ? Math.min(...known) : null;

    if (input.minimumRemaining !== undefined) {
      if (lowest === null) {
        throw new ToolPermanentError(
          'This account reported no readable quota, so it cannot be held to a threshold.',
          undefined,
          {
            remediation:
              'Remove the threshold, or press Test on the credential to see what the account reports.',
          },
        );
      }
      if (lowest < input.minimumRemaining) {
        throw new ToolPermanentError(
          `The tightest quota bucket is at ${lowest}%, under the ${input.minimumRemaining}% this run requires.`,
          undefined,
          {
            remediation:
              'Wait for the reset, connect another Google account, or lower the threshold on this node.',
          },
        );
      }
    }

    await ctx.reportProgress(100, lowest === null ? 'Read' : `${lowest}% remaining`);

    return toolResult(
      { ready: true, accountId, lowestRemainingPercent: lowest, buckets },
      {
        metadata: { provider: 'antigravity', account: accountId, groups: buckets.length },
        metrics: { lowestRemainingPercent: lowest ?? -1 },
      },
    );
  },
});
