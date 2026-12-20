import { type Prisma, type PrismaClient } from '@homelab/db';
import {
  deletedPostSchema,
  EMPTY_NUMBERS,
  PLATFORMS,
  POST_METRICS,
  postStatsSchema,
  postStatusOf,
  publishedPostSchema,
  type DeletedPostReport,
  type PostMetric,
  type PostNumbers,
  type PostStats,
  type PostStatus,
  type PublishedPostReport,
  type SocialPlatform,
  type ToolSocialConfig,
} from '@homelab/shared';
import { artifactIdOf } from '@homelab/tool-sdk';

/**
 * Turns a social tool's completed output into rows (docs/adr/0024).
 *
 * A publisher reports `published`; a stats reader reports `posts`. The tool
 * cannot reach the database — that is what keeps it a tool — so the worker,
 * which just stored the output, records what it says.
 *
 * **After the job completes, never inside its transaction.** By the time this
 * runs the video is already public. A failure to record it must not turn a
 * successful publish into a failed job, because a failed publisher gets retried
 * and a retry publishes the video twice. So a recording failure is logged on
 * the job as a warning and left to `pnpm social:backfill`, which rebuilds the
 * same rows from `Job.output` and is idempotent.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * When to read a post's numbers next.
 *
 * Fast while they are moving — most of a short's views arrive in its first
 * two days — and slower after, so an account with years of posts does not
 * spend its API allowance re-reading numbers that no longer change.
 */
export function nextStatsAt(publishedAt: Date, now = new Date()): Date {
  const age = now.getTime() - publishedAt.getTime();
  const interval = age < 2 * DAY ? HOUR : age < 14 * DAY ? 6 * HOUR : age < 90 * DAY ? DAY : 7 * DAY;
  return new Date(now.getTime() + interval);
}

export function readPublished(output: unknown): PublishedPostReport | null {
  if (!output || typeof output !== 'object') return null;
  const parsed = publishedPostSchema.safeParse((output as Record<string, unknown>)['published']);
  return parsed.success ? parsed.data : null;
}

export function readDeleted(output: unknown): DeletedPostReport | null {
  if (!output || typeof output !== 'object') return null;
  const parsed = deletedPostSchema.safeParse((output as Record<string, unknown>)['deleted']);
  return parsed.success ? parsed.data : null;
}

/**
 * A deleted post's row: removed, never read again, with a note saying how.
 * The row itself stays — it is what stops a backfill re-creating the post.
 */
export function deletedStanding(report: DeletedPostReport) {
  const platform = PLATFORMS[report.platform].label;
  return {
    status: 'REMOVED' as const,
    statusNote: report.alreadyGone
      ? `Already gone from ${platform} when the lab went to delete it.`
      : `Deleted from ${platform} from the Performance page.`,
    nextStatsAt: null,
  };
}

export function readStats(output: unknown): PostStats[] {
  if (!output || typeof output !== 'object') return [];
  const posts = (output as Record<string, unknown>)['posts'];
  if (!Array.isArray(posts)) return [];
  return posts.flatMap((post) => {
    const parsed = postStatsSchema.safeParse(post);
    return parsed.success ? [parsed.data] : [];
  });
}

/** `account.followers` from a stats output; undefined when the tool did not report the account. */
export function readFollowers(output: unknown): number | null | undefined {
  if (!output || typeof output !== 'object') return undefined;
  const account = (output as Record<string, unknown>)['account'];
  if (!account || typeof account !== 'object') return undefined;
  const value = (account as Record<string, unknown>)['followers'];
  if (value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : undefined;
}

const CHANNEL_STATUSES = ['ok', 'strike', 'terminated'] as const;
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number];

/**
 * `account.channelStatus` from a stats output — the creator dashboard's own
 * strike/termination indicator (`apiwrapper.youtube.stats`'s `operation:
 * channel`, and any Meta equivalent). Undefined when the tool did not read
 * it, which today is every stats call that is not that one operation.
 */
