import { describe, expect, it, vi } from 'vitest';
import { createFailureNotifier, dashboardUrl, OUTAGE_ALERT_KEY, providerOf, causeKey } from './failure-notifier.js';

function fakeRedis() {
  const keys = new Map<string, string>();
  return {
    keys,
    set: vi.fn(async (key: string, value: string, ..._rest: unknown[]) => {
      if (keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => (keys.delete(key) ? 1 : 0)),
  };
}

function fakePrisma(settings: Record<string, unknown> | null = null) {
  return {
    labSetting: { findMany: vi.fn(async () => (settings ? [{ key: 'notifications', value: settings }] : [])) },
    job: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        toolId: 'apiwrapper.flow.image-to-video',
        input: { prompt: 'Aloo and the samosa' },
        error: "Flow failed: I can't generate the video … third-party content providers.",
        remediation: 'Rephrase the prompt.',
        nodeRun: { nodeId: 'scene4', run: { id: 'run1', workflow: { name: 'Sabzi Squad episode' } } },
      })),
    },
  };
}

function notifierWith(settings: Record<string, unknown> | null = null) {
  const redis = fakeRedis();
  const send = vi.fn(async () => 1);
  const notifier = createFailureNotifier({
    prisma: fakePrisma(settings) as never,
    redis: redis as never,
    push: { send } as never,
  });
  return { notifier, send, redis };
}

describe('failure notifier', () => {
  it('sends a refused prompt, with the prompt, as a push', async () => {
    const { notifier, send } = notifierWith();
    await notifier.jobFailed('j1', 'CONTENT_REFUSED');
    expect(send).toHaveBeenCalledTimes(1);
    const [message] = send.mock.calls[0] as unknown as [{ title: string; body: string }];
    expect(message.title).toBe('Content refused — Sabzi Squad episode · node scene4');
    expect(message.body).toContain('Aloo and the samosa');
  });

  it('reports an ordinary failure once', async () => {
    // Until 2026-09-17 this case sent nothing: every alert covered one cause,
    // and a failure that fit none of them — "Gemini answered without audio" —
    // reached nobody.
    const { notifier, send } = notifierWith();
    await notifier.jobFailed('j1', 'PERMANENT');
    await notifier.jobFailed('j1', 'PERMANENT');
    expect(send).toHaveBeenCalledTimes(1);
    const [message] = send.mock.calls[0] as unknown as [{ title: string }];
    expect(message.title).toMatch(/^Failed — /);
  });

  it('keeps the ordinary-failure alert behind its own toggle', async () => {
    const { notifier, send } = notifierWith({ jobFailures: false });
    await notifier.jobFailed('j1', 'PERMANENT');
    expect(send).not.toHaveBeenCalled();
  });

  it('respects the toggle', async () => {
    const { notifier, send } = notifierWith({ contentRefused: false });
    await notifier.jobFailed('j1', 'CONTENT_REFUSED');
    expect(send).not.toHaveBeenCalled();
  });

  it('sends one "down" per outage however many jobs park, and a "back" only after it', async () => {
    const { notifier, send, redis } = notifierWith();
    await notifier.outageEnded({ resumed: 1, since: null, gateways: [] });
    expect(send).not.toHaveBeenCalled();

    await notifier.jobParked('j1', 'UPSTREAM_DOWN');
    await notifier.jobParked('j2', 'UPSTREAM_DOWN');
    expect(send).toHaveBeenCalledTimes(1);
    expect(redis.keys.has(OUTAGE_ALERT_KEY)).toBe(true);

    await notifier.outageEnded({ resumed: 2, since: new Date(Date.now() - 23 * 60_000), gateways: ['Desktop'] });
    expect(send).toHaveBeenCalledTimes(2);
    const [message] = send.mock.calls[1] as unknown as [{ title: string; body: string }];
    expect(message.title).toBe('AI gateway is back');
    expect(message.body).toContain('2 waiting nodes resumed after 23 min.');
    expect(redis.keys.has(OUTAGE_ALERT_KEY)).toBe(false);
  });

  it('rate-limits a rate-limit alert to one per provider', async () => {
    const { notifier, send } = notifierWith();
    await notifier.jobRetrying('j1', 'RATE_LIMITED');
    await notifier.jobRetrying('j2', 'RATE_LIMITED');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never throws when the phone push fails', async () => {
    const redis = fakeRedis();
    const notifier = createFailureNotifier({
      prisma: fakePrisma() as never,
      redis: redis as never,
      push: {
        send: async () => {
          throw new Error('Expo refused the push');
        },
      } as never,
    });
    await expect(notifier.jobFailed('j1', 'CONTENT_REFUSED')).resolves.toBeUndefined();
  });

  it('never throws with no push sender at all', async () => {
    const redis = fakeRedis();
    const notifier = createFailureNotifier({ prisma: fakePrisma() as never, redis: redis as never });
    await expect(notifier.jobFailed('j1', 'CONTENT_REFUSED')).resolves.toBeUndefined();
  });

  it('names providers and builds dashboard links', () => {
    expect(providerOf('apiwrapper.flow.image-to-video')).toBe('Flow');
    expect(providerOf('idea.generate')).toBe('Idea');
    process.env['API_PUBLIC_URL'] = 'https://lab.example.com/api';
    expect(dashboardUrl('/runs/r1')).toBe('https://lab.example.com/runs/r1');
    delete process.env['API_PUBLIC_URL'];
    expect(dashboardUrl('/runs/r1')).toBeNull();
  });
});

