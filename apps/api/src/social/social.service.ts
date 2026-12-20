import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { PostMetricSnapshot, PublishedPost } from '@homelab/db';
import {
  FACEBOOK_BIO_MAX,
  GATEWAY_CREDENTIAL_TYPES,
  type ChannelProfile,
  type ChannelProfileSuggestion,
  LOSER_AT,
  MIN_POSTS_TO_JUDGE,
  PLATFORMS,
  PLATFORM_ROUTES,
  POST_METRICS,
  SOCIAL_PLATFORMS,
  WINNER_AT,
  accountEnabled,
  channelMetrics,
  channelUrl,
  platformEnabled,
  platformOfCredential,
  platformRouteFor,
  resolveLabSettings,
  type GrowthGoal,
  type ChannelListQuery,
  type ChannelDetail,
  type ChannelPerformance,
  type AccountPerformance,
  type PerformanceOverview,
  type PlatformTotals,
  type PostDetail,
  type DeleteScope,
  type PostDeletion,
  type PostDto,
  type PostListQuery,
  type SocialPlatform,
} from '@homelab/shared';
import { JobsService } from '../jobs/jobs.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { dailySeries } from './daily-series.js';

/** Everything but a post the platform no longer has, or one the operator took off the page. */
const STILL_UP = { status: { notIn: ['REMOVED' as const, 'HIDDEN' as const] } };

/**
 * What the Performance page reads: published posts, their latest numbers, and
 * how the numbers moved.
 *
 * Totals are computed from snapshots, not from `latest`: "views gained this
 * week" is the difference between the newest snapshot in the window and the
 * newest before it, per post, summed — so a post published a year ago that
 * found a second life shows up, and a post whose numbers never moved does not.
 *
 * A post the platform no longer has — deleted on YouTube, taken down by Meta —
 * is `REMOVED` and is left out of everything here: the list, the top posts,
 * the totals and the growth chart. The numbers are the channel as it is, not
 * as it was. The row itself stays, so a backfill cannot bring it back.
 */
@Injectable()
export class SocialService {
  private readonly logger = new Logger(SocialService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
  ) {}

  async overview(days: number): Promise<PerformanceOverview> {
    const now = new Date();
    const since = daysAgo(now, days);
    const before = daysAgo(now, days * 2);

    const posts = await this.prisma.client.publishedPost.findMany({
      where: STILL_UP,
      orderBy: { publishedAt: 'desc' },
    });
    // Every snapshot from the start of the previous window, in one read.
    const snapshots = await this.prisma.client.postMetricSnapshot.findMany({
      where: { capturedAt: { gte: before } },
      orderBy: { capturedAt: 'asc' },
    });
    // The last reading before the window, per post, is the baseline.
    const baselines = await this.baselines(before);
    const followerReadings = await this.prisma.client.accountMetricSnapshot.findMany({
      where: { capturedAt: { gte: daysAgo(now, days + 60) } },
      orderBy: { capturedAt: 'asc' },
    });
    const credentials = await this.prisma.client.credential.findMany({
      where: { type: { in: Object.keys(PLATFORM_ROUTES) } },
      select: { id: true, type: true, metadata: true },
    });

    const platformOf = new Map<string, SocialPlatform>();
    for (const credential of credentials) {
      const platform = platformOfCredential(credential.type);
      if (platform) platformOf.set(credential.id, platform);
    }

    const platforms: PlatformTotals[] = SOCIAL_PLATFORMS.map((platform) => {
      const own = posts.filter((post) => post.platform === platform);
      const ownIds = new Set(own.map((post) => post.id));
      const current = { views: 0, likes: 0, comments: 0, shares: 0, saves: 0 };
      const previous = { views: 0, likes: 0, comments: 0, shares: 0 };

      for (const post of own) {
        const series = snapshots.filter((snapshot) => snapshot.postId === post.id);
        const base = baselines.get(post.id) ?? null;
        const endOfPrev = series.filter((snapshot) => snapshot.capturedAt < since).at(-1) ?? base;
        const endOfCur = series.filter((snapshot) => snapshot.capturedAt >= since).at(-1) ?? endOfPrev;
        for (const metric of ['views', 'likes', 'comments', 'shares'] as const) {
          previous[metric] += gain(base?.[metric], endOfPrev?.[metric]);
          current[metric] += gain(endOfPrev?.[metric], endOfCur?.[metric]);
        }
        current.saves += gain(endOfPrev?.saves, endOfCur?.saves);
      }

      const accountIds = new Set([...platformOf.entries()].filter(([, p]) => p === platform).map(([id]) => id));
      const daily = dailySeries({
        now,
        days,
        readings: snapshots.filter((snapshot) => ownIds.has(snapshot.postId)),
        baseline: baselines,
        followers: followerReadings.filter((reading) => accountIds.has(reading.credentialId)),
      });

      // Followers now: the newest reading per account, else what the connect recorded.
      let followers: number | null = null;
      for (const credential of credentials) {
        if (platformOf.get(credential.id) !== platform) continue;
        const latest = followerReadings.filter((reading) => reading.credentialId === credential.id && reading.followers !== null).at(-1);
        const fromConnect = Number((credential.metadata as Record<string, string> | null)?.['accountFollowers']);
        const value = latest?.followers ?? (Number.isFinite(fromConnect) ? fromConnect : null);
        if (value !== null) followers = (followers ?? 0) + value;
      }

      return {
        platform,
        posts: own.filter((post) => post.publishedAt >= since).length,
        ...current,
        previous,
        daily,
        followers,
      };
    });

    const dtos = posts.map((post) => toDto(post));
    const top = dtos
      .filter((post) => new Date(post.publishedAt) >= since)
      .sort((a, b) => (b.numbers['views'] ?? 0) - (a.numbers['views'] ?? 0))
      .slice(0, 8);

    const lastRefreshedAt = posts.reduce<Date | null>(
      (latest, post) => (post.lastStatsAt && (!latest || post.lastStatsAt > latest) ? post.lastStatsAt : latest),
      null,
    );

    return {
      days,
      platforms,
      top,
      totalPosts: posts.length,
      lastRefreshedAt: lastRefreshedAt?.toISOString() ?? null,
    };
  }