export function readChannelStatus(output: unknown): ChannelStatus | undefined {
  if (!output || typeof output !== 'object') return undefined;
  const account = (output as Record<string, unknown>)['account'];
  if (!account || typeof account !== 'object') return undefined;
  const value = (account as Record<string, unknown>)['channelStatus'];
  return (CHANNEL_STATUSES as readonly string[]).includes(value as string) ? (value as ChannelStatus) : undefined;
}

async function metadataOf(prisma: PrismaClient, credentialId: string): Promise<Record<string, unknown>> {
  const row = await prisma.credential.findUnique({ where: { id: credentialId }, select: { metadata: true } });
  return (row?.metadata as Record<string, unknown> | null) ?? {};
}

/**
 * These three live only in a stats reader's `extra` — there is no top-level
 * `PostStats` field for them, and (unlike every other metric) no
 * `PostMetricSnapshot` column either, since they are fractions (0–1) and the
 * snapshot's other columns are rounded whole numbers. They still travel into
 * `PostMetricSnapshot.extra` verbatim (`recordStats` passes `post.extra`
 * through unchanged) and into `PublishedPost.latest` via `numbers` here.
 */
const EXTRA_ONLY_METRICS = new Set<PostMetric>(['ctr', 'averageViewPercent', 'shortsViewedRate']);

/** The metrics `recordStats` writes as real `PostMetricSnapshot` columns. */
export const SNAPSHOT_COLUMN_METRICS = POST_METRICS.filter((metric) => !EXTRA_ONLY_METRICS.has(metric));

export function postNumbers(post: PostStats): PostNumbers {
  const numbers = { ...EMPTY_NUMBERS };
  const raw = post as unknown as Record<string, unknown>;
  for (const metric of POST_METRICS) {
    if (EXTRA_ONLY_METRICS.has(metric)) {
      const value = post.extra[metric];
      numbers[metric] = typeof value === 'number' ? value : null;
      continue;
    }
    const value = raw[metric];
    numbers[metric] = typeof value === 'number' ? value : null;
  }
  return numbers;
}

/** The input fields a publisher's files arrive in, by convention. */
const VIDEO_FIELDS = ['video', 'media', 'file'];
const THUMBNAIL_FIELDS = ['thumbnail', 'cover', 'poster'];

function firstArtifact(input: Record<string, unknown>, fields: readonly string[]): string | null {
  for (const field of fields) {
    const id = artifactIdOf(input[field]);
    if (id) return id;
  }
  return null;
}

export function publishedRow(
  report: PublishedPostReport,
  context: {
    jobId: string | null;
    workflowRunId: string | null;
    input: Record<string, unknown>;
    accountLabel: string;
    now?: Date;
  },
) {
  const now = context.now ?? new Date();
  const publishedAt = Number.isNaN(Date.parse(report.publishedAt)) ? now : new Date(report.publishedAt);
  return {
    platform: report.platform,
    externalId: report.externalId,
    url: report.url,
    title: report.title.slice(0, 500),
    caption: report.caption.slice(0, 5000),
    kind: report.kind,
    publishedAt,
    credentialId: report.credentialId || null,
    accountLabel: context.accountLabel,
    jobId: context.jobId,
    workflowRunId: context.workflowRunId,
    videoArtifactId: firstArtifact(context.input, VIDEO_FIELDS),
    thumbnailArtifactId: firstArtifact(context.input, THUMBNAIL_FIELDS),
    nextStatsAt: new Date(now.getTime() + HOUR),
  };
}

/**
 * A publisher that asked for one privacy and was given another. YouTube does
 * this to every upload from an API project that has not passed its audit;
 * the node reports `effectivePrivacy` so the row can say so from the start.
 */
