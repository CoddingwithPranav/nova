import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ApprovalsService } from './approvals.service.js';

/**
 * `resume()`'s delivered-gate branch (ADR: "A review with nothing after it
 * ends the run") is shared by every topic's ordinary terminal review — only
 * a `reel-review` node's `context: { kind: 'reel-approval' }` should ever
 * trigger `IdeasService.automateFromReel`/`discardReelIdea`. The regression
 * this guards against: every other automated topic's phone review running
 * through this exact same code path and accidentally standing up (or
 * discarding) something nobody asked for.
 */
function setup(options: {
  nodeRun?: Partial<{
    id: string;
    status: string;
    output: Record<string, unknown> | null;
    resolvedInput: Record<string, unknown> | null;
  }>;
  inspireJobId?: string | null;
  idea?: { id: string; jobId: string } | null;
  /** The reel run's `character` node's resolved `series`; null for no such node. */
  characterSeries?: string | null;
} = {}) {
  const nodeRun = {
    id: 'nr-1',
    status: 'COMPLETED',
    output: { delivered: true, approvalId: 'appr-1' },
    resolvedInput: { context: { kind: 'reel-approval', sourceUrl: 'https://example.com/reel' } },
    ...options.nodeRun,
  };

  const client = {
    nodeRun: {
      findUnique: vi.fn(async () => nodeRun),
      update: vi.fn(async () => nodeRun),
      findFirst: vi.fn(async ({ where }: { where: { nodeId: string } }) => {
        if (where.nodeId === 'package') return { output: { cast: 'A grey tabby cat' } };
        if (where.nodeId === 'character') {
          return options.characterSeries === null ? null : { resolvedInput: { series: options.characterSeries ?? 'reel-0a1b2c3d-4' } };
        }
        return options.inspireJobId === undefined
          ? { job: { id: 'job-inspire' } }
          : options.inspireJobId === null
            ? { job: null }
            : { job: { id: options.inspireJobId } };
      }),
    },
    contentIdea: {
      findFirst: vi.fn(async () =>
        options.idea === undefined ? { id: 'idea-1', jobId: 'job-inspire' } : options.idea,
      ),
    },
    job: {
      findUnique: vi.fn(async () => null),
    },
  };
  const queue = { advanceWorkflow: vi.fn(async () => undefined) };
  const events = { emit: vi.fn() };
  const ideas = {
    automateFromReel: vi.fn(async () => ({ workflowId: 'wf-new', scheduleIds: ['s1', 's2', 's3'] })),
    discardReelIdea: vi.fn(async () => undefined),
    publishReelVideo: vi.fn(async () => ({ jobIds: ['job-pub'] })),
    repointTopicFromReel: vi.fn(async () => ({ workflowId: 'wf-gelee', dismissed: 3 })),
    findTopic: vi.fn(async () => ({ key: 'gelee', label: 'GeleeMagic', youtubeChannel: 'yt-gelee', facebookPage: 'fb-gelee' })),
  };
  const gateway = {
    createChannel: vi.fn(async () => ({ id: 'cred-new-page' })),
  };

  const service = new ApprovalsService(
    { client } as unknown as PrismaService,
    queue as never,
    events as never,
    ideas as never,
    gateway as never,
  );

  const row = { id: 'appr-1', nodeRunId: 'nr-1', workflowRunId: 'run-1', nodeId: 'reel-review' };
  return { service, row, client, queue, events, ideas, gateway };
}