  async list(query: PostListQuery): Promise<PostDto[]> {
    const posts = await this.prisma.client.publishedPost.findMany({
      where: {
        ...STILL_UP,
        ...(query.platform ? { platform: query.platform } : {}),
        ...(query.credentialId ? { credentialId: query.credentialId } : {}),
      },
      orderBy: { publishedAt: 'desc' },
      take: query.sort === 'recent' ? query.limit : 1000,
    });
    const dtos = posts.map((post) => toDto(post));
    if (query.sort === 'recent') return dtos;

    const key = query.sort === 'engagement' ? null : query.sort;
    return dtos
      .sort((a, b) =>
        key ? (b.numbers[key] ?? 0) - (a.numbers[key] ?? 0) : (b.engagementRate ?? 0) - (a.engagementRate ?? 0),
      )
      .slice(0, query.limit);
  }

  /**
   * One channel's own screen: its row on the scoreboard, its latest analytics
   * read through the creator dashboard (the daily `operation: channel` stats
   * Job, kept whole in the Job's output), and its best and newest posts.
   */
  async channelDetail(credentialId: string, days = 28): Promise<ChannelDetail> {
    const channel = (await this.channels({ days })).find((row) => row.credentialId === credentialId);
    if (!channel) throw new NotFoundException(`No channel ${credentialId}`);
    const statsTool = channel.platform === 'YOUTUBE' ? 'apiwrapper.youtube.stats' : channel.platform === 'FACEBOOK' ? 'apiwrapper.facebook.stats' : null;
    const read = statsTool
      ? await this.prisma.client.job.findFirst({
          where: {
            toolId: statsTool,
            status: 'COMPLETED',
            AND: [{ input: { path: ['account'], equals: credentialId } }, { input: { path: ['operation'], equals: 'channel' } }],
          },
          orderBy: { createdAt: 'desc' },
          select: { output: true, finishedAt: true, createdAt: true },
        })
      : null;
    const output = (read?.output ?? null) as { channel?: Record<string, unknown> } | null;
    const [top, recent] = await Promise.all([
      this.list({ credentialId, sort: 'views', limit: 6 } as PostListQuery),
      this.list({ credentialId, sort: 'recent', limit: 6 } as PostListQuery),
    ]);
    return {
      channel,
      analytics: {
        readAt: (read?.finishedAt ?? read?.createdAt)?.toISOString() ?? null,
        days: typeof output?.channel?.['days'] === 'number' ? (output.channel['days'] as number) : 28,
        metrics: channelMetrics(channel.platform, output?.channel ?? null),
      },
      topPosts: top,
      recentPosts: recent,
    };
  }