export function lockedAtPublish(
  input: Record<string, unknown>,
  output: unknown,
): { status: PostStatus; statusNote: string } | null {
  const asked = input['privacy'];
  const got = (output && typeof output === 'object' ? (output as Record<string, unknown>)['effectivePrivacy'] : null) ?? null;
  if (typeof asked !== 'string' || typeof got !== 'string' || asked === got || got !== 'private') return null;
  return {
    status: 'LOCKED',
    statusNote: `Asked for ${asked}; the platform set ${got}. YouTube locks uploads from an unaudited API project private.`,
  };
}

/** What a stats read says about the post's standing, or null for "still live". */
export function statusFromStats(post: PostStats, current: PostStatus): { status: PostStatus; statusNote: string } | null {
  const reported = postStatusOf(post);
  if (reported !== 'LIVE') {
    return { status: reported, statusNote: String(post.extra['statusNote'] ?? '') };
  }
  // A locked YouTube video that now reads public was released — by the audit
  // passing, or by hand in Studio. Only a real privacy reading clears it.
  if (current === 'LOCKED' && post.extra['privacyStatus'] === 'public') return { status: 'LIVE', statusNote: '' };
  // A post the platform reports again after saying it was gone is back.
  if ((current === 'REMOVED' || current === 'BLOCKED') && post.views !== null) return { status: 'LIVE', statusNote: '' };
  return null;
}

/** "Toon Lab · @toonlab", from what the connect recorded, or the credential's name. */
export async function accountLabelOf(prisma: PrismaClient, credentialId: string | null): Promise<string> {
  if (!credentialId) return '';
  const row = await prisma.credential.findUnique({
    where: { id: credentialId },
    select: { name: true, metadata: true },
  });
  if (!row) return '';
  const metadata = (row.metadata ?? {}) as Record<string, string>;
  const name = metadata['accountName'];
  const handle = metadata['accountHandle'];
  if (name && handle && name !== handle) return `${name} · ${handle}`;
  return handle ?? name ?? row.name;
}

/**
 * Records whatever a completed social tool reported. Returns a line for the
 * job's event trail, or null when the tool is not a social one.
 */
/** A notification just written for a published post — what the phone is told. */
export interface PublishedNotice {
  /** The `Notification` row, so a tapped push opens its detail on the phone. */
  id?: string;
  title: string;
  body: string;
  url: string | null;
  imageUrl: string | null;
}

