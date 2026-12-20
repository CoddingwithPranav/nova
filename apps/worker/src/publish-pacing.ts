import type { PrismaClient } from '@homelab/db';
import { PLATFORMS, platformEnabled, publisherEnabled, type SocialPlatform } from '@homelab/shared';
import {
  capResetsAt,
  nextGapSlot,
  nextLabSlot,
  pacingFor,
  postsInWindow,
  type PublishPacing,
  type PublishPacingPolicy,
} from '@homelab/scheduler';

/**
 * Spaces social posts across every run, in the order Settings → Publishing
 * names (ADR 0026).
 *
 * Runs before `planAdmission`, on the jobs that are due. Four rules, in turn:
 *
 * 0. **Switched off.** A publisher whose platform or whose channel the
 *    operator turned off in Settings is skipped outright, ahead of every other
 *    rule: it is not going to post at all, so it must not first wait its turn
 *    or spend a place in the account's day.
 * 1. **Order.** A publisher waits while one earlier in `order`, in the same
 *    run, has not finished.
 * 2. **Daily cap.** An account at its cap is *skipped* for this run — a full
 *    day is not something to wait out silently, and the operator asked to be
 *    told instead (2026-09-15).
 * 3. **Gaps.** The account's own gap, and the lab-wide gap between any two
 *    posts, are waited out: `scheduledFor` moves to the slot, `blockedReason`
 *    says why, and the job holds no worker slot and no lease meanwhile.
 *
 * Settings are the only source of this timing; a node's `startDelayMinutes`
 * does not apply to a publisher.
 */

export interface PacedJob {
  jobId: string;
  /** `input.account` — the credential the publisher posts as. */
  account: string;
  /** The tool's `social.platform`. */
  platform: SocialPlatform;
  /** The run the publisher belongs to; null for a bare Job (a node test, a manual run). */
  workflowRunId: string | null;
}

/** A publisher in one of the paced jobs' runs, and whether it is still to post. */
export interface RunPublisher {
  jobId: string;
  workflowRunId: string;
  platform: SocialPlatform;
  /** QUEUED, RESERVED or RUNNING — anything but finished. */
  pending: boolean;
  /**
   * Parked on an outage or a sign-in (`Job.outageSince`): it posts only when a
   * person or the provider comes back, so it holds no later platform. LittHam's
   * Facebook post waited hours behind a YouTube upload stuck on Google's
   * "verify it's you" (nova, 2026-10-20).
   */
  parked?: boolean;
}

/** How long a publisher waiting on an earlier platform sleeps before looking again. */
export const ORDER_RECHECK_MS = 30_000;

export type PacingVerdict =
  /** Wait until `until`, or look again next tick when null. */
  | { kind: 'wait'; jobId: string; until: Date | null; reason: string }
  /** The account is at its daily cap: this run does not post to it. */
  | { kind: 'skip'; reason: 'daily-limit'; jobId: string; account: string; platform: SocialPlatform; used: number; cap: number; resetsAt: Date }
  /** The platform or the channel is switched off: this run does not post to it. */
  | { kind: 'skip'; reason: 'switched-off'; jobId: string; account: string; platform: SocialPlatform; wholePlatform: boolean }
  /** The account is benched for a policy risk: this run does not post to it. */
  | { kind: 'skip'; reason: 'banned'; jobId: string; account: string; platform: SocialPlatform };

/**
 * Which due publishers must wait or be skipped.
 *
 * `jobs` is in queue order. At most one post per account passes in a tick —
 * and with the lab-wide gap on, one in the whole lab: the second has nothing
 * in the history yet to be measured against, so it is deferred without a
 * slot and the next tick measures it properly.
 */
