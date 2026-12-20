import type { PrismaClient } from '@homelab/db';
import type { CredentialVault } from '@homelab/credentials';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { toolRegistry } from '@homelab/tool-registry';
import {
  AntigravityGateway,
  credentialAccountStore,
  isUsable,
  type AntigravityAccount,
} from '@homelab/antigravity';
import { createLogger } from './logger.js';

/**
 * Releases Antigravity work parked on an outage, once an account answers.
 *
 * A parked job is one whose failure was coded `UPSTREAM_DOWN` or `SIGNED_OUT`:
 * it went back to `QUEUED` with its attempt given back and `outageSince` set,
 * because the work was never shown to be wrong — only the upstream was absent
 * (ADR 0028). Something has to notice when it comes back, or the job sits
 * until the six-hour ceiling fails it.
 *
 * **A sibling of `gateway-watcher`, not a branch inside it.** That one asks a
 * separate server's `GET /health`, which is unauthenticated and cheap, and it
 * keys on the `api-wrapper` pool. Antigravity has no health route and no
 * separate server: the only thing that proves an account is back is a quota
 * read on that account, which needs its refresh token. Two providers with
 * nothing in common but the shape of the problem, so they get two watchers
 * rather than one with a fork down the middle.
 *
 * The probe is deliberately the *cheapest true* check. A quota read spends a
 * token refresh and no generation quota — and it is the same read the
 * credential's Test button makes, for the same reason: OAuth success is not
 * model access.
 */

export interface AntigravityWatcher {
  tick(now?: Date): Promise<number>;
}

export interface AntigravityWatcherDeps {
  prisma: PrismaClient;
  vault: CredentialVault | undefined;
  /** Overridden in tests, so no network is touched. */
  probe?: (account: AntigravityAccount, values: Record<string, string>) => Promise<boolean>;
}

/** Whether a tool draws on the Antigravity account pool. */
function isAntigravityTool(toolId: string): boolean {
  const tool = toolRegistry.get(toolId);
  return tool ? resolveToolManifest(tool).resources.pool === 'antigravity' : false;
}

export function createAntigravityWatcher(deps: AntigravityWatcherDeps): AntigravityWatcher {
  const logger = createLogger('antigravity-watcher');
  const enabled = process.env['ANTIGRAVITY_WATCH_ENABLED'] !== 'false';

  const probe =
    deps.probe ??
    (async (account, values) => {
      const store = credentialAccountStore(account.id, values);
      const gateway = new AntigravityGateway(store, undefined, { minIntervalMs: 0 });
      await gateway.quota(account.id);
      return true;
    });

  return {
    async tick(): Promise<number> {
      if (!enabled || !deps.vault) return 0;

      const parked = await deps.prisma.job.findMany({
        where: { status: 'QUEUED', outageSince: { not: null } },
        select: { id: true, toolId: true, outageSince: true },
      });
      const waiting = parked.filter((job) => isAntigravityTool(job.toolId));
      if (waiting.length === 0) return 0;

      const rows = await deps.vault.list('antigravity');
      if (rows.length === 0) return 0;

      // Only accounts that could take work. Probing one that is disabled or
      // still cooling would spend a refresh to learn what the row already
      // says.
      let back = false;
      for (const row of rows) {
        const account = accountOf(row);
        if (!isUsable(account)) continue;

        try {
          const values = await deps.vault.resolve(row.id, 'antigravity');
          if (await probe(account, values)) {
            back = true;
            break;
          }
        } catch (error) {
          logger.debug('Antigravity account still unavailable', {
            account: row.id,
            error: String(error),
          });
        }
      }

      if (!back) return 0;

      // One account answering is enough. A parked job goes back through
      // admission, which picks an account atomically with its reservation —
      // so releasing it does not decide which account it lands on.
      // `outageSince` stays, as the gateway watcher leaves it: a job that
      // fails the same way once released is the same outage, so the six-hour
      // ceiling still counts from the first park. Clearing it restarted that
      // clock every minute — a policy review Antigravity answered with a 500
      // was released and re-parked 49,000 times over three days (nova,
      // 2026-10-24). A success clears it.
      const released = await deps.prisma.job.updateMany({
        where: { id: { in: waiting.map((job) => job.id) }, status: 'QUEUED' },
        data: { scheduledFor: new Date(), blockedReason: 'Antigravity is answering again — resuming' },
      });

      const since = waiting.reduce<Date | null>(
        (earliest, job) =>
          job.outageSince && (!earliest || job.outageSince < earliest) ? job.outageSince : earliest,
        null,
      );
      logger.info('Released jobs parked on an Antigravity outage', {
        released: released.count,
        since,
      });
      return released.count;
    },
  };
}

function flag(metadata: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = metadata[key];
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function epoch(metadata: Record<string, unknown>, key: string): number | null {
  const value = Number(metadata[key]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Just enough of an account to decide whether to probe it.
 *
 * Read from the row here rather than borrowing the API's store, because the
 * worker must not depend on `apps/api` — the dependency direction the repo is
 * built on. What both need is the *shape*, and that lives in
 * `@homelab/antigravity`.
 */
function accountOf(row: {
  id: string;
  name: string;
  metadata: Record<string, unknown> | null;
}): AntigravityAccount {
  const metadata = row.metadata ?? {};
  return {
    id: row.id,
    email: (metadata['email'] as string) || null,
    label: row.name,
    enabled: flag(metadata, 'enabled', true),
    isDefault: flag(metadata, 'isDefault', false),
    projectId: (metadata['projectId'] as string) || null,
    managedProjectId: (metadata['managedProjectId'] as string) || null,
    verificationRequired: flag(metadata, 'verificationRequired', false),
    verificationUrl: (metadata['verificationUrl'] as string) || null,
    accountIneligible: flag(metadata, 'accountIneligible', false),
    cooldownUntil: epoch(metadata, 'cooldownUntil'),
    cooldownReason: (metadata['cooldownReason'] as string) || null,
    addedAt: epoch(metadata, 'addedAt') ?? 0,
    lastUsed: epoch(metadata, 'lastUsed') ?? 0,
  };
}