export async function ingestSocialOutput(
  prisma: PrismaClient,
  social: ToolSocialConfig | null,
  job: { id: string; workflowRunId: string | null; input: unknown; output: unknown },
  /** Told once per post when its notification is written (the worker pushes it to the phone). */
  hooks: { onPublished?: (notice: PublishedNotice) => Promise<void> } = {},
): Promise<string | null> {
  if (!social) return null;
  const input = (job.input && typeof job.input === 'object' ? job.input : {}) as Record<string, unknown>;

  if (social.role === 'publish') {
    const report = readPublished(job.output);
    if (!report) return 'The publisher reported no post, so nothing was recorded for the Performance page.';
    const credentialId = await existingCredential(prisma, report.credentialId);
    const row = publishedRow(
      { ...report, credentialId: credentialId ?? '' },
      {
        jobId: job.id,
        workflowRunId: job.workflowRunId,
        input,
        accountLabel: await accountLabelOf(prisma, credentialId),
      },
    );
    const lock = lockedAtPublish(input, job.output);
    const post = await prisma.publishedPost.upsert({
      where: { platform_externalId: { platform: row.platform, externalId: row.externalId } },
      create: { ...row, ...lock },
      // A re-run that reports the same post (a resumed upload) updates rather
      // than duplicates; the stats history it already has is kept.
      update: { url: row.url, title: row.title, caption: row.caption, jobId: row.jobId, ...lock },
    });
    const notice = await notifyPublished(prisma, { postId: post.id, platform: report.platform, credentialId, title: row.title, url: row.url }).catch(() => null);
    if (notice) await hooks.onPublished?.(notice).catch(() => undefined);
    return `Recorded ${report.platform.toLowerCase()} post ${report.externalId} for the Performance page${
      lock ? ' — locked private by the platform' : ''
    }`;
  }

  if (social.role === 'delete') {
    const report = readDeleted(job.output);
    if (!report) return 'The delete tool reported nothing, so the Performance page was not changed.';
    const { count } = await prisma.publishedPost.updateMany({
      where: { platform: report.platform, externalId: report.externalId },
      data: deletedStanding(report),
    });
    return count > 0
      ? `Marked ${report.platform.toLowerCase()} post ${report.externalId} removed on the Performance page`
      : `Deleted ${report.externalId}; the Performance page had no record of it`;
  }

  const posts = readStats(job.output);
  const credentialId = await existingCredential(prisma, typeof input['account'] === 'string' ? input['account'] : null);
  const recorded = await recordStats(prisma, social.platform, credentialId, posts);

  // The account's own number, for the followers line. One reading per job;
  // the growth series keeps the newest per day.
  const followers = readFollowers(job.output);
  const channelStatus = readChannelStatus(job.output);
  if (credentialId && (followers !== undefined || channelStatus !== undefined)) {
    await prisma.accountMetricSnapshot.create({
      data: { credentialId, platform: social.platform, followers: followers ?? null, channelStatus: channelStatus ?? null },
    });
    if (followers !== null && followers !== undefined) {
      await prisma.credential
        .update({ where: { id: credentialId }, data: { metadata: { ...(await metadataOf(prisma, credentialId)), accountFollowers: String(followers) } } })
        .catch(() => undefined);
    }
    if (channelStatus === 'strike' || channelStatus === 'terminated') {
      // Same re-benchable write policy-guard uses: only when not currently
      // benched, and it starts a fresh cycle (clearing `banClearedAt`) on a
      // re-offending account rather than leaving an old clear in force.
      await prisma.credential
        .updateMany({
          where: { id: credentialId, OR: [{ bannedAt: null }, { banClearedAt: { not: null } }] },
          data: {
            bannedAt: new Date(),
            banReason: channelStatus === 'terminated' ? 'Channel terminated' : 'Channel has a strike',
            banClearedAt: null,
          },
        })
        .catch(() => undefined);
    }
  }
  return `Recorded stats for ${recorded} ${recorded === 1 ? 'post' : 'posts'}${followers ? `, ${followers} followers` : ''}`;
}

/**
 * Writes one snapshot per post and updates each post's latest numbers.
 *
 * A post the lab did not publish — made in the app, or before the lab existed
 * — is recorded too, under the account that was read. The Performance page is
 * about the channel, not only about what this lab made.
 */