  async detail(id: string): Promise<PostDetail> {
    const post = await this.prisma.client.publishedPost.findUnique({
      where: { id },
      include: { snapshots: { orderBy: { capturedAt: 'asc' } } },
    });
    if (!post) throw new NotFoundException(`No post ${id}`);
    return {
      ...toDto(post),
      caption: post.caption,
      snapshots: post.snapshots.map((snapshot) => ({
        capturedAt: snapshot.capturedAt.toISOString(),
        numbers: numbersOfSnapshot(snapshot),
      })),
    };
  }

  /**
   * `gatewayOnly` scopes this to the browser-driven channels the lab actually
   * operates (`youtube-studio`/`facebook-studio`) — the Performance page's
   * Accounts sidebar, which otherwise mixes in every official-API and stray
   * personal account the operator has ever connected.
   */
  async accounts(gatewayOnly = false): Promise<AccountPerformance[]> {
    const types = gatewayOnly
      ? Object.keys(PLATFORM_ROUTES).filter((type) => GATEWAY_CREDENTIAL_TYPES.has(type))
      : Object.keys(PLATFORM_ROUTES);
    const posts = await this.prisma.client.publishedPost.findMany({
      where: gatewayOnly ? { ...STILL_UP, credentialId: { not: null } } : STILL_UP,
      select: { credentialId: true, platform: true, accountLabel: true, latest: true },
    });
    const credentials = await this.prisma.client.credential.findMany({
      where: { type: { in: types } },
      select: { id: true, type: true, name: true, metadata: true },
    });

    const rows = new Map<string, AccountPerformance>();
    for (const credential of credentials) {
      const platform = platformOfCredential(credential.type);
      if (!platform) continue;
      const metadata = (credential.metadata ?? {}) as Record<string, string>;
      rows.set(credential.id, {
        credentialId: credential.id,
        platform,
        label: label(metadata) ?? credential.name,
        avatarUrl: metadata['accountAvatarUrl'] ?? null,
        url: channelUrl(platform, metadata),
        posts: 0,
        views: 0,
        likes: 0,
        comments: 0,
        followers: metadata['accountFollowers'] ? Number(metadata['accountFollowers']) : null,
      });
    }
    const knownCredentialIds = new Set(credentials.map((credential) => credential.id));
    for (const post of posts) {
      // A post from a credential outside this scope (an official-API account
      // when `gatewayOnly`) must not reappear as a fresh, type-less row —
      // `rows` was only pre-populated from the filtered credential list.
      if (gatewayOnly && post.credentialId && !knownCredentialIds.has(post.credentialId)) continue;
      const key = post.credentialId ?? `orphan:${post.platform}`;
      if (gatewayOnly && !post.credentialId) continue;
      const row =
        rows.get(key) ??
        rows
          .set(key, {
            credentialId: post.credentialId,
            platform: post.platform,
            label: post.accountLabel || `${PLATFORMS[post.platform].label} (account removed)`,
            avatarUrl: null,
            url: null,
            posts: 0,
            views: 0,
            likes: 0,
            comments: 0,
            followers: null,
          })
          .get(key)!;
      const latest = (post.latest ?? {}) as Record<string, number | null>;
      row.posts += 1;
      row.views += latest['views'] ?? 0;
      row.likes += latest['likes'] ?? 0;
      row.comments += latest['comments'] ?? 0;
    }
    return [...rows.values()].sort((a, b) => b.views - a.views);
  }

