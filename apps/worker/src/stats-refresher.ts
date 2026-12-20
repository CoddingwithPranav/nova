import type { PrismaClient } from '@homelab/db';
import { PLATFORMS, platformRouteFor, type SocialPlatform } from '@homelab/shared';
import type { Publish } from './publisher.js';
import { REVENUE_OPERATION, REVENUE_TOOL_ID } from './revenue-ingest.js';

/**
 * Keeps every published post's numbers fresh, by submitting ordinary Jobs.
 *
 * A post carries `nextStatsAt`; when it is due, one `<platform>.stats` Job is
 * written per account with the due posts' ids — QUEUED, like anything else, so
 * it goes through admission, the account's pool slot, retries and the event
 * trail, and the worker's ingestion records what comes back (docs/adr/0024).
 * No second execution path, and nothing here reads a provider.
 *
 * Runs under the scheduler's leader lock, once a minute. An account whose stats
 * Job is still open is skipped — a slow provider must not stack Jobs behind
 * itself.
 *
 * A post whose account was deleted has no token of its own. On YouTube it is
 * still read, through whichever YouTube account is connected: `videos.list`
 * answers for any public video with any token, and one it no longer returns —
 * deleted, or made private — comes back REMOVED and leaves the Performance
 * page. That is the channel reconnected as a new credential, which otherwise
 * left the old videos on the page with their old views forever. Meta reads
 * are scoped to the Page or account that made the post, so there an orphan
 * stays as it was.
 *
 * `SOCIAL_STATS_ENABLED=false` turns it off without losing anything: the
 * Performance page then shows the last numbers read.
 */

const BATCH = 50;

/** How many due posts one pass may schedule; the rest wait a minute. */
const MAX_PER_PASS = 500;

/**
 * Stats Jobs stay below the default priority (5): a refresh must never delay a
 * publish or a render, and it does not matter which minute it runs in.
 */
const STATS_PRIORITY = 8;

/**
 * How often a channel's earnings are re-read, and over what window.
 *
 * Once a day is plenty: the figures are estimates that settle over days, and
 * a channel's *relative* standing is what the Channels page compares. The
 * window ends three days back because YouTube's revenue data lags — asking for
 * yesterday returns zeros that look exactly like a channel that stopped
 * earning.
 */
const REVENUE_EVERY_MS = 24 * 60 * 60_000;
const REVENUE_WINDOW_DAYS = 28;
const REVENUE_LAG_DAYS = 3;

export interface StatsRefresherDeps {
  prisma: PrismaClient;
  publish: Publish;
  enabled?: boolean;
}

export interface StatsRefresher {
  /** Schedules due posts. Returns how many Jobs were written. */
  tick(now?: Date): Promise<number>;
}

/** How often the gateway channels' deep analytics are read. */
const DEEP_EVERY_MS = 24 * 3_600_000;

/** The credential types whose posts go through a creator dashboard the gateway drives. */
const DASHBOARD_TYPES = ['youtube-studio', 'facebook-studio'] as const;