export async function recordStats(
  prisma: PrismaClient,
  platform: SocialPlatform,
  credentialId: string | null,
  posts: readonly PostStats[],
  now = new Date(),
): Promise<number> {
  const accountLabel = await accountLabelOf(prisma, credentialId);
  let recorded = 0;

  for (const post of posts) {
    const numbers = postNumbers(post);
    const publishedAt = post.publishedAt && !Number.isNaN(Date.parse(post.publishedAt)) ? new Date(post.publishedAt) : null;
    const latest = {
      ...numbers,
      ...(post.thumbnailUrl ? { thumbnailUrl: post.thumbnailUrl } : {}),
    } as Prisma.InputJsonValue;
    const unavailable = postStatusOf(post) !== 'LIVE';
    // Removed is final: the post is gone from the platform and leaves the
    // Performance page, so it is never asked about again. Blocked is not — an
    // app restriction is lifted — and keeps a weekly look.
    const due = postStatusOf(post) === 'REMOVED'
      ? null
      : unavailable
        ? new Date(now.getTime() + 7 * DAY)
        : nextStatsAt(publishedAt ?? now, now);

    const before = await prisma.publishedPost.findUnique({
      where: { platform_externalId: { platform, externalId: post.externalId } },
      select: { status: true },
    });
    // Removed from the lab's history by the operator: frozen. A "recent" read
    // still sees the post — it is up on the platform — and must not bring it
    // back onto the page it was taken off.
    if (before?.status === 'HIDDEN') continue;
    const standing = statusFromStats(post, before?.status ?? 'LIVE');

    // A post the platform will not report on keeps the last numbers it had —
    // a row of nulls would erase the 1,199 views it earned before it was
    // taken down — and is re-read weekly rather than hourly, or never once removed.
    const existing = await prisma.publishedPost.upsert({
      where: { platform_externalId: { platform, externalId: post.externalId } },
      create: {
        platform,
        externalId: post.externalId,
        url: post.url,
        title: post.title.slice(0, 500),
        kind: post.extra['kind'] === 'POST' ? 'POST' : platform === 'INSTAGRAM' || platform === 'FACEBOOK' ? 'REEL' : 'VIDEO',
        publishedAt: publishedAt ?? now,
        credentialId,
        accountLabel,
        latest,
        lastStatsAt: now,
        nextStatsAt: due,
        ...(standing ?? {}),
      },
      update: {
        ...(unavailable ? {} : { latest }),
        lastStatsAt: now,
        nextStatsAt: due,
        ...(post.url ? { url: post.url } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(standing ?? {}),
      },
      select: { id: true },
    });

    if (unavailable) {
      recorded += 1;
      continue;
    }

    await prisma.postMetricSnapshot.create({
      data: {
        postId: existing.id,
        capturedAt: now,
        ...Object.fromEntries(
          SNAPSHOT_COLUMN_METRICS.map((metric) => {
            const value = numbers[metric];
            const whole = metric !== 'watchTimeSeconds' && metric !== 'avgViewSeconds';
            return [metric, value === null ? null : whole ? Math.round(value) : value];
          }),
        ),
        extra: post.extra as Prisma.InputJsonValue,
      },
    });
    recorded += 1;
  }
  return recorded;
}

/**
 * The operator's notification for a post that went out — the channel's name
 * and picture, the post's title and link (operator, 2026-10-18). Written once
 * per post (`postId` is unique), so a resumed upload that reports the same
 * post again rings nothing; returns null then.
 */
export async function notifyPublished(
  prisma: PrismaClient,
  post: { postId: string; platform: string; credentialId: string | null; title: string | null; url: string | null },
): Promise<PublishedNotice | null> {
  const existing = await prisma.notification.findUnique({ where: { postId: post.postId }, select: { id: true } });
  if (existing) return null;
  const credential = post.credentialId
    ? await prisma.credential.findUnique({ where: { id: post.credentialId }, select: { name: true, metadata: true } })
    : null;
  const metadata = (credential?.metadata ?? {}) as Record<string, string>;
  const channel = metadata['accountName'] ?? metadata['channelTitle'] ?? metadata['pageName'] ?? credential?.name.replace(/^(YouTube|Facebook) · /, '') ?? post.platform;
  const platform = PLATFORMS[post.platform as SocialPlatform]?.label ?? post.platform;
  const notice: PublishedNotice = {
    title: `Posted to ${channel} on ${platform}`,
    body: post.title?.trim() || 'A new video',
    url: post.url,
    imageUrl: metadata['accountAvatarUrl'] ?? null,
  };
  const row = await prisma.notification.create({
    data: { kind: 'published', ...notice, platform: post.platform, credentialId: post.credentialId, postId: post.postId },
    select: { id: true },
  });
  return { ...notice, id: row.id };
}

async function existingCredential(prisma: PrismaClient, id: string | null): Promise<string | null> {
  if (!id) return null;
  const row = await prisma.credential.findUnique({ where: { id }, select: { id: true } });
  return row?.id ?? null;
}