  /**
   * The Channels scoreboard: every connected channel over one window, with
   * what it earned and how it sits against its own platform's cohort.
   *
   * Comparison stays *within* a platform. A YouTube view and a TikTok view are
   * not the same event, and one table sorting them together flatters whichever
   * platform counts most loosely — which is exactly the mistake that would get
   * the wrong channel dropped.
   *
   * The standing is relative to the cohort's median, on the same scale the
   * Growth panel scores an episode with, and a channel under
   * `MIN_POSTS_TO_JUDGE` posts is `even` whatever the numbers: calling a
   * channel with two posts a loser is noise dressed as a verdict.
   */
  async channels(query: ChannelListQuery): Promise<ChannelPerformance[]> {
    const db = this.prisma.client;
    const now = new Date();
    const since = new Date(Date.now() - query.days * 24 * 60 * 60_000);
    const before = daysAgo(now, query.days * 2);

    const credentials = await db.credential.findMany({
      where: { type: { in: Object.keys(PLATFORM_ROUTES) } },
      select: { id: true, type: true, name: true, category: true, metadata: true, bannedAt: true, banReason: true, banClearedAt: true },
    });
    if (credentials.length === 0) return [];
    const credentialIds = credentials.map((row) => row.id);

    const switches = resolveLabSettings(await db.labSetting.findMany({ where: { key: 'platforms' } })).platforms;
    const goalRow = await db.labSetting.findUnique({ where: { key: 'growth' } });
    const goals = resolveLabSettings(goalRow ? [goalRow] : []).growth.goals;
    const goalByCredential = new Map(goals.map((goal) => [goal.credentialId, goal]));

    const posts = await db.publishedPost.findMany({
      where: { ...STILL_UP, publishedAt: { gte: since }, credentialId: { in: credentialIds } },
      select: { id: true, credentialId: true, platform: true, latest: true },
    });

    // One reading per channel: the newest inside the window, and the oldest,
    // so followers can be differenced without a second query per channel.
    const readings = await db.accountMetricSnapshot.findMany({
      where: { credentialId: { in: credentialIds }, capturedAt: { gte: since } },
      orderBy: { capturedAt: 'asc' },
      select: {
        credentialId: true,
        capturedAt: true,
        followers: true,
        monetized: true,
        estimatedRevenueMicros: true,
      },
    });

    // The same per-day series `overview()` draws its chart from, scoped to
    // each channel's own posts/account instead of a whole platform — so one
    // channel can be compared against another, not only against its
    // platform's aggregate (the dashboard's Performance page).
    const allPosts = await db.publishedPost.findMany({
      where: { ...STILL_UP, credentialId: { in: credentialIds } },
      select: { id: true, credentialId: true },
    });
    const snapshots = await db.postMetricSnapshot.findMany({
      where: { capturedAt: { gte: before }, postId: { in: allPosts.map((post) => post.id) } },
      orderBy: { capturedAt: 'asc' },
    });
    const baselines = await this.baselines(before);
    const followerReadings = await db.accountMetricSnapshot.findMany({
      where: { credentialId: { in: credentialIds }, capturedAt: { gte: daysAgo(now, query.days + 60) } },
      orderBy: { capturedAt: 'asc' },
    });
    const postIdsByCredential = new Map<string, Set<string>>();
    for (const post of allPosts) {
      if (!post.credentialId) continue;
      const set = postIdsByCredential.get(post.credentialId) ?? new Set<string>();
      set.add(post.id);
      postIdsByCredential.set(post.credentialId, set);
    }

    const viewsByChannel = new Map<string, number[]>();
    for (const post of posts) {
      const latest = (post.latest ?? {}) as Record<string, number | null>;
      if (!post.credentialId) continue;
      const list = viewsByChannel.get(post.credentialId) ?? [];
      list.push(latest['views'] ?? 0);
      viewsByChannel.set(post.credentialId, list);
    }

    const rows: ChannelPerformance[] = [];
    for (const credential of credentials) {
      const platform = platformOfCredential(credential.type);
      if (!platform) continue;
      if (query.platform && platform !== query.platform) continue;
      if (query.category && credential.category !== query.category) continue;

      const metadata = (credential.metadata ?? {}) as Record<string, string>;
      const own = posts.filter((post) => post.credentialId === credential.id);
      const totals = own.reduce(
        (sum, post) => {
          const latest = (post.latest ?? {}) as Record<string, number | null>;
          sum.views += latest['views'] ?? 0;
          sum.likes += latest['likes'] ?? 0;
          sum.comments += latest['comments'] ?? 0;
          return sum;
        },
        { views: 0, likes: 0, comments: 0 },
      );

      const mine = readings.filter((reading) => reading.credentialId === credential.id);
      const newestRevenue = [...mine].reverse().find((reading) => reading.monetized !== null) ?? null;
      const withFollowers = mine.filter((reading) => reading.followers !== null);
      const firstFollowers = withFollowers[0]?.followers ?? null;
      const lastFollowers = withFollowers[withFollowers.length - 1]?.followers ?? null;

      const revenue =
        newestRevenue?.estimatedRevenueMicros !== null && newestRevenue?.estimatedRevenueMicros !== undefined
          ? Number(newestRevenue.estimatedRevenueMicros) / 1_000_000
          : null;
      const followers = lastFollowers ?? (metadata['accountFollowers'] ? Number(metadata['accountFollowers']) : null);
      const monetized = newestRevenue?.monetized ?? null;

      rows.push({
        credentialId: credential.id,
        platform,
        // The bare name: `handle` is its own field here, and the row shows it
        // once, underneath — not folded into the label as `label()` does.
        label: metadata['accountName'] ?? credential.name,
        handle: metadata['accountHandle'] ?? null,
        avatarUrl: metadata['accountAvatarUrl'] ?? null,
        url: channelUrl(platform, metadata),
        gatewayAccount: metadata['gatewayAccount'] ?? null,
        category: credential.category,
        enabled: platformEnabled(switches, platform) && accountEnabled(switches, credential.id),
        banReason: credential.bannedAt && !credential.banClearedAt ? credential.banReason : null,
        posts: own.length,
        views: totals.views,
        likes: totals.likes,
        comments: totals.comments,
        medianViews: medianOf(viewsByChannel.get(credential.id) ?? []),
        followers,
        // Two readings or it is not a change. One reading differenced against
        // itself is zero, which reads as "gained nobody" rather than "not known".
        followersGained:
          firstFollowers !== null && lastFollowers !== null && withFollowers.length > 1
            ? lastFollowers - firstFollowers
            : null,
        engagementRate: totals.views > 0 ? (totals.likes + totals.comments) / totals.views : null,
        estimatedRevenue: revenue,
        rpm: revenue !== null && totals.views > 0 ? Math.round((revenue / totals.views) * 1000 * 100) / 100 : null,
        monetized,
        standing: 'even',
        daily: dailySeries({
          now,
          days: query.days,
          readings: snapshots.filter((snapshot) => postIdsByCredential.get(credential.id)?.has(snapshot.postId)),
          baseline: baselines,
          followers: followerReadings.filter((reading) => reading.credentialId === credential.id),
        }),
        goal: goalOf(goalByCredential.get(credential.id), { followers, views: totals.views, revenue, monetized }),
      });
    }

    // The standing is decided last, because it needs every channel on the
    // platform to have been counted first.
    for (const platform of SOCIAL_PLATFORMS) {
      // Only channels with enough posts to judge form the cohort, and it takes
      // two of them to have a comparison at all. On nova the first live read
      // called a channel with 34 views "ahead" — its only peer had no posts,
      // so the median was near zero and the badge was noise. A cohort of one
      // has nothing to be ahead of.
      const cohort = rows.filter((row) => row.platform === platform && row.posts >= MIN_POSTS_TO_JUDGE);
      if (cohort.length < 2) continue;
      const median = medianOf(cohort.map((row) => row.views));
      if (median === null || median <= 0) continue;
      for (const row of cohort) {
        const ratio = row.views / median;
        row.standing = ratio >= WINNER_AT ? 'ahead' : ratio <= LOSER_AT ? 'behind' : 'even';
      }
    }

    return rows.sort((a, b) => a.platform.localeCompare(b.platform) || b.views - a.views);
  }

