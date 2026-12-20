import { describe, expect, it, vi } from 'vitest';
import { pacingFrom, pacingPolicyFrom } from '@homelab/scheduler';
import { accountOf, loadLastPublish, loadPublishHistory, ORDER_RECHECK_MS, pacePublishers, type PacedJob, type RunPublisher } from './publish-pacing.js';

/** Thirty minutes apart, two a day — the numbers the expectations below are written in. */
const PACING_DEFAULTS = { minGapMinutes: 30, maxPerDay: 2 };
/** Off, so the per-account cases below are measured on their own. */
const NO_LAB_GAP = { labGapMinutes: 0 };
const PACING = pacingPolicyFrom({ ...PACING_DEFAULTS, ...NO_LAB_GAP, accounts: {} });
const WINDOW = pacingFrom(PACING_DEFAULTS);

const NOW = new Date('2026-09-14T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

const job = (jobId: string, account: string, platform: PacedJob['platform'] = 'YOUTUBE', workflowRunId: string | null = null): PacedJob => ({
  jobId,
  account,
  platform,
  workflowRunId,
});

describe('pacePublishers', () => {
  it('lets the first post to a quiet account through', () => {
    expect(pacePublishers([job('a', 'fb')], new Map(), NOW, PACING)).toEqual([]);
  });

  it('skips a banned account ahead of every other rule, even when nothing else would hold it', () => {
    const verdicts = pacePublishers([job('a', 'fb')], new Map(), NOW, PACING, null, [], new Set(['fb']));
    expect(verdicts).toEqual([{ kind: 'skip', reason: 'banned', jobId: 'a', account: 'fb', platform: 'YOUTUBE' }]);
  });

  it('leaves an unbanned account unaffected by the banned set', () => {
    expect(pacePublishers([job('a', 'fb')], new Map(), NOW, PACING, null, [], new Set(['other']))).toEqual([]);
  });

  it('holds a post to an account that posted ten minutes ago until its slot', () => {
    const [verdict] = pacePublishers([job('a', 'fb')], new Map([['fb', [minutesAgo(10)]]]), NOW, PACING);
    expect(verdict).toMatchObject({ kind: 'wait', until: new Date('2026-09-14T12:20:00.000Z') });
    expect(verdict?.kind === 'wait' && verdict.reason).toContain('last posted at 2026-09-14 11:50 UTC');
    expect(verdict?.kind === 'wait' && verdict.reason).toContain('next slot 2026-09-14 12:20 UTC');
  });

  it('passes one post per account per tick and defers the rest without a slot', () => {
    const verdicts = pacePublishers([job('a', 'fb'), job('b', 'fb'), job('c', 'ig')], new Map(), NOW, PACING);
    expect(verdicts).toEqual([{ kind: 'wait', jobId: 'b', until: null, reason: expect.stringContaining('goes first') }]);
  });

  it('skips a post to an account at its daily cap, saying when it has room again', () => {
    // Two posts in the day on the default cap of two: this run does not post to it.
    const verdicts = pacePublishers([job('a', 'yt')], new Map([['yt', [minutesAgo(600), minutesAgo(120)]]]), NOW, PACING);
    expect(verdicts).toEqual([
      { kind: 'skip', reason: 'daily-limit', jobId: 'a', account: 'yt', platform: 'YOUTUBE', used: 2, cap: 2, resetsAt: new Date('2026-09-15T02:00:00.000Z') },
    ]);
  });

  it('measures each account against its own cap', () => {
    // A two-day-old Instagram account set to one a day; YouTube on the default two.
    const policy = pacingPolicyFrom({ ...PACING_DEFAULTS, ...NO_LAB_GAP, accounts: { ig: { maxPerDay: 1 } } });
    const verdicts = pacePublishers(
      [job('a', 'ig', 'INSTAGRAM'), job('b', 'yt')],
      new Map([
        ['ig', [minutesAgo(120)]],
        ['yt', [minutesAgo(120)]],
      ]),
      NOW,
      policy,
    );
    expect(verdicts).toEqual([expect.objectContaining({ kind: 'skip', jobId: 'a', cap: 1, resetsAt: new Date('2026-09-15T10:00:00.000Z') })]);
  });

  it('holds a free account behind the lab-wide gap after another account posted', () => {
    // YouTube posted four minutes ago; Instagram has never posted, but no two
    // posts in the lab may be closer than ten minutes.
    const policy = pacingPolicyFrom({ ...PACING_DEFAULTS, labGapMinutes: 10, accounts: {} });
    const verdicts = pacePublishers([job('a', 'ig', 'INSTAGRAM')], new Map([['yt', [minutesAgo(4)]]]), NOW, policy, minutesAgo(4));
    expect(verdicts).toEqual([
      { kind: 'wait', jobId: 'a', until: new Date('2026-09-14T12:06:00.000Z'), reason: expect.stringContaining('10 min between posts') },
    ]);
  });

  it('lets only one post in the whole lab through per tick when the lab-wide gap is on', () => {
    const policy = pacingPolicyFrom({ ...PACING_DEFAULTS, labGapMinutes: 10, accounts: {} });
    const verdicts = pacePublishers([job('a', 'yt'), job('b', 'ig', 'INSTAGRAM')], new Map(), NOW, policy);
    expect(verdicts).toEqual([{ kind: 'wait', jobId: 'b', until: null, reason: expect.stringContaining("another account's post goes first") }]);
  });

  it('keeps accounts independent', () => {
    const verdicts = pacePublishers([job('a', 'fb'), job('b', 'ig')], new Map([['fb', [minutesAgo(5)]]]), NOW, PACING);
    expect(verdicts.map((verdict) => verdict.jobId)).toEqual(['a']);
  });

  describe('the order in Settings → Publishing', () => {
    const policy = pacingPolicyFrom({ ...PACING_DEFAULTS, labGapMinutes: 10, accounts: {} });
    const run = [
      job('yt', 'yt-acct', 'YOUTUBE', 'run1'),
      job('fb', 'fb-acct', 'FACEBOOK', 'run1'),
      job('ig', 'ig-acct', 'INSTAGRAM', 'run1'),
      job('tt', 'tt-acct', 'TIKTOK', 'run1'),
    ];
    const pending = (...ids: string[]): RunPublisher[] =>
      run.map((entry) => ({ jobId: entry.jobId, workflowRunId: 'run1', platform: entry.platform, pending: ids.includes(entry.jobId) }));

    it('lets YouTube go first and makes each later platform wait for the one before it', () => {
      const verdicts = pacePublishers([...run].reverse(), new Map(), NOW, policy, null, pending('yt', 'fb', 'ig', 'tt'));
      expect(verdicts.map((verdict) => verdict.jobId).sort()).toEqual(['fb', 'ig', 'tt']);
      const fb = verdicts.find((verdict) => verdict.jobId === 'fb');
      expect(fb).toMatchObject({ kind: 'wait', until: new Date(NOW.getTime() + ORDER_RECHECK_MS), reason: 'Waiting: YouTube posts first (order in Settings → Publishing)' });
      expect(verdicts.find((verdict) => verdict.jobId === 'tt')).toMatchObject({ reason: expect.stringContaining('Instagram posts first') });
    });

    it('sends Facebook ten minutes after YouTube posted', () => {
      const verdicts = pacePublishers(run.slice(1), new Map([['yt-acct', [minutesAgo(3)]]]), NOW, policy, minutesAgo(3), pending('fb', 'ig', 'tt'));
      expect(verdicts.find((verdict) => verdict.jobId === 'fb')).toMatchObject({ kind: 'wait', until: new Date('2026-09-14T12:07:00.000Z') });
    });

    it('moves on once a capped platform was skipped', () => {
      // YouTube's job was skipped — no longer pending — so Facebook is next.
      const verdicts = pacePublishers(run.slice(1), new Map(), NOW, policy, null, pending('fb', 'ig', 'tt'));
      expect(verdicts.find((verdict) => verdict.jobId === 'fb')).toBeUndefined();
    });

    it('follows the order the operator set', () => {
      const custom = pacingPolicyFrom({ ...PACING_DEFAULTS, labGapMinutes: 10, order: ['TIKTOK', 'YOUTUBE'], accounts: {} });
      expect(custom.order).toEqual(['TIKTOK', 'YOUTUBE', 'FACEBOOK', 'INSTAGRAM']);
      const verdicts = pacePublishers(run, new Map(), NOW, custom, null, pending('yt', 'fb', 'ig', 'tt'));
      expect(verdicts.find((verdict) => verdict.jobId === 'yt')).toMatchObject({ reason: expect.stringContaining('TikTok posts first') });
      expect(verdicts.find((verdict) => verdict.jobId === 'tt')).toBeUndefined();
    });

    it('does not hold the next platform behind one parked on a sign-in', () => {
      // LittHam's YouTube upload waited hours on a Google "verify it's you",
      // and its Facebook post waited behind it the whole time (nova, 2026-10-20).
      const parked = pending('yt', 'fb').map((entry) => (entry.jobId === 'yt' ? { ...entry, parked: true } : entry));
      const verdicts = pacePublishers([run[1]!], new Map(), NOW, policy, null, parked);
      expect(verdicts.find((verdict) => verdict.jobId === 'fb')).toBeUndefined();
    });

    it('does not order publishers of different runs against each other', () => {
      const other = job('fb2', 'fb-acct', 'FACEBOOK', 'run2');
      const verdicts = pacePublishers([other], new Map(), NOW, policy, null, pending('yt'));
      expect(verdicts).toEqual([]);
    });
  });
});

describe('loadPublishHistory', () => {
  it('reads recorded posts, and counts in-flight or unrecorded publishers once', async () => {
    const prisma = {
      publishedPost: {
        findMany: vi.fn(async () => [
          { credentialId: 'fb', publishedAt: minutesAgo(100), jobId: 'done' },
          { credentialId: 'ig', publishedAt: minutesAgo(50), jobId: null },
        ]),
      },
      job: {
        findMany: vi.fn(async () => [
          // Recorded already — not counted twice.
          { id: 'done', input: { account: 'fb' }, startedAt: minutesAgo(101), finishedAt: minutesAgo(100) },
          // Uploading now.
          { id: 'live', input: { account: 'fb' }, startedAt: minutesAgo(2), finishedAt: null },
          // Another account, not asked about.
          { id: 'other', input: { account: 'tt' }, startedAt: minutesAgo(3), finishedAt: null },
        ]),
      },
    };
    const history = await loadPublishHistory(prisma as never, ['fb', 'ig'], ['facebook.publish'], NOW, WINDOW);
    expect(history.get('fb')).toEqual([minutesAgo(100), minutesAgo(2)]);
    expect(history.get('ig')).toEqual([minutesAgo(50)]);
    expect(history.has('tt')).toBe(false);
  });

  it('asks nothing when no publisher is waiting', async () => {
    const prisma = { publishedPost: { findMany: vi.fn() }, job: { findMany: vi.fn() } };
    await loadPublishHistory(prisma as never, [], ['facebook.publish'], NOW, WINDOW);
    expect(prisma.publishedPost.findMany).not.toHaveBeenCalled();
  });
});

describe('accountOf', () => {
  it('reads the account a publisher posts as', () => {
    expect(accountOf({ account: 'cred_1', caption: 'x' })).toBe('cred_1');
    expect(accountOf({ caption: 'x' })).toBeNull();
    expect(accountOf(null)).toBeNull();
  });
});

describe('pacePublishers — switched off', () => {
  const withSwitches = (switches: { enabled?: Record<string, boolean>; accounts?: Record<string, boolean> }) =>
    pacingPolicyFrom({ ...PACING_DEFAULTS, ...NO_LAB_GAP, accounts: {} }, {
      enabled: switches.enabled ?? {},
      accounts: switches.accounts ?? {},
    });

  it('skips a post whose platform is switched off, and says it was the platform', () => {
    const policy = withSwitches({ enabled: { YOUTUBE: false } });
    expect(pacePublishers([job('a', 'yt')], new Map(), NOW, policy)).toEqual([
      { kind: 'skip', reason: 'switched-off', jobId: 'a', account: 'yt', platform: 'YOUTUBE', wholePlatform: true },
    ]);
  });

  it('skips a post whose channel is switched off, and says it was the channel', () => {
    const policy = withSwitches({ accounts: { yt: false } });
    expect(pacePublishers([job('a', 'yt')], new Map(), NOW, policy)).toEqual([
      { kind: 'skip', reason: 'switched-off', jobId: 'a', account: 'yt', platform: 'YOUTUBE', wholePlatform: false },
    ]);
  });

  it('leaves every other channel on that platform alone', () => {
    const policy = withSwitches({ accounts: { yt: false } });
    expect(pacePublishers([job('a', 'yt'), job('b', 'yt2')], new Map(), NOW, policy)).toEqual([
      { kind: 'skip', reason: 'switched-off', jobId: 'a', account: 'yt', platform: 'YOUTUBE', wholePlatform: false },
    ]);
  });

  it('skips ahead of the daily cap: an account at its cap AND switched off reads as switched off', () => {
    // The cap would clear by itself; the switch will not. The operator needs
    // to be told the reason that still needs them.
    const policy = withSwitches({ accounts: { yt: false } });
    const verdicts = pacePublishers([job('a', 'yt')], new Map([['yt', [minutesAgo(600), minutesAgo(120)]]]), NOW, policy);
    expect(verdicts).toEqual([
      { kind: 'skip', reason: 'switched-off', jobId: 'a', account: 'yt', platform: 'YOUTUBE', wholePlatform: false },
    ]);
  });

  it('skips ahead of the run order, rather than waiting its turn', () => {
    // TikTok is switched off and YouTube posts first. The old order rule
    // would have held it; there is nothing to hold it for.
    const policy = withSwitches({ enabled: { TIKTOK: false } });
    const siblings: RunPublisher[] = [
      { jobId: 'y', workflowRunId: 'run-1', platform: 'YOUTUBE', pending: true },
    ];
    const verdicts = pacePublishers([job('a', 'tt', 'TIKTOK', 'run-1')], new Map(), NOW, policy, null, siblings);
    expect(verdicts).toEqual([
      { kind: 'skip', reason: 'switched-off', jobId: 'a', account: 'tt', platform: 'TIKTOK', wholePlatform: true },
    ]);
  });

  it('passes everything when nothing is switched off', () => {
    expect(pacePublishers([job('a', 'yt'), job('b', 'ig', 'INSTAGRAM')], new Map(), NOW, withSwitches({}))).toEqual([]);
  });
});

describe('loadLastPublish', () => {
  it('counts a post still in flight from when it started, not from now', async () => {
    const now = new Date('2026-10-19T02:30:00Z');
    const started = new Date('2026-10-19T00:17:00Z');
    const prisma = {
      publishedPost: { findFirst: async () => ({ publishedAt: new Date('2026-10-19T00:08:00Z') }) },
      job: { findMany: async () => [{ status: 'RUNNING', startedAt: started, finishedAt: null }] },
    };
    const last = await loadLastPublish(prisma as never, ['apiwrapper.youtube.upload'], now, 86_400_000);
    expect(last).toEqual(started);
  });
});
