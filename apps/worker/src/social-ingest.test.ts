import { describe, expect, it, vi } from 'vitest';
import { unavailablePost } from '@homelab/shared';
import {
  ingestSocialOutput,
  notifyPublished,
  lockedAtPublish,
  nextStatsAt,
  postNumbers,
  publishedRow,
  readChannelStatus,
  readFollowers,
  readPublished,
  deletedStanding,
  readDeleted,
  readStats,
  recordStats,
  SNAPSHOT_COLUMN_METRICS,
  statusFromStats,
} from './social-ingest.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('nextStatsAt', () => {
  const now = new Date('2026-09-12T12:00:00Z');
  const at = (ageMs: number) => new Date(now.getTime() - ageMs);

  it('reads a new post hourly, while its numbers are moving fastest', () => {
    expect(nextStatsAt(at(3 * HOUR), now).getTime() - now.getTime()).toBe(HOUR);
  });

  it('slows to six-hourly after two days, daily after two weeks, weekly after three months', () => {
    expect(nextStatsAt(at(3 * DAY), now).getTime() - now.getTime()).toBe(6 * HOUR);
    expect(nextStatsAt(at(20 * DAY), now).getTime() - now.getTime()).toBe(DAY);
    expect(nextStatsAt(at(200 * DAY), now).getTime() - now.getTime()).toBe(7 * DAY);
  });
});

describe('readPublished', () => {
  const published = {
    platform: 'INSTAGRAM',
    credentialId: 'cred_1',
    externalId: '1789',
    url: 'https://instagram.com/reel/x',
    title: 'Cat sketch',
    caption: 'Cat sketch #funny',
    kind: 'REEL',
    publishedAt: '2026-09-12T10:00:00.000Z',
  };

  it('reads the post a publisher reported', () => {
    expect(readPublished({ published, mediaId: '1789' })?.externalId).toBe('1789');
  });

  it('ignores an output that does not carry one, rather than recording nonsense', () => {
    expect(readPublished({ videoId: 'abc' })).toBeNull();
    expect(readPublished({ published: { ...published, platform: 'MYSPACE' } })).toBeNull();
    expect(readPublished(null)).toBeNull();
  });

  it('maps it to a row, taking the files from the input', () => {
    const row = publishedRow(readPublished({ published })!, {
      jobId: 'job_1',
      workflowRunId: 'run_1',
      input: { video: { artifactId: 'art_v' }, thumbnail: 'art_t', account: 'cred_1' },
      accountLabel: 'Toon Lab · @toonlab',
      now: new Date('2026-09-12T10:05:00Z'),
    });
    expect(row).toMatchObject({
      platform: 'INSTAGRAM',
      externalId: '1789',
      videoArtifactId: 'art_v',
      thumbnailArtifactId: 'art_t',
      jobId: 'job_1',
      workflowRunId: 'run_1',
      accountLabel: 'Toon Lab · @toonlab',
    });
    // First read an hour after publishing.
    expect(row.nextStatsAt.toISOString()).toBe('2026-09-12T11:05:00.000Z');
  });
});

describe('readStats', () => {
  const post = {
    externalId: 'v1',
    url: null,
    title: 't',
    publishedAt: null,
    views: 120,
    likes: 9,
    comments: 2,
    shares: null,
    saves: null,
    reach: null,
    impressions: null,
    watchTimeSeconds: 300.5,
    avgViewSeconds: 12.2,
    followersGained: null,
    thumbnailUrl: null,
    extra: {},
  };

  it('keeps the posts that parse and drops the ones that do not', () => {
    expect(readStats({ posts: [post, { externalId: 3 }] })).toHaveLength(1);
    expect(readStats({})).toEqual([]);
  });

  it('keeps an unreported metric null, never zero', () => {
    const numbers = postNumbers(post);
    expect(numbers.views).toBe(120);
    expect(numbers.shares).toBeNull();
  });

  it('reads CTR, retention and shorts-viewed-rate from extra — they have no top-level field', () => {
    const withExtra = { ...post, extra: { ctr: 0.05, averageViewPercent: 0.4, shortsViewedRate: 0.6 } };
    const numbers = postNumbers(withExtra);
    expect(numbers.ctr).toBe(0.05);
    expect(numbers.averageViewPercent).toBe(0.4);
    expect(numbers.shortsViewedRate).toBe(0.6);
  });

  it('never writes the extra-only metrics as PostMetricSnapshot columns', () => {
    expect(SNAPSHOT_COLUMN_METRICS).not.toContain('ctr');
    expect(SNAPSHOT_COLUMN_METRICS).not.toContain('averageViewPercent');
    expect(SNAPSHOT_COLUMN_METRICS).not.toContain('shortsViewedRate');
    expect(SNAPSHOT_COLUMN_METRICS).toContain('views');
  });
});