describe('causeKey', () => {
  it('reads the same failure as the same key across jobs, ids and counts', () => {
    expect(causeKey('Job cmu67rodj03vx08mlowqj0a24 failed after 3 attempts')).toBe(
      causeKey('Job cmu5w1lby000009pvqvlj3vo6 failed after 1 attempts'),
    );
  });
  it('tells different failures apart', () => {
    expect(causeKey('YouTube rejected the credential.')).not.toBe(causeKey('Gemini answered without audio.'));
  });
});

describe('a repeated failure', () => {
  it('posts once an hour for one cause, not once per job', async () => {
    const { notifier, send } = notifierWith();
    await notifier.jobFailed('j1', 'PERMANENT');
    await notifier.jobFailed('j2', 'PERMANENT'); // same tool, same error in the fixture
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('policyRisk', () => {
  const post = {
    id: 'post1',
    platform: 'YOUTUBE',
    title: 'Cute puppy',
    url: 'https://youtube.com/watch?v=1',
    status: 'LOCKED',
    credentialId: 'yt_a',
    accountLabel: 'Demo Kitchen',
  };

  it('sends once and reports it sent', async () => {
    const { notifier, send } = notifierWith();
    const sent = await notifier.policyRisk(post);
    expect(sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const [message] = send.mock.calls[0] as unknown as [{ title: string; body: string }];
    expect(message.title).toContain('Demo Kitchen');
    expect(message.body).toContain('Cute puppy');
  });

  it('never re-sends for the same post and status, and says so', async () => {
    const { notifier, send } = notifierWith();
    expect(await notifier.policyRisk(post)).toBe(true);
    expect(await notifier.policyRisk(post)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends again when the same post later reaches a different status', async () => {
    const { notifier, send } = notifierWith();
    await notifier.policyRisk(post);
    await notifier.policyRisk({ ...post, status: 'REMOVED' });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('accountPolicyRisk', () => {
  it('names the account and the pattern, deduped per account', async () => {
    const { notifier, send } = notifierWith();
    const details = { credentialId: 'yt_a', accountLabel: 'Demo Kitchen', platform: 'YOUTUBE', count: 3, windowDays: 14 };
    await notifier.accountPolicyRisk(details);
    await notifier.accountPolicyRisk(details);
    expect(send).toHaveBeenCalledTimes(1);
    const [message] = send.mock.calls[0] as unknown as [{ title: string; body: string }];
    expect(message.title).toContain('Demo Kitchen');
    expect(message.body).toContain('3 posts');
  });
});