describe("a delivered gate's decision triggering the reel-import automation", () => {
  it('calls automateFromReel with the channels parsed from the comment, on APPROVED', async () => {
    const { service, row, ideas } = setup();

    await service.resume(row, {
      verdict: 'APPROVED',
      decidedBy: 'operator-1',
      reviewerName: 'Op',
      decidedAt: new Date().toISOString(),
      comment: JSON.stringify({ channels: { youtubeChannel: 'yt-1' } }),
      timedOut: false,
    });

    // The reviewed video is posted to the chosen channel…
    expect(ideas.publishReelVideo).toHaveBeenCalledWith('run-1', { youtubeChannel: 'yt-1' }, 'operator-1');
    // …and the automation reuses the series the run drew its cast under.
    expect(ideas.automateFromReel).toHaveBeenCalledWith('idea-1', { youtubeChannel: 'yt-1' }, 'operator-1', 'reel-0a1b2c3d-4', 'A grey tabby cat');
    expect(ideas.discardReelIdea).not.toHaveBeenCalled();
  });

  it('calls discardReelIdea on REJECTED, regardless of the comment', async () => {
    const { service, row, ideas } = setup();

    await service.resume(row, {
      verdict: 'REJECTED',
      decidedBy: 'operator-1',
      reviewerName: 'Op',
      decidedAt: new Date().toISOString(),
      comment: 'not even JSON',
      timedOut: false,
    });

    // The run is threaded through, so its files, run and workflow go too.
    expect(ideas.discardReelIdea).toHaveBeenCalledWith('idea-1', 'run-1', 'operator-1');
    expect(ideas.automateFromReel).not.toHaveBeenCalled();
    expect(ideas.publishReelVideo).not.toHaveBeenCalled();
  });

  it('treats an unparsable comment as no channels chosen, never throwing', async () => {
    const { service, row, ideas } = setup();

    await expect(
      service.resume(row, {
        verdict: 'APPROVED',
        decidedBy: 'operator-1',
        reviewerName: null,
        decidedAt: new Date().toISOString(),
        comment: 'not json at all',
        timedOut: false,
      }),
    ).resolves.toBeUndefined();

    expect(ideas.automateFromReel).toHaveBeenCalledWith('idea-1', {}, 'operator-1', 'reel-0a1b2c3d-4', 'A grey tabby cat');
  });

  it('treats a missing comment the same way', async () => {
    const { service, row, ideas } = setup();

    await service.resume(row, {
      verdict: 'APPROVED',
      decidedBy: 'operator-1',
      reviewerName: null,
      decidedAt: new Date().toISOString(),
      comment: '',
      timedOut: false,
    });

    expect(ideas.automateFromReel).toHaveBeenCalledWith('idea-1', {}, 'operator-1', 'reel-0a1b2c3d-4', 'A grey tabby cat');
  });

  it('does nothing — most important regression guard — for an ordinary delivered review with no reel-approval context', async () => {
    const { service, row, ideas } = setup({ nodeRun: { resolvedInput: { context: { kind: 'some-other-thing' } } } });

    await service.resume(row, {
      verdict: 'APPROVED',
      decidedBy: 'operator-1',
      reviewerName: null,
      decidedAt: new Date().toISOString(),
      comment: '',
      timedOut: false,
    });

    expect(ideas.automateFromReel).not.toHaveBeenCalled();
    expect(ideas.discardReelIdea).not.toHaveBeenCalled();
  });

  it('does nothing for a delivered review with no context at all — every ordinary topic review', async () => {
    const { service, row, ideas } = setup({ nodeRun: { resolvedInput: { otherField: 'x' } } });

    await service.resume(row, {
      verdict: 'REJECTED',
      decidedBy: 'operator-1',
      reviewerName: null,
      decidedAt: new Date().toISOString(),
      comment: '',
      timedOut: false,
    });

    expect(ideas.automateFromReel).not.toHaveBeenCalled();
    expect(ideas.discardReelIdea).not.toHaveBeenCalled();
  });

  it('does nothing when the run has no inspire node (defensive — should not happen for a real reel-review)', async () => {
    const { service, row, ideas } = setup({ inspireJobId: null });

    await service.resume(row, {
      verdict: 'APPROVED',
      decidedBy: 'operator-1',
      reviewerName: null,
      decidedAt: new Date().toISOString(),
      comment: '',
      timedOut: false,
    });

    expect(ideas.automateFromReel).not.toHaveBeenCalled();
  });

  it('does nothing when no ContentIdea row matches the inspire job (defensive)', async () => {
    const { service, row, ideas } = setup({ idea: null });

    await service.resume(row, {
      verdict: 'APPROVED',
      decidedBy: 'operator-1',
      reviewerName: null,
      decidedAt: new Date().toISOString(),
      comment: '',
      timedOut: false,
    });

    expect(ideas.automateFromReel).not.toHaveBeenCalled();
  });

  it('still returns normally — the decision write already succeeded — when automateFromReel throws', async () => {
    const { service, row, ideas } = setup();
    ideas.automateFromReel.mockRejectedValueOnce(new Error('workflow create exploded'));

    await expect(
      service.resume(row, {
        verdict: 'APPROVED',
        decidedBy: 'operator-1',
        reviewerName: null,
        decidedAt: new Date().toISOString(),
        comment: '',
        timedOut: false,
      }),
    ).resolves.toBeUndefined();
  });

  it('passes no series when the run has no character node, leaving automateFromReel its own fallback', async () => {
    const { service, row, ideas } = setup({ characterSeries: null });
    await service.resume(row, {
      verdict: 'APPROVED',
      decidedBy: 'operator-1',
      reviewerName: null,
      decidedAt: new Date().toISOString(),
      comment: '',
      timedOut: false,
    });
    expect(ideas.automateFromReel).toHaveBeenCalledWith('idea-1', {}, 'operator-1', undefined, 'A grey tabby cat');
  });

  it('still stands up the automation when posting the reviewed video fails', async () => {
    const { service, row, ideas } = setup();
    ideas.publishReelVideo.mockRejectedValueOnce(new Error('automations are paused'));
    await expect(
      service.resume(row, {
        verdict: 'APPROVED',
        decidedBy: 'operator-1',
        reviewerName: null,
        decidedAt: new Date().toISOString(),
        comment: JSON.stringify({ channels: { youtubeChannel: 'yt-1' } }),
        timedOut: false,
      }),
    ).resolves.toBeUndefined();
    expect(ideas.automateFromReel).toHaveBeenCalled();
  });

  it('still returns normally when discardReelIdea throws', async () => {
    const { service, row, ideas } = setup();
    ideas.discardReelIdea.mockRejectedValueOnce(new Error('delete exploded'));

    await expect(
      service.resume(row, {
        verdict: 'REJECTED',
        decidedBy: 'operator-1',
        reviewerName: null,
        decidedAt: new Date().toISOString(),
        comment: '',
        timedOut: false,
      }),
    ).resolves.toBeUndefined();
  });

  it('does not trigger the automation step for a non-delivered (still-waiting) gate', async () => {
    const { service, row, ideas, client } = setup({ nodeRun: { status: 'WAITING', output: null } });
    Object.assign(client.nodeRun, { update: vi.fn(async () => ({})) });

    await service.resume(row, {
      verdict: 'APPROVED',
      decidedBy: 'operator-1',
      reviewerName: null,
      decidedAt: new Date().toISOString(),
      comment: '',
      timedOut: false,
    });

    expect(ideas.automateFromReel).not.toHaveBeenCalled();
    expect(ideas.discardReelIdea).not.toHaveBeenCalled();
    expect(ideas.publishReelVideo).not.toHaveBeenCalled();
  });
});