describe('post standing', () => {
  const live = {
    externalId: 'v1', url: null, title: 't', publishedAt: null, views: 120, likes: 9, comments: 2, shares: null,
    saves: null, reach: null, impressions: null, watchTimeSeconds: null, avgViewSeconds: null, followersGained: null,
    thumbnailUrl: null, extra: {},
  };

  it('marks a publish LOCKED when the platform set a different privacy than was asked', () => {
    expect(lockedAtPublish({ privacy: 'public' }, { effectivePrivacy: 'private' })?.status).toBe('LOCKED');
    expect(lockedAtPublish({ privacy: 'private' }, { effectivePrivacy: 'private' })).toBeNull();
    expect(lockedAtPublish({ privacy: 'public' }, { effectivePrivacy: null })).toBeNull();
    expect(lockedAtPublish({}, {})).toBeNull();
  });

  it('takes REMOVED and BLOCKED from the stats reader, and keeps a live post live', () => {
    expect(statusFromStats(unavailablePost('v1', 'REMOVED', 'gone'), 'LIVE')).toEqual({ status: 'REMOVED', statusNote: 'gone' });
    expect(statusFromStats(unavailablePost('v1', 'BLOCKED', 'blocked'), 'LIVE')?.status).toBe('BLOCKED');
    expect(statusFromStats(live, 'LIVE')).toBeNull();
  });

  it('releases a LOCKED video only on a real public reading, and a removed one when it reports again', () => {
    expect(statusFromStats({ ...live, extra: { privacyStatus: 'public' } }, 'LOCKED')?.status).toBe('LIVE');
    expect(statusFromStats({ ...live, extra: { privacyStatus: 'private' } }, 'LOCKED')).toBeNull();
    expect(statusFromStats(live, 'LOCKED')).toBeNull();
    expect(statusFromStats(live, 'REMOVED')?.status).toBe('LIVE');
  });
});

describe('readFollowers', () => {
  it('reads the account count, keeps an honest null, and ignores an output without one', () => {
    expect(readFollowers({ account: { followers: 1200 } })).toBe(1200);
    expect(readFollowers({ account: { followers: null } })).toBeNull();
    expect(readFollowers({ posts: [] })).toBeUndefined();
  });
});

describe('readChannelStatus', () => {
  it('reads a recognised status off the account', () => {
    expect(readChannelStatus({ account: { channelStatus: 'strike' } })).toBe('strike');
    expect(readChannelStatus({ account: { channelStatus: 'terminated' } })).toBe('terminated');
    expect(readChannelStatus({ account: { channelStatus: 'ok' } })).toBe('ok');
  });

  it('is undefined when the tool never reported one', () => {
    expect(readChannelStatus({ account: { followers: 10 } })).toBeUndefined();
    expect(readChannelStatus({ posts: [] })).toBeUndefined();
    expect(readChannelStatus({ account: { channelStatus: 'banned-for-no-reason' } })).toBeUndefined();
  });
});


describe('ingestSocialOutput — channel status', () => {
  function fakePrisma() {
    return {
      credential: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      publishedPost: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({ id: 'post' })),
      },
      postMetricSnapshot: { create: vi.fn(async () => ({})) },
      accountMetricSnapshot: { create: vi.fn(async () => ({})) },
    };
  }

  it('benches the credential on a strike or termination, and writes the snapshot', async () => {
    const prisma = fakePrisma();
    await ingestSocialOutput(prisma as never, { platform: 'YOUTUBE', role: 'stats' }, {
      id: 'job1',
      workflowRunId: null,
      input: { account: 'yt_a' },
      output: { posts: [], account: { followers: 900, channelStatus: 'terminated' } },
    });

    expect(prisma.accountMetricSnapshot.create).toHaveBeenCalledWith({
      data: { credentialId: 'yt_a', platform: 'YOUTUBE', followers: 900, channelStatus: 'terminated' },
    });
    expect(prisma.credential.updateMany).toHaveBeenCalledWith({
      where: { id: 'yt_a', OR: [{ bannedAt: null }, { banClearedAt: { not: null } }] },
      data: { bannedAt: expect.any(Date), banReason: 'Channel terminated', banClearedAt: null },
    });
  });

  it('does not bench on an ok reading, but still records it', async () => {
    const prisma = fakePrisma();
    await ingestSocialOutput(prisma as never, { platform: 'YOUTUBE', role: 'stats' }, {
      id: 'job1',
      workflowRunId: null,
      input: { account: 'yt_a' },
      output: { posts: [], account: { followers: 900, channelStatus: 'ok' } },
    });

    expect(prisma.accountMetricSnapshot.create).toHaveBeenCalledWith({
      data: { credentialId: 'yt_a', platform: 'YOUTUBE', followers: 900, channelStatus: 'ok' },
    });
    expect(prisma.credential.updateMany).not.toHaveBeenCalled();
  });

  it('writes nothing when the output carries neither followers nor a channel status', async () => {
    const prisma = fakePrisma();
    await ingestSocialOutput(prisma as never, { platform: 'YOUTUBE', role: 'stats' }, {
      id: 'job1',
      workflowRunId: null,
      input: { account: 'yt_a' },
      output: { posts: [] },
    });

    expect(prisma.accountMetricSnapshot.create).not.toHaveBeenCalled();
  });
});