  /**
   * "Clear performance data": every post leaves the Performance page and every
   * reading behind the charts is deleted — post numbers, followers, earnings.
   *
   * Nothing on any platform is touched. The posts stay as HIDDEN rows, the
   * same tombstone a single "remove from the lab's history" leaves, because a
   * deleted row is one a backfill would re-create on its next pass; a HIDDEN
   * one is never read again. Posts published afterwards appear as usual.
   */
  async clearAll(userId?: string): Promise<{ posts: number; readings: number }> {
    const at = new Date().toISOString().slice(0, 10);
    const [hidden, postReadings, accountReadings] = await this.prisma.client.$transaction([
      this.prisma.client.publishedPost.updateMany({
        where: STILL_UP,
        data: { status: 'HIDDEN', statusNote: `Cleared from Performance on ${at}. It is still on the platform.`, nextStatsAt: null },
      }),
      this.prisma.client.postMetricSnapshot.deleteMany({}),
      this.prisma.client.accountMetricSnapshot.deleteMany({}),
    ]);
    this.logger.warn(`Performance data cleared by ${userId ?? 'unknown'}: ${hidden.count} posts hidden, ${postReadings.count + accountReadings.count} readings deleted`);
    return { posts: hidden.count, readings: postReadings.count + accountReadings.count };
  }