export function pacePublishers(
  jobs: readonly PacedJob[],
  history: ReadonlyMap<string, readonly Date[]>,
  now: Date,
  policy: PublishPacingPolicy,
  /** The newest post anywhere in the lab, in flight included — for the lab-wide gap. */
  lastAnywhere: Date | null = null,
  /** The publishers of the paced jobs' runs, for the order rule. */
  siblings: readonly RunPublisher[] = [],
  /** Accounts currently benched for a policy risk — `Credential.bannedAt` set, `banClearedAt` not. */
  bannedAccounts: ReadonlySet<string> = new Set(),
): PacingVerdict[] {
  const verdicts: PacingVerdict[] = [];
  const passing = new Set<string>();
  const labSlot = nextLabSlot(lastAnywhere, now, policy);
  const rank = (platform: SocialPlatform) => {
    const index = policy.order.indexOf(platform);
    return index === -1 ? policy.order.length : index;
  };

  for (const job of jobs) {
    // 0a. Banned — ahead of everything, same reasoning as "switched off":
    // nothing is going to post, so the account must not wait its turn or
    // spend a place in its daily cap finding that out.
    if (bannedAccounts.has(job.account)) {
      verdicts.push({ kind: 'skip', reason: 'banned', jobId: job.jobId, account: job.account, platform: job.platform });
      continue;
    }

    // 0. Switched off — ahead of everything, the run order included. A post
    // the operator has turned off must not first wait its turn behind a
    // sibling, and must not be counted against the account's daily cap: it is
    // not going to happen at all, so the run should learn that this tick.
    if (!publisherEnabled(policy.switches, job.platform, job.account)) {
      verdicts.push({
        kind: 'skip',
        reason: 'switched-off',
        jobId: job.jobId,
        account: job.account,
        platform: job.platform,
        wholePlatform: !platformEnabled(policy.switches, job.platform),
      });
      continue;
    }

    // 1. An earlier platform in the same run goes first.
    const ahead = job.workflowRunId
      ? siblings
          .filter(
            (other) =>
              other.workflowRunId === job.workflowRunId &&
              other.jobId !== job.jobId &&
              other.pending &&
              !other.parked &&
              rank(other.platform) < rank(job.platform),
          )
          // The one directly ahead: TikTok waits on Instagram, not YouTube.
          .sort((a, b) => rank(b.platform) - rank(a.platform))[0]
      : undefined;
    if (ahead) {
      verdicts.push({
        kind: 'wait',
        jobId: job.jobId,
        until: new Date(now.getTime() + ORDER_RECHECK_MS),
        reason: `Waiting: ${PLATFORMS[ahead.platform].label} posts first (order in Settings → Publishing)`,
      });
      continue;
    }

    const recent = history.get(job.account) ?? [];
    // Each account under its own limits — the defaults, or what the
    // operator set for it in Settings → Publishing.
    const pacing = pacingFor(policy, job.account);

    // 2. A full day is skipped, not waited out.
    const resetsAt = capResetsAt(recent, now, pacing);
    if (resetsAt) {
      verdicts.push({
        kind: 'skip',
        reason: 'daily-limit',
        jobId: job.jobId,
        account: job.account,
        platform: job.platform,
        used: postsInWindow(recent, now, pacing),
        cap: pacing.maxPerWindow,
        resetsAt,
      });
      continue;
    }

    // 3. The account's own gap, then the lab's.
    const slot = nextGapSlot(recent, now, pacing);
    if (slot && (!labSlot || slot >= labSlot)) {
      verdicts.push({ kind: 'wait', jobId: job.jobId, until: slot, reason: heldReason(recent, slot, pacing) });
    } else if (labSlot) {
      // The account is free, but something else in the lab posted too
      // recently: no two posts anywhere closer than the lab-wide gap.
      verdicts.push({
        kind: 'wait',
        jobId: job.jobId,
        until: labSlot,
        reason: `Held for pacing: the last post in the lab went out at ${clock(lastAnywhere!)}; next slot ${clock(labSlot)} (${Math.round(policy.labGapMs / 60_000)} min between posts)`,
      });
    } else if (passing.has(job.account) || (policy.labGapMs > 0 && passing.size > 0)) {
      verdicts.push({
        kind: 'wait',
        jobId: job.jobId,
        until: null,
        reason: passing.has(job.account)
          ? 'Held for pacing: another post to this account goes first'
          : "Held for pacing: another account's post goes first",
      });
    } else {
      passing.add(job.account);
    }
  }
  return verdicts;
}

/** The prefixes a pacing hold's `blockedReason` starts with — what the sweep re-checks. */
export const PACING_REASON_PREFIXES = ['Held for pacing', 'Waiting:'] as const;