describe("a reel that changes an existing channel's idea", () => {
  const replacing = { resolvedInput: { context: { kind: 'reel-approval', sourceUrl: 'https://example.com/reel', replaceTopic: { key: 'gelee', label: 'GeleeMagic' } } } };
  const approve = { verdict: 'APPROVED' as const, decidedBy: 'operator-1', reviewerName: 'Op', decidedAt: new Date().toISOString(), comment: '', timedOut: false };

  it('posts to the topic\'s own channels and re-points the topic, standing up nothing new', async () => {
    const { service, row, ideas, gateway } = setup({ nodeRun: replacing });
    await service.resume(row, approve);
    expect(ideas.publishReelVideo).toHaveBeenCalledWith('run-1', { youtubeChannel: 'yt-gelee', facebookPage: 'fb-gelee' }, 'operator-1');
    expect(ideas.repointTopicFromReel).toHaveBeenCalledWith('gelee', 'idea-1', 'operator-1', { seriesKey: 'reel-0a1b2c3d-4', cast: 'A grey tabby cat', sourceUrl: 'https://example.com/reel' });
    expect(ideas.automateFromReel).not.toHaveBeenCalled();
    expect(gateway.createChannel).not.toHaveBeenCalled();
  });

  it('keeps the old idea on a rejection, discarding only the reel\'s run', async () => {
    const { service, row, ideas } = setup({ nodeRun: replacing });
    await service.resume(row, { ...approve, verdict: 'REJECTED' });
    expect(ideas.repointTopicFromReel).not.toHaveBeenCalled();
    expect(ideas.discardReelIdea).toHaveBeenCalled();
  });
});