  /**
   * Takes a post off the Performance page, one of two ways.
   *
   * `platform` deletes it from the real account: a delete Job for YouTube and
   * Facebook, so the call goes out through `ctx.http` and its guards, and the
   * worker marks it REMOVED once the platform confirms. Instagram (media
   * deletion is Facebook Login only; this lab is on Instagram Login) and TikTok
   * (no delete in its API) cannot, and say so rather than pretend.
   *
   * `lab` forgets it here only — HIDDEN, frozen, still up on the platform.
   *
   * Either way the row stays, as the tombstone a backfill cannot see past.
   */
  async deletePost(id: string, scope: DeleteScope, userId?: string): Promise<PostDeletion> {
    const post = await this.prisma.client.publishedPost.findUnique({ where: { id } });
    if (!post) throw new NotFoundException(`No post ${id}`);
    const platform = PLATFORMS[post.platform];

    if (scope === 'lab') {
      if (post.status === 'HIDDEN' || post.status === 'REMOVED') throw new ConflictException('That post is already off the page.');
      await this.prisma.client.publishedPost.update({
        where: { id },
        data: { status: 'HIDDEN', statusNote: `Removed from the lab's history. It is still on ${platform.label}.`, nextStatsAt: null },
      });
      return { mode: 'lab', jobId: null, message: `Removed from the lab's history. It is still on ${platform.label}.` };
    }

    if (post.status === 'REMOVED') throw new ConflictException(`That post is already gone from ${platform.label}.`);
    // A post is deleted through the door it went out of: a Studio upload
    // through Studio, an API post through the API.
    const posted = post.credentialId
      ? await this.prisma.client.credential.findUnique({ where: { id: post.credentialId }, select: { type: true } })
      : null;
    const deleteTool = platformRouteFor(posted?.type)?.deleteTool ?? platform.deleteTool;
    if (!deleteTool) {
      throw new BadRequestException(
        `${platform.label}'s API cannot delete a post made through this lab's connection. Delete it in ${platform.deleteByHand}, then remove it from the lab's history.`,
      );
    }
    const account =
      post.credentialId ??
      // A YouTube channel reconnected as a new credential still owns its old
      // videos; the stats refresher reads orphans the same way.
      (post.platform === 'YOUTUBE'
        ? ((await this.prisma.client.credential.findFirst({
            where: { type: platform.credentialType },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          }))?.id ?? null)
        : null);
    if (!account) {
      throw new BadRequestException(
        `The ${platform.label} account this was posted from is no longer connected, so the lab cannot delete it. Delete it on ${platform.label}, then remove it from the lab's history.`,
      );
    }

    const job = await this.jobs.create(
      {
        toolId: deleteTool,
        input: post.platform === 'YOUTUBE' ? { account, videoId: post.externalId } : { account, postId: post.externalId },
        priority: 3,
      },
      userId,
    );
    return {
      mode: 'platform',
      jobId: job.id,
      message: `Deleting it from ${platform.label}. It leaves this page once ${platform.label} confirms.`,
    };
  }

  /**
   * Reads every post now, by making each due immediately. The worker's
   * refresher picks them up on its next pass — within a minute — and writes
   * one stats Job per account, exactly as it would on schedule.
   */
  async refresh(): Promise<{ posts: number }> {
    const result = await this.prisma.client.publishedPost.updateMany({
      // A removed post is never read again; refreshing it would only ask the
      // platform to confirm, again, that it is gone.
      where: { credentialId: { not: null }, ...STILL_UP },
      data: { nextStatsAt: new Date() },
    });
    return { posts: result.count };
  }

  /** The newest snapshot before `at`, per post. */
  private async baselines(at: Date): Promise<Map<string, PostMetricSnapshot>> {
    const rows = await this.prisma.client.postMetricSnapshot.findMany({
      where: { capturedAt: { lt: at } },
      orderBy: { capturedAt: 'desc' },
      distinct: ['postId'],
    });
    return new Map(rows.map((row) => [row.postId, row]));
  }