export function createStatsRefresher({ prisma, publish, enabled }: StatsRefresherDeps): StatsRefresher {
  const on = enabled ?? process.env['SOCIAL_STATS_ENABLED'] !== 'false';

  /**
   * One Earnings Job per YouTube channel per day.
   *
   * An ordinary Job, like every other stats read (ADR 0024) — it goes through
   * admission and the account's quota, and the worker records what comes back.
   * A channel already read within the day is skipped, and so is one whose
   * previous Earnings Job is still open: a slow provider must not stack Jobs
   * behind itself.
   */
  async function scheduleRevenue(now: Date): Promise<number> {
    const channels = await prisma.credential.findMany({
      where: { type: PLATFORMS.YOUTUBE.credentialType },
      select: { id: true },
    });
    if (channels.length === 0) return 0;

    const endDate = new Date(now.getTime() - REVENUE_LAG_DAYS * 86_400_000);
    const startDate = new Date(endDate.getTime() - (REVENUE_WINDOW_DAYS - 1) * 86_400_000);
    const day = (value: Date) => value.toISOString().slice(0, 10);

    let written = 0;
    for (const channel of channels) {
      // Once a day means once a day whether or not the read *succeeded*. The
      // first version waited for a reading, and a channel whose grant lacks
      // the revenue scope never produces one — so every tick saw "never
      // read" and queued it again: 951 failed jobs in a day on nova, one a
      // minute per channel, until someone pressed Connect. The last attempt,
      // by any outcome, is what gates the next; a channel that needs a person
      // fails once a day and says so once a day.
      const attempted = await prisma.job.findFirst({
        where: {
          toolId: REVENUE_TOOL_ID,
          input: { path: ['account'], equals: channel.id },
          createdAt: { gt: new Date(now.getTime() - REVENUE_EVERY_MS) },
        },
        select: { id: true },
      });
      if (attempted) continue;

      const job = await prisma.job.create({
        data: {
          toolId: REVENUE_TOOL_ID,
          input: {
            account: channel.id,
            operation: REVENUE_OPERATION,
            startDate: day(startDate),
            endDate: day(endDate),
            limit: 1,
          },
          priority: STATS_PRIORITY,
          events: { create: { level: 'INFO', message: `Earnings for the ${REVENUE_WINDOW_DAYS} days to ${day(endDate)}`, progress: 0 } },
        },
        select: { id: true },
      });
      written += 1;
      await publish({ type: 'job.status', jobId: job.id, toolId: REVENUE_TOOL_ID, status: 'QUEUED' });
    }
    return written;
  }

  /**
   * The deep read, once a day per channel the gateway posts to: every number
   * the creator dashboard keeps - the channel's analytics, and each recent
   * post's reach, retention, traffic, audience and comments - kept whole in
   * the Job's output, where the learning loop reads it. The hourly refresh
   * stays the cheap list read; this is the one that runs a browser for
   * minutes. Gated on the last *attempt*, as the earnings pass is.
   */
  /**
   * Whether a Studio or Business Suite post is about to use the browsers —
   * running, or queued and free to go now. Reads through those dashboards wait
   * for it. A post parked on an outage or held for a later slot is not about
   * to use anything, and counting it starved every read: ten uploads parked
   * since 2026-10-24 left nova's numbers unread from 10-19 to 10-30.
   */
  async function dashboardPostsPending(now: Date): Promise<boolean> {
    const publishTools = [...new Set(DASHBOARD_TYPES.map((type) => platformRouteFor(type)?.publishTool).filter((id): id is string => !!id))];
    const count = await prisma.job.count({
      where: {
        toolId: { in: publishTools },
        OR: [
          { status: 'RUNNING' },
          { status: 'QUEUED', outageSince: null, OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }] },
        ],
      },
    });
    return count > 0;
  }

  async function scheduleDeepReads(now: Date): Promise<number> {
    const channels = await prisma.credential.findMany({
      where: { type: { in: [...DASHBOARD_TYPES] } },
      select: { id: true, type: true },
    });
    // Posting comes first. A deep read holds the account's dashboard browser
    // for minutes and nova runs two browsers in all, so the midnight batch of
    // reads sat in front of a night's uploads (2026-10-18: one post in ninety
    // minutes). Nothing is read while a dashboard post is queued or running;
    // the next tick asks again.
    if (await dashboardPostsPending(now)) return 0;
    let written = 0;
    for (const channel of channels) {
      const toolId = platformRouteFor(channel.type)?.statsTool;
      if (!toolId) continue;
      for (const operation of ['channel', 'recent'] as const) {
        const attempted = await prisma.job.findFirst({
          where: {
            toolId,
            AND: [{ input: { path: ['account'], equals: channel.id } }, { input: { path: ['operation'], equals: operation } }, { input: { path: ['deep'], equals: true } }],
            createdAt: { gt: new Date(now.getTime() - DEEP_EVERY_MS) },
          },
          select: { id: true },
        });
        if (attempted) continue;
        const job = await prisma.job.create({
          data: {
            toolId,
            input: { account: channel.id, operation, deep: true, limit: 10, days: 28 },
            priority: STATS_PRIORITY,
            events: { create: { level: 'INFO', message: operation === 'channel' ? 'Daily channel analytics' : 'Daily analytics for recent posts', progress: 0 } },
          },
          select: { id: true },
        });
        written += 1;
        await publish({ type: 'job.status', jobId: job.id, toolId, status: 'QUEUED' });
      }
    }
    return written;
  }

  return {
    async tick(now = new Date()) {
      if (!on) return 0;
      await scheduleDeepReads(now).catch(() => 0);

      // Earnings first, and not behind the posts' early return below: a lab
      // with nothing due to refresh still has channels whose revenue is a day
      // old.
      const revenueJobs = await scheduleRevenue(now).catch(() => 0);

      const due = await prisma.publishedPost.findMany({
        where: {
          nextStatsAt: { lte: now },
          OR: [{ credentialId: { not: null } }, { credentialId: null, platform: 'YOUTUBE' }],
        },
        select: { id: true, platform: true, externalId: true, credentialId: true },
        orderBy: { nextStatsAt: 'asc' },
        take: MAX_PER_PASS,
      });
      if (due.length === 0) return revenueJobs;

      const orphans = due.some((post) => post.credentialId === null);
      const borrowed = orphans
        ? (
            await prisma.credential.findFirst({
              where: { type: PLATFORMS.YOUTUBE.credentialType },
              orderBy: { createdAt: 'asc' },
              select: { id: true },
            })
          )?.id ?? null
        : null;

      const byAccount = new Map<string, { platform: SocialPlatform; credentialId: string; ids: string[]; postIds: string[] }>();
      for (const post of due) {
        const credentialId = post.credentialId ?? borrowed;
        if (!credentialId) continue;
        const key = `${post.platform}:${credentialId}`;
        const group = byAccount.get(key) ?? {
          platform: post.platform,
          credentialId,
          ids: [],
          postIds: [],
        };
        group.ids.push(post.externalId);
        group.postIds.push(post.id);
        byAccount.set(key, group);
      }

      // A post is read back through the door it went out of: a Studio
      // channel's posts through Studio, an API channel's through the API.
      const types = new Map(
        (
          await prisma.credential.findMany({
            where: { id: { in: [...new Set([...byAccount.values()].map((group) => group.credentialId))] } },
            select: { id: true, type: true },
          })
        ).map((row) => [row.id, row.type] as const),
      );

      let written = 0;
      let posting: boolean | null = null;
      for (const group of byAccount.values()) {
        const toolId = platformRouteFor(types.get(group.credentialId))?.statsTool ?? PLATFORMS[group.platform].statsTool;
        // The hourly read through a dashboard waits for its posts too; its
        // posts stay due and are read on the first quiet tick.
        if (toolId.startsWith('apiwrapper.') && (posting ??= await dashboardPostsPending(now))) continue;

        // One open stats Job per account at a time.
        const open = await prisma.job.findFirst({
          where: {
            toolId,
            status: { in: ['QUEUED', 'RESERVED', 'RUNNING'] },
            input: { path: ['account'], equals: group.credentialId },
          },
          select: { id: true },
        });
        if (open) continue;

        for (let start = 0; start < group.ids.length; start += BATCH) {
          const ids = group.ids.slice(start, start + BATCH);
          const postIds = group.postIds.slice(start, start + BATCH);
          const job = await prisma.job.create({
            data: {
              toolId,
              // A gateway channel's hourly read is the cheap one; its deep one
              // runs once a day (scheduleDeepReads). API tools have no such flag.
              input: {
                account: group.credentialId,
                operation: 'posts',
                videoIds: ids,
                ...(toolId.startsWith('apiwrapper.') ? { deep: false } : {}),
              },
              priority: STATS_PRIORITY,
              events: { create: { level: 'INFO', message: `Stats refresh for ${ids.length} posts`, progress: 0 } },
            },
            select: { id: true },
          });
          written += 1;
          await publish({ type: 'job.status', jobId: job.id, toolId, status: 'QUEUED' });

          // Pushed out now, not when the Job completes: a failing provider
          // would otherwise make the same posts due on every pass.
          await prisma.publishedPost.updateMany({
            where: { id: { in: postIds } },
            data: { nextStatsAt: new Date(now.getTime() + 60 * 60_000) },
          });
        }
      }
      return written + revenueJobs;
    },
  };
}
