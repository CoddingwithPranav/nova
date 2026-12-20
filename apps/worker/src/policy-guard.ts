import type { PrismaClient } from '@homelab/db';
import type { PostStatus, SocialPlatform } from '@homelab/shared';
import type { FailureNotifier } from './failure-notifier.js';

/**
 * Watches for the platform itself flagging a post, and alerts before it
 * becomes an account-wide ban — a ban is unrecoverable the way a failed job
 * is not, and every policy this reads from is the platform's own (YouTube's
 * Community Guidelines / Content ID, Meta's Page/Account standards).
 *
 * A post's `status` already carries the signal (`postStatusOf` in `shared`,
 * written by `social-ingest.ts` off what the platform's own stats read
 * reported — YouTube's `checks.restricted` becomes `LOCKED`, a failed read
 * becomes `BLOCKED`, a vanished post becomes `REMOVED`). Nothing here reads a
 * provider or drives a browser: this is a pure database sweep, on the same
 * leader-locked cadence as the other refreshers, so one flagged post is one
 * alert and the operator never has to go looking at the Performance page to
 * notice one.
 *
 * `LIVE`/`HIDDEN` are not risk — `HIDDEN` is the operator's own history edit,
 * never a platform action.
 */
const RISK_STATUSES: readonly PostStatus[] = ['LOCKED', 'BLOCKED', 'REMOVED'];

/** How far back a sweep looks for flagged posts. The notifier's own dedupe
 * (one alert per post+status, see `failure-notifier.ts`) makes a wide window
 * safe — a post already alerted on is never alerted on again. */
const LOOKBACK_DAYS = 30;
const MAX_PER_PASS = 200;

/**
 * Three or more flagged posts on one account inside this window reads as the
 * account itself being at risk, not one bad clip — YouTube and Meta both
 * escalate from "this content" to "this account" on a pattern, and that is
 * the point at which the account, not the post, needs a person's attention.
 */
const ACCOUNT_RISK_WINDOW_DAYS = 14;
const ACCOUNT_RISK_THRESHOLD = 3;

export interface FlaggedPost {
  id: string;
  platform: SocialPlatform;
  title: string;
  url: string | null;
  status: Exclude<PostStatus, 'LIVE' | 'HIDDEN'>;
  credentialId: string | null;
  accountLabel: string;
  updatedAt: Date;
}

export interface PolicyGuardDeps {
  prisma: PrismaClient;
  notifier: FailureNotifier;
  /** Killswitch; `POLICY_GUARD_ENABLED=false` in the environment when unset. */
  enabled?: boolean;
}

export interface PolicyGuard {
  /** Alerts on newly flagged posts and at-risk accounts. Returns how many posts were newly flagged. */
  tick(now?: Date): Promise<number>;
}

export function createPolicyGuard({ prisma, notifier, enabled }: PolicyGuardDeps): PolicyGuard {
  const on = enabled ?? process.env['POLICY_GUARD_ENABLED'] !== 'false';

  return {
    async tick(now = new Date()) {
      if (!on) return 0;

      const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);
      const rows = await prisma.publishedPost.findMany({
        where: { status: { in: [...RISK_STATUSES] }, updatedAt: { gte: since } },
        orderBy: { updatedAt: 'desc' },
        take: MAX_PER_PASS,
        select: { id: true, platform: true, title: true, url: true, status: true, credentialId: true, accountLabel: true, updatedAt: true },
      });
      const flagged = rows as FlaggedPost[];

      let newlyFlagged = 0;
      for (const post of flagged) {
        const sent = await notifier.policyRisk(post);
        if (sent) newlyFlagged += 1;
      }

      // Per-account escalation, over its own window — independent of which
      // posts in `flagged` are new this tick, since the pattern is what
      // matters, not the single post that happened to trip it.
      const accountSince = new Date(now.getTime() - ACCOUNT_RISK_WINDOW_DAYS * 86_400_000);
      const byAccount = new Map<string, FlaggedPost[]>();
      for (const post of flagged) {
        if (!post.credentialId || post.updatedAt < accountSince) continue;
        const bucket = byAccount.get(post.credentialId) ?? [];
        bucket.push(post);
        byAccount.set(post.credentialId, bucket);
      }
      for (const [credentialId, posts] of byAccount) {
        if (posts.length < ACCOUNT_RISK_THRESHOLD) continue;
        await notifier.accountPolicyRisk({
          credentialId,
          accountLabel: posts[0]!.accountLabel,
          platform: posts[0]!.platform,
          count: posts.length,
          windowDays: ACCOUNT_RISK_WINDOW_DAYS,
        });
        // The alert fires every qualifying tick, unchanged; the bench write
        // only applies when the account is not *currently* benched —
        // `bannedAt` null (never benched), or `banClearedAt` set (a previous
        // bench the operator already cleared). An account already benched
        // and not yet cleared is left alone, so a second qualifying tick
        // never resets the reason the operator is already investigating.
        // Clearing `banClearedAt` here starts a fresh bench cycle on a
        // re-offending account without disturbing `bannedAt`'s role as the
        // start of *this* cycle.
        await prisma.credential
          .updateMany({
            where: { id: credentialId, OR: [{ bannedAt: null }, { banClearedAt: { not: null } }] },
            data: { bannedAt: now, banReason: `${posts.length} flagged posts in ${ACCOUNT_RISK_WINDOW_DAYS} days`, banClearedAt: null },
          })
          .catch(() => undefined);
      }

      return newlyFlagged;
    },
  };
}