  /**
   * Drafts a channel's new name, handle, description and picture from the
   * idea its topic now has — two bare Jobs the phone polls, so a suggestion
   * is admitted, paced and recorded like any other generation. Nothing is
   * changed on the platform until the operator applies it.
   */
  async suggestProfile(credentialId: string, userId?: string): Promise<ChannelProfileSuggestion> {
    const { platform, credential } = await this.profileChannel(credentialId);
    const row = await this.prisma.client.labSetting.findUnique({ where: { key: 'ideas' } });
    const topic = resolveLabSettings(row ? [row] : []).ideas.niches.find((entry) => entry.youtubeChannel === credentialId || entry.facebookPage === credentialId);
    const about = [
      `Current name: ${credential.name}`,
      topic ? `What every video is now: ${topic.niche}` : null,
      topic?.direction ? `How the videos are made: ${topic.direction.slice(0, 1200)}` : null,
      topic?.cast ? `The recurring cast: ${topic.cast.slice(0, 800)}` : null,
      topic ? `Language: ${topic.language}` : null,
    ].filter(Boolean).join('\n');
    const youtube = platform === 'YOUTUBE';
    const text = await this.jobs.create(
      {
        toolId: 'antigravity.chat',
        input: {
          system:
            'You name short-video channels. Answer with one JSON object and nothing else: {"name": …, "handle": …, "description": …}. ' +
            'The name is two to four memorable words, at most 30 characters, saying what the channel is. ' +
            'The handle is the name without spaces, 3–30 letters, digits, dots, dashes or underscores. ' +
            `The description is ${youtube ? 'two or three sentences, at most 600 characters' : `one or two sentences, at most ${FACEBOOK_BIO_MAX} characters`}, in the channel's language, saying what a viewer gets and how often. ` +
            'Never name a real studio, brand, person or existing character; no hashtags; no emoji in the name.',
          prompt: about,
        },
        priority: 3,
      },
      userId,
    );
    const subject = topic?.cast?.trim() || topic?.niche || credential.name;
    const picture = await this.jobs.create(
      {
        toolId: 'apiwrapper.image',
        input: {
          provider: 'gemini',
          prompt:
            `A square profile picture for a short-video channel about: ${subject.slice(0, 900)}. ` +
            'One bold central subject filling the middle of the frame, a simple contrasting background, bright and readable when shown as a small circle. ' +
            'No text, no letters, no logo, no border.',
        },
        priority: 3,
      },
      userId,
    );
    return { textJobId: text.id, pictureJobId: picture.id };
  }

  /**
   * Changes a channel's picture and details on the platform: one bare Job of
   * the platform's own profile tool, which reads the result back. A YouTube
   * name or handle is held to YouTube's two changes in 14 days by YouTube
   * itself; a Facebook Page takes a bio, a picture and a cover only.
   */
  async applyProfile(credentialId: string, profile: ChannelProfile, userId?: string): Promise<{ jobId: string; platform: SocialPlatform }> {
    const { platform } = await this.profileChannel(credentialId);
    const file = (id: string | undefined) => (id ? { artifactId: id } : undefined);
    if (platform === 'YOUTUBE') {
      const job = await this.jobs.create(
        {
          toolId: 'apiwrapper.youtube.channel',
          input: {
            account: credentialId,
            operation: 'update',
            name: profile.name,
            handle: profile.handle,
            description: profile.description,
            picture: file(profile.pictureArtifactId),
            banner: file(profile.bannerArtifactId),
          },
          priority: 3,
        },
        userId,
      );
      return { jobId: job.id, platform };
    }
    if (profile.name || profile.handle) {
      throw new BadRequestException("A Facebook Page's name is changed in the Page's own settings — Meta reviews a rename — so the lab sets its bio and pictures only.");
    }
    if (profile.description && profile.description.length > FACEBOOK_BIO_MAX) {
      throw new BadRequestException(`A Facebook Page's bio is at most ${FACEBOOK_BIO_MAX} characters.`);
    }
    const job = await this.jobs.create(
      {
        toolId: 'apiwrapper.facebook.profile',
        input: { account: credentialId, bio: profile.description, picture: file(profile.pictureArtifactId), cover: file(profile.bannerArtifactId) },
        priority: 3,
      },
      userId,
    );
    return { jobId: job.id, platform };
  }

  /**
   * After a profile Job completes: the channel's name in the lab follows the
   * name the platform now has. Only a completed Job of this channel's own
   * profile tool counts, so a failed rename never renames the row.
   */
  async profileSettled(credentialId: string, jobId: string): Promise<{ name: string | null }> {
    const job = await this.prisma.client.job.findUnique({ where: { id: jobId }, select: { toolId: true, status: true, input: true } });
    const input = (job?.input ?? {}) as Record<string, unknown>;
    if (!job || job.toolId !== 'apiwrapper.youtube.channel' || input['account'] !== credentialId) return { name: null };
    if (job.status !== 'COMPLETED') throw new ConflictException(`That change is ${job.status.toLowerCase()}, not done.`);
    const name = typeof input['name'] === 'string' && input['name'].trim() ? input['name'].trim() : null;
    if (name) await this.prisma.client.credential.update({ where: { id: credentialId }, data: { name } });
    return { name };
  }