/** Every publisher Job in the given runs, with whether it has still to post. */
export async function loadRunPublishers(
  prisma: PrismaClient,
  workflowRunIds: readonly string[],
  platformOf: ReadonlyMap<string, SocialPlatform>,
): Promise<RunPublisher[]> {
  if (workflowRunIds.length === 0) return [];
  const rows = await prisma.job.findMany({
    where: { toolId: { in: [...platformOf.keys()] }, nodeRun: { workflowRunId: { in: [...workflowRunIds] } } },
    select: { id: true, toolId: true, status: true, outageSince: true, nodeRun: { select: { workflowRunId: true } } },
  });
  const out: RunPublisher[] = [];
  for (const row of rows) {
    const platform = platformOf.get(row.toolId);
    if (!platform || !row.nodeRun) continue;
    out.push({
      jobId: row.id,
      workflowRunId: row.nodeRun.workflowRunId,
      platform,
      pending: row.status === 'QUEUED' || row.status === 'RESERVED' || row.status === 'RUNNING',
      parked: row.outageSince !== null && row.outageSince !== undefined,
    });
  }
  return out;
}

/**
 * The newest post anywhere in the lab: the latest `PublishedPost`, or a
 * publisher in flight or finished but not yet recorded.
 */
export async function loadLastPublish(
  prisma: PrismaClient,
  publisherToolIds: readonly string[],
  now: Date,
  windowMs: number,
): Promise<Date | null> {
  const windowStart = new Date(now.getTime() - windowMs);
  const post = await prisma.publishedPost.findFirst({
    where: { publishedAt: { gt: windowStart } },
    orderBy: { publishedAt: 'desc' },
    select: { publishedAt: true },
  });
  const jobs = await prisma.job.findMany({
    where: {
      toolId: { in: [...publisherToolIds] },
      OR: [{ status: { in: ['RESERVED', 'RUNNING'] } }, { status: 'COMPLETED', finishedAt: { gt: windowStart } }],
    },
    select: { startedAt: true, finishedAt: true, status: true },
  });
  let latest = post?.publishedAt ?? null;
  for (const job of jobs) {
    // In flight: the gap runs from when it started. "From now" moved the lab's
    // next slot forward on every tick for as long as one upload ran, and a
    // Studio upload stuck for hours held every other account's post with it -
    // PawPop's Reel waited five hours behind one (nova, 2026-10-19).
    const at = job.status === 'COMPLETED' ? (job.finishedAt ?? job.startedAt) : (job.startedAt ?? now);
    if (at && (!latest || at > latest)) latest = at;
  }
  return latest;
}

/**
 * When each account posted inside the pacing window.
 *
 * `PublishedPost` is the record — it survives a cleared job history. A
 * publisher still in flight has no row yet, and one that completed a moment
 * ago may not either (the post is recorded after the job completes, ADR 0024),
 * so those jobs count too, once each.
 */
export async function loadPublishHistory(
  prisma: PrismaClient,
  accounts: readonly string[],
  publisherToolIds: readonly string[],
  now: Date,
  pacing: PublishPacing,
): Promise<Map<string, Date[]>> {
  const history = new Map<string, Date[]>();
  if (accounts.length === 0) return history;
  const windowStart = new Date(now.getTime() - pacing.windowMs);
  const add = (account: string, at: Date) => history.set(account, [...(history.get(account) ?? []), at]);

  const posts = await prisma.publishedPost.findMany({
    where: { credentialId: { in: [...accounts] }, publishedAt: { gt: windowStart } },
    select: { credentialId: true, publishedAt: true, jobId: true },
  });
  const recorded = new Set<string>();
  for (const post of posts) {
    if (post.jobId) recorded.add(post.jobId);
    if (post.credentialId) add(post.credentialId, post.publishedAt);
  }

  const jobs = await prisma.job.findMany({
    where: {
      toolId: { in: [...publisherToolIds] },
      OR: [
        { status: { in: ['RESERVED', 'RUNNING'] } },
        { status: 'COMPLETED', finishedAt: { gt: windowStart } },
      ],
    },
    select: { id: true, input: true, startedAt: true, finishedAt: true },
  });
  const wanted = new Set(accounts);
  for (const job of jobs) {
    if (recorded.has(job.id)) continue;
    const account = accountOf(job.input);
    if (!account || !wanted.has(account)) continue;
    add(account, job.finishedAt ?? job.startedAt ?? now);
  }
  return history;
}

/** A publisher's account, by the `account` field every publish tool declares. */
export function accountOf(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const account = (input as Record<string, unknown>)['account'];
  return typeof account === 'string' && account.length > 0 ? account : null;
}

function heldReason(recent: readonly Date[], slot: Date, pacing: PublishPacing): string {
  const last = recent.reduce((latest, at) => (at > latest ? at : latest), recent[0]!);
  return `Held for pacing: this account last posted at ${clock(last)}; next slot ${clock(slot)} (${Math.round(pacing.minGapMs / 60_000)} min apart on one account)`;
}

function clock(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