describe('recordStats', () => {
  function fakePrisma() {
    const upserts: Array<{ create: Record<string, unknown>; update: Record<string, unknown> }> = [];
    return {
      upserts,
      client: {
        credential: { findUnique: vi.fn(async () => null) },
        publishedPost: {
          findUnique: vi.fn(async () => ({ status: 'LIVE' })),
          upsert: vi.fn(async (args: { create: Record<string, unknown>; update: Record<string, unknown> }) => {
            upserts.push(args);
            return { id: 'post' };
          }),
        },
        postMetricSnapshot: { create: vi.fn(async () => ({})) },
      },
    };
  }
  const now = new Date('2026-09-14T12:00:00.000Z');

  it('stops reading a removed post, and keeps the numbers it had', async () => {
    const prisma = fakePrisma();
    await recordStats(prisma.client as never, 'YOUTUBE', 'yt', [unavailablePost('gone', 'REMOVED', 'deleted')], now);
    const [upsert] = prisma.upserts;
    expect(upsert?.update['nextStatsAt']).toBeNull();
    expect(upsert?.update['status']).toBe('REMOVED');
    expect(upsert?.update).not.toHaveProperty('latest');
    expect(prisma.client.postMetricSnapshot.create).not.toHaveBeenCalled();
  });

  it('leaves a post the operator hid untouched, even though it is still up', async () => {
    const prisma = fakePrisma();
    prisma.client.publishedPost.findUnique.mockResolvedValueOnce({ status: 'HIDDEN' });
    await recordStats(prisma.client as never, 'YOUTUBE', 'yt', [{ ...unavailablePost('v', 'REMOVED', 'x'), views: 90, extra: {} }], now);
    expect(prisma.upserts).toHaveLength(0);
    expect(prisma.client.postMetricSnapshot.create).not.toHaveBeenCalled();
  });

  it('keeps a weekly look at a blocked post, because a restriction is lifted', async () => {
    const prisma = fakePrisma();
    await recordStats(prisma.client as never, 'INSTAGRAM', 'ig', [unavailablePost('held', 'BLOCKED', 'app restricted')], now);
    expect((prisma.upserts[0]?.update['nextStatsAt'] as Date).getTime() - now.getTime()).toBe(7 * DAY);
  });
});

describe('a deleted post', () => {
  it('reads the report and retires the post, saying how', () => {
    const report = readDeleted({ deleted: { platform: 'FACEBOOK', externalId: 'v-1', alreadyGone: false } });
    expect(report).toEqual({ platform: 'FACEBOOK', externalId: 'v-1', alreadyGone: false });
    expect(deletedStanding(report!)).toEqual({
      status: 'REMOVED',
      statusNote: 'Deleted from Facebook from the Performance page.',
      nextStatsAt: null,
    });
    expect(deletedStanding({ platform: 'YOUTUBE', externalId: 'x', alreadyGone: true }).statusNote).toMatch(/Already gone from YouTube/);
    expect(readDeleted({ posts: [] })).toBeNull();
  });
});

describe('notifyPublished', () => {
  function fakePrisma(existing: boolean) {
    const created: Array<Record<string, unknown>> = [];
    return {
      created,
      client: {
        notification: {
          findUnique: vi.fn(async () => (existing ? { id: 'n1' } : null)),
          create: vi.fn(async (args: { data: Record<string, unknown> }) => {
            created.push(args.data);
            return { id: 'n2' };
          }),
        },
        credential: {
          findUnique: vi.fn(async () => ({
            name: 'YouTube · WildVista',
            metadata: { accountName: 'WildVista', accountAvatarUrl: 'https://yt3.ggpht.com/wv.jpg', channelId: 'UCx' },
          })),
        },
      },
    };
  }
  const post = { postId: 'post-1', platform: 'YOUTUBE', credentialId: 'yt-1', title: 'Four surreal worlds', url: 'https://youtube.com/shorts/abc' };

  it("names the channel, carries its picture, the post's link and its own id (the push opens it)", async () => {
    const prisma = fakePrisma(false);
    const notice = await notifyPublished(prisma.client as never, post);
    expect(notice).toEqual({ id: 'n2', title: 'Posted to WildVista on YouTube', body: 'Four surreal worlds', url: 'https://youtube.com/shorts/abc', imageUrl: 'https://yt3.ggpht.com/wv.jpg' });
    expect(prisma.created[0]).toMatchObject({ kind: 'published', postId: 'post-1', platform: 'YOUTUBE', credentialId: 'yt-1' });
  });

  it('rings once per post: a re-reported post writes nothing', async () => {
    const prisma = fakePrisma(true);
    expect(await notifyPublished(prisma.client as never, post)).toBeNull();
    expect(prisma.client.notification.create).not.toHaveBeenCalled();
  });
});