  private async profileChannel(credentialId: string) {
    const credential = await this.prisma.client.credential.findUnique({ where: { id: credentialId }, select: { id: true, type: true, name: true } });
    if (!credential) throw new NotFoundException(`No channel ${credentialId}`);
    if (credential.type !== 'youtube-studio' && credential.type !== 'facebook-studio') {
      throw new BadRequestException("Only a channel the lab drives through the gateway (Settings → Gateway → Channels) can be edited from here.");
    }
    return { credential, platform: (credential.type === 'youtube-studio' ? 'YOUTUBE' : 'FACEBOOK') as SocialPlatform };
  }
}

function gain(from: number | null | undefined, to: number | null | undefined): number {
  if (to === null || to === undefined) return 0;
  return Math.max(0, to - (from ?? 0));
}

function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 86_400_000);
}

/**
 * A channel's goal plus its own `current` reading, filled in from numbers
 * already computed for this row — never a second query. `monetization`
 * has no single number of its own; `current` stays null and the dashboard
 * reads `monetized` directly for that metric.
 */
export function goalOf(
  goal: GrowthGoal | undefined,
  numbers: { followers: number | null; views: number; revenue: number | null; monetized: boolean | null },
): ChannelPerformance['goal'] {
  if (!goal) return null;
  const current =
    goal.metric === 'subscribers'
      ? numbers.followers
      : goal.metric === 'views'
        ? numbers.views
        : goal.metric === 'revenue'
          ? numbers.revenue
          : null;
  return { metric: goal.metric, target: goal.target, current, byDate: goal.byDate };
}

function label(metadata: Record<string, string>): string | undefined {
  const { accountName, accountHandle } = metadata;
  if (!accountName && !accountHandle) return undefined;
  if (accountName && accountHandle && accountName !== accountHandle) return `${accountName} · ${accountHandle}`;
  return accountHandle ?? accountName;
}

/**
 * A `PostMetricSnapshot` row's numbers, by `POST_METRIC`.
 *
 * Most are real columns; `ctr`, `averageViewPercent` and `shortsViewedRate`
 * are not — they travel in `extra` only (the stats reader's own shape,
 * `tools/gateway/src/social.ts`), same as `ctx.performance`'s reader reads
 * them (`apps/worker/src/performance-reader.ts`).
 */
export function numbersOfSnapshot(snapshot: PostMetricSnapshot): Record<string, number | null> {
  const extra = (snapshot.extra ?? {}) as Record<string, unknown>;
  const fromExtra = (key: string): number | null => (typeof extra[key] === 'number' ? (extra[key] as number) : null);
  return Object.fromEntries(
    POST_METRICS.map((metric) => [
      metric,
      metric === 'ctr' || metric === 'averageViewPercent' || metric === 'shortsViewedRate'
        ? fromExtra(metric)
        : ((snapshot as unknown as Record<string, unknown>)[metric] as number | null),
    ]),
  );
}

export function toDto(post: PublishedPost): PostDto {
  const latest = (post.latest ?? {}) as Record<string, number | string | null>;
  const numbers = Object.fromEntries(
    POST_METRICS.map((metric) => [metric, typeof latest[metric] === 'number' ? (latest[metric] as number) : null]),
  );
  const views = numbers['views'] ?? 0;
  const interactions =
    (numbers['likes'] ?? 0) + (numbers['comments'] ?? 0) + (numbers['shares'] ?? 0) + (numbers['saves'] ?? 0);
  return {
    id: post.id,
    platform: post.platform,
    externalId: post.externalId,
    url: post.url,
    title: post.title,
    kind: post.kind,
    publishedAt: post.publishedAt.toISOString(),
    credentialId: post.credentialId,
    accountLabel: post.accountLabel,
    workflowRunId: post.workflowRunId,
    thumbnailArtifactId: post.thumbnailArtifactId,
    videoArtifactId: post.videoArtifactId,
    thumbnailUrl: typeof latest['thumbnailUrl'] === 'string' ? latest['thumbnailUrl'] : null,
    lastStatsAt: post.lastStatsAt?.toISOString() ?? null,
    status: post.status,
    statusNote: post.statusNote,
    numbers,
    engagementRate: views > 0 ? interactions / views : null,
  };
}

/**
 * The middle value, which is what "typical" means for a channel.
 *
 * A mean would let one video that went wide stand in for a channel that is
 * otherwise flat — and deciding which channel to drop is exactly where that
 * matters. Null for an empty set, rather than zero: "no posts" is not
 * "typically nothing".
 */
export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}
