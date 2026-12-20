import { describe, expect, it, vi } from 'vitest';
import {
  ToolCancelledError,
  ToolPermanentError,
  ToolTransientError,
  type ToolContext,
} from '@homelab/tool-sdk';
import {
  assetsOf,
  pickAsset,
  pollGatewayJob,
  pollVideoJob,
  sleep,
  submitOrResume,
  type GatewayResearchJob,
} from './jobs.js';
import { assetUrl } from './media.js';

process.env['APIWRAPPER_POLL_INTERVAL_MS'] = '1';

const gateway = { baseUrl: 'http://gw:8000', apiKey: '' };

function ctx(
  answers: (() => { status: number; body: unknown })[],
  signal = new AbortController().signal,
  previous: Record<string, unknown> | null = null,
): ToolContext & { saved: Record<string, unknown> | null } {
  let call = 0;
  const context = {
    saved: previous,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    signal,
    reportProgress: vi.fn(async () => undefined),
    checkpoint: {
      previous,
      save: vi.fn(async (state: Record<string, unknown>) => {
        context.saved = state;
      }),
      clear: vi.fn(async () => {
        context.saved = null;
      }),
    },
    http: {
      request: vi.fn(async (url: string) => {
        const answer = (answers[Math.min(call++, answers.length - 1)] ?? (() => {
          throw new Error('no answer');
        }))();
        return {
          status: answer.status,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          url,
          redirects: [],
          durationMs: 1,
          body: Buffer.from(JSON.stringify(answer.body)),
        };
      }),
    },
  };
  return context as unknown as ToolContext & { saved: Record<string, unknown> | null };
}

const ok = (body: unknown) => () => ({ status: 200, body });

describe('submitOrResume', () => {
  const call = { wrapper: 'flow' as const, path: '/v1/video', body: { prompt: 'p' }, label: 'clip' };

  it('submits, and has saved the gateway job id before it returns', async () => {
    const context = ctx([() => ({ status: 202, body: { id: 'gw-1', status: 'queued', account: 'a1' } })]);
    const beforeSubmit = vi.fn(async () => undefined);
    const result = await submitOrResume(context, gateway, { ...call, beforeSubmit });
    expect(result).toMatchObject({ jobId: 'gw-1', account: 'a1', resumed: false });
    expect(beforeSubmit).toHaveBeenCalledTimes(1);
    // Durable before the caller can do anything else: a crash on the next
    // line must still find it.
    expect(context.saved).toMatchObject({ wrapper: 'flow', path: '/v1/video', gatewayJobId: 'gw-1', account: 'a1' });
  });

  it('resumes the job an earlier attempt submitted — no POST, no pacing', async () => {
    const context = ctx(
      [() => { throw new Error('should not submit'); }],
      undefined,
      { wrapper: 'flow', path: '/v1/video', gatewayJobId: 'gw-9', account: 'a2' },
    );
    const beforeSubmit = vi.fn(async () => undefined);
    const result = await submitOrResume(context, gateway, { ...call, beforeSubmit });
    expect(result).toMatchObject({ jobId: 'gw-9', account: 'a2', resumed: true });
    expect(beforeSubmit).not.toHaveBeenCalled();
    expect(context.http.request).not.toHaveBeenCalled();
    expect(context.reportProgress).toHaveBeenCalledWith(expect.any(Number), expect.stringContaining('gw-9'));
  });

  it("pins a live account when the gateway's own choice is signed out, and parks only with none left", async () => {
    // Nova, 2026-09-20: fifteen expired Flow/Gemini profiles beside four
    // live ones; the gateway's unpinned pick was expired and the lab parked
    // every video run on "every account is signed out" without a roster read.
    const signedOut = () => ({ status: 401, body: { code: 'signed_out', detail: 'Gemini session unavailable: UNAUTHENTICATED - cookies have expired' } });
    const limits = ok({ accounts: [{ account: 'live', usable: true }] });
    const context = ctx([signedOut, limits, () => ({ status: 202, body: { id: 'gw-5', status: 'queued', account: 'live' } })]);
    const result = await submitOrResume(context, gateway, call);
    expect(result).toMatchObject({ jobId: 'gw-5', account: 'live' });
    const posts = (context.http.request as ReturnType<typeof vi.fn>).mock.calls.filter(([, init]) => (init as { method?: string }).method === 'POST');
    expect(JSON.parse((posts[1]![1] as { body: string }).body)).toMatchObject({ account: 'live' });

    // No live account on the roster: the code stands, and the job parks.
    const empty = ctx([signedOut, ok({ accounts: [{ account: 'dead', usable: false }] })]);
    await expect(submitOrResume(empty, gateway, call)).rejects.toMatchObject({ code: 'SIGNED_OUT' });
  });

  it('pins the next usable account after a failure, reading the roster', async () => {
    const limits = ok({ accounts: [
      { account: 'benched', usable: false },
      { account: 'a2', usable: true },
      { account: 'a3', usable: true },
    ] });
    const context = ctx(
      [limits, () => ({ status: 202, body: { id: 'gw-2', status: 'queued', account: 'a2' } })],
      undefined,
      { avoidAccounts: ['benched'] },
    );
    const result = await submitOrResume(context, gateway, call);
    expect(result).toMatchObject({ jobId: 'gw-2', resumed: false });
    const posted = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[1];
    expect(JSON.parse(posted[1].body)).toMatchObject({ prompt: 'p', account: 'a2' });
    // Carried forward, so a second failure adds to it rather than starting over.
    expect(context.saved).toMatchObject({ gatewayJobId: 'gw-2', avoidAccounts: ['benched'] });
  });

  it('skips accounts that already failed even when the roster still calls them usable', async () => {
    const limits = ok({ accounts: [{ account: 'a1', usable: true }, { account: 'a2', usable: true }] });
    const context = ctx([limits, () => ({ status: 202, body: { id: 'gw-3', status: 'queued', account: 'a2' } })], undefined, { avoidAccounts: ['a1'] });
    await submitOrResume(context, gateway, call);
    const posted = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[1];
    expect(JSON.parse(posted[1].body)).toMatchObject({ account: 'a2' });
  });

  it('is permanent once every usable account has failed this job', async () => {
    const limits = ok({ accounts: [{ account: 'a1', usable: true }, { account: 'a2', usable: true }] });
    const context = ctx([limits], undefined, { avoidAccounts: ['a1', 'a2'] });
    await expect(submitOrResume(context, gateway, call)).rejects.toBeInstanceOf(ToolPermanentError);
  });

  it('leaves the choice to the gateway when the roster cannot be read', async () => {
    const context = ctx([() => ({ status: 500, body: { detail: 'boom' } }), () => ({ status: 202, body: { id: 'gw-4', status: 'queued', account: 'a1' } })], undefined, { avoidAccounts: ['a1'] });
    const result = await submitOrResume(context, gateway, call);
    expect(result.jobId).toBe('gw-4');
    const posted = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[1];
    expect(JSON.parse(posted[1].body)).not.toHaveProperty('account');
  });

  it('ignores a checkpoint left by a different route', async () => {
    // A job's tool never changes, but the same job may have submitted to a
    // different collection before (a chat node's conversation, say). Only
    // an id for *this* route is worth asking about.
    const context = ctx(
      [() => ({ status: 202, body: { id: 'gw-2', status: 'queued' } })],
      undefined,
      { wrapper: 'gemini', path: '/v1/research', gatewayJobId: 'r-1' },
    );
    const result = await submitOrResume(context, gateway, call);
    expect(result).toMatchObject({ jobId: 'gw-2', resumed: false });
  });
});

describe('the checkpoint across a poll', () => {
  const previous = { wrapper: 'flow', path: '/v1/video', gatewayJobId: 'j' };

  it('is cleared when the gateway has lost the job, so the retry submits fresh', async () => {
    const context = ctx([() => ({ status: 404, body: { detail: 'unknown job' } })], undefined, previous);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toBeInstanceOf(ToolTransientError);
    expect(context.saved).toBeNull();
  });

  it('is cleared when the gateway says the job failed', async () => {
    const context = ctx([ok({ id: 'j', status: 'failed', error: 'no' })], undefined, previous);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toBeInstanceOf(ToolPermanentError);
    expect(context.saved).toBeNull();
  });

  it('keeps the account a job failed on, so the retry goes elsewhere', async () => {
    // Flow's "Failed — unusual activity" tile, or a render the gateway timed
    // out: the account is the problem, so the retry must not land on it again.
    const context = ctx([ok({ id: 'j', status: 'timed_out', account: 'benched', error: 'Flow did not finish the generation in time.' })], undefined, previous);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toMatchObject({ retryAfterMs: 15_000 });
    expect(context.saved).toEqual({ avoidAccounts: ['benched'] });
  });

  it('accumulates the accounts across attempts', async () => {
    const context = ctx([ok({ id: 'j', status: 'failed', account: 'b', error: 'x' })], undefined, { ...previous, avoidAccounts: ['a'] });
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toBeInstanceOf(ToolTransientError);
    expect(context.saved).toEqual({ avoidAccounts: ['a', 'b'] });
  });

  // Captured from nova's run of 2026-09-28 (scene 2 of the first topic video).
  const FLAG = 'Flow failed the generation: warning Failed We noticed some unusual activity. Please visit the Help Center for more information. You have not been charged for this generation. refresh undo delete_forever';

  it('tries a second account quickly after a flag, coded ACCOUNT_FLAGGED', async () => {
    const context = ctx([ok({ id: 'j', status: 'failed', account: 'a', error: FLAG })], undefined, previous);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toMatchObject({ retryAfterMs: 15_000, code: 'ACCOUNT_FLAGGED' });
    expect(context.saved).toEqual({ avoidAccounts: ['a'] });
  });

  it('walks straight on to the next account after a flag, with no cap (operator, 2026-10-31)', async () => {
    const context = ctx([ok({ id: 'j', status: 'failed', account: 'b', error: FLAG })], undefined, { ...previous, avoidAccounts: ['a'] });
    const error = await pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as ToolTransientError).retryAfterMs).toBe(15_000);
    expect(context.saved).toEqual({ avoidAccounts: ['a', 'b'] });
  });

  it('hands a spent account\'s scene to the next one at once — about the account, not the prompt', async () => {
    const credits = "Flow account 'b' cannot pay for a video: Flow account b is out of credits (18 left, 20 needed for a video). Nothing was submitted;";
    const context = ctx([ok({ id: 'j', status: 'failed', account: 'b', error: credits })], undefined, { ...previous, avoidAccounts: ['a'] });
    const error = (await pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }).catch((e: unknown) => e)) as ToolTransientError;
    expect(error.retryAfterMs).toBe(15_000);
    expect(error.code).toBeUndefined();
    expect(context.saved).toEqual({ avoidAccounts: ['a', 'b'] });
  });

  it('does not retry a failure the prompt itself causes', async () => {
    const context = ctx([ok({ id: 'j', status: 'failed', account: 'a', error: 'Flow produced image rather than video for this prompt.' })], undefined, previous);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toBeInstanceOf(ToolPermanentError);
    expect(context.saved).toBeNull();
  });

  // The words Flow rendered on a Sabzi Squad scene, three accounts in a row.
  const REFUSAL =
    "Flow failed the generation: warning Failed I can't generate the video you requested right now due to interests of third-party content providers. Please edit your prompt and try again. You have not been charged for this generation. refresh undo delete_forever";

  it('does not walk the roster on a content refusal — every account answers the same', async () => {
    const context = ctx([ok({ id: 'j', status: 'failed', account: 'profile-2', error: REFUSAL })], undefined, previous);
    const error = await pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error).toMatchObject({ code: 'CONTENT_REFUSED' });
    expect(context.saved).toBeNull();
  });

  it("carries the node's own state through a verdict", async () => {
    const nodeState = { refusal: { forPrompt: 'p', rewrittenPrompt: 'q', rewrites: 1 } };
    const context = ctx([ok({ id: 'j', status: 'failed', account: 'a', error: 'x' })], undefined, { ...previous, nodeState });
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toBeInstanceOf(ToolTransientError);
    expect(context.saved).toEqual({ avoidAccounts: ['a'], nodeState });
  });

  it('is kept when the poll deadline passes — the render may still finish', async () => {
    const context = ctx([ok({ id: 'j', status: 'running' })], undefined, previous);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 1, label: 'clip' }),
    ).rejects.toBeInstanceOf(ToolTransientError);
    expect(context.saved).toEqual(previous);
  });
});

describe('pollVideoJob', () => {
  it('returns the job once it completes', async () => {
    const context = ctx([
      ok({ id: 'j', status: 'queued' }),
      ok({ id: 'j', status: 'running' }),
      ok({ id: 'j', status: 'completed', assets: [{ url: '/files/a.mp4' }] }),
    ]);
    const job = await pollVideoJob(context, gateway, {
      wrapper: 'flow',
      jobId: 'j',
      timeoutMs: 10_000,
      label: 'clip',
    });
    expect(job.status).toBe('completed');
    // Progress is reported on each *change* of status, not on every poll.
    expect(context.reportProgress).toHaveBeenCalledTimes(3);
  });

  it('keeps waiting when a status read fails — the run is still going', async () => {
    // A gateway restarting mid-generation does not undo the generation. Ending
    // the wait here would report a failure for a clip that then completes.
    let call = 0;
    const context = ctx([
      () => {
        call += 1;
        if (call === 1) return { status: 503, body: { detail: 'session reloading' } };
        return { status: 200, body: { id: 'j', status: 'completed', assets: [] } };
      },
    ]);
    const job = await pollVideoJob(context, gateway, {
      wrapper: 'qwen',
      jobId: 'j',
      timeoutMs: 10_000,
      label: 'clip',
    });
    expect(job.status).toBe('completed');
  });

  it('fails with the provider\'s reason when the job fails', async () => {
    const context = ctx([ok({ id: 'j', status: 'failed', error: 'out of quota' })]);
    await expect(
      pollVideoJob(context, gateway, {
        wrapper: 'flow',
        jobId: 'j',
        timeoutMs: 10_000,
        label: 'clip',
      }),
    ).rejects.toThrow(/out of quota/);
  });

  it('treats its own deadline on a live render as transient, not a verdict', async () => {
    // The lab's clock ran out while the gateway still called the job
    // `running`: the render is alive and already paid for, and the checkpoint
    // means the next attempt polls this same job. Failing here is what killed
    // a slow-but-alive Flow render on nova (ADR 0023, amended).
    const context = ctx([ok({ id: 'j', status: 'running' })]);
    const error = await pollVideoJob(context, gateway, {
      wrapper: 'flow',
      jobId: 'j',
      timeoutMs: -1,
      label: 'clip',
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as ToolTransientError).retryAfterMs).toBe(60_000);
    expect((error as Error).message).toMatch(/still rendering on the gateway/);
  });

  it('stops immediately when the job is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const context = ctx([ok({ id: 'j', status: 'running' })], controller.signal);
    await expect(
      pollVideoJob(context, gateway, {
        wrapper: 'flow',
        jobId: 'j',
        timeoutMs: 10_000,
        label: 'clip',
      }),
    ).rejects.toBeInstanceOf(ToolCancelledError);
    // Not one more request for a run nobody is waiting on.
    expect(context.http.request).not.toHaveBeenCalled();
  });
});

describe('sleep', () => {
  it('rejects on abort rather than resolving late', async () => {
    const controller = new AbortController();
    const waiting = sleep(60_000, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(ToolCancelledError);
  });
});

describe('assetsOf', () => {
  it('reads Flow and Qwen assets from the top level', () => {
    expect(assetsOf({ id: 'j', status: 'completed', assets: [{ url: '/files/a.mp4' }] })).toEqual([
      { url: '/files/a.mp4' },
    ]);
  });

  it('reads Gemini assets from inside result, keeping what each one is', () => {
    expect(
      assetsOf({
        id: 'j',
        status: 'completed',
        result: { assets: [{ kind: 'video', url: '/files/g.mp4' }] },
      }),
    ).toEqual([{ url: '/files/g.mp4', kind: 'video' }]);
  });
});

describe('pickAsset', () => {
  const job = {
    id: 'j',
    status: 'completed' as const,
    result: {
      assets: [
        // The order a Gemini job actually returns them in is a dict ordering
        // inside a third-party library. Putting the thumbnail first is the
        // case that used to be stored and reported as the generated video.
        { kind: 'video_thumbnail', url: '/files/g.png' },
        { kind: 'video', url: '/files/g.mp4' },
      ],
    },
  };

  it('takes the asset of the kind asked for, not the first one', () => {
    expect(pickAsset(assetsOf(job), 'video')?.url).toBe('/files/g.mp4');
  });

  it('never returns a thumbnail when anything else is on offer', () => {
    // Even asking for a kind nothing declares: a poster frame is not the
    // generation, and storing one is a success that produced the wrong file.
    expect(pickAsset(assetsOf(job), 'audio')?.url).toBe('/files/g.mp4');
  });

  it('takes the first asset from a provider that declares no kind', () => {
    // Flow and Qwen return exactly the clip and say nothing about it.
    const flow = { id: 'j', status: 'completed' as const, assets: [{ url: '/files/f.mp4' }] };
    expect(pickAsset(assetsOf(flow), 'video')?.url).toBe('/files/f.mp4');
  });

  it('is undefined when the job returned nothing', () => {
    expect(pickAsset([], 'video')).toBeUndefined();
  });
});

describe('assetUrl', () => {
  it('adds the wrapper prefix the gateway leaves off', () => {
    // `/files/x.mp4` is served at `/flow/files/x.mp4`; fetching the reported
    // path verbatim is a 404 from the gateway root.
    expect(assetUrl(gateway, 'flow', '/files/x.mp4')).toBe('http://gw:8000/flow/files/x.mp4');
  });

  it('does not add it twice', () => {
    expect(assetUrl(gateway, 'flow', '/flow/files/x.mp4')).toBe('http://gw:8000/flow/files/x.mp4');
  });

  it('leaves an absolute URL alone', () => {
    expect(assetUrl(gateway, 'qwen', 'https://cdn.example/x.mp4')).toBe('https://cdn.example/x.mp4');
  });
});

describe('pollGatewayJob', () => {
  it('polls whichever collection the caller names', async () => {
    // Video is not the only async thing on this gateway: Flow Music is
    // `/v1/music` and Gemini's deep research is `/v1/research`, and all three
    // have the same status enum and the same terminal set.
    const context = ctx([
      ok({ id: 'r', status: 'running', title: 'A plan' }),
      ok({ id: 'r', status: 'completed', report: '# Report' }),
    ]);
    const job = await pollGatewayJob<GatewayResearchJob>(context, gateway, {
      wrapper: 'gemini',
      path: '/v1/research',
      jobId: 'r',
      timeoutMs: 10_000,
      label: 'Deep research',
    });

    expect(job.report).toBe('# Report');
    const requested = (context.http.request as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0]![0];
    expect(requested).toBe('http://gw:8000/gemini/v1/research/r');
  });

  it('reports the detail a job carries before its result exists', async () => {
    // Gemini fills in the research plan's title minutes before the report, and
    // that title is the only thing worth showing during the wait.
    const context = ctx([
      ok({ id: 'r', status: 'running', title: 'Battery passports' }),
      ok({ id: 'r', status: 'running', title: 'Battery passports' }),
      ok({ id: 'r', status: 'completed', report: 'x' }),
    ]);
    await pollGatewayJob<GatewayResearchJob>(context, gateway, {
      wrapper: 'gemini',
      path: '/v1/research',
      jobId: 'r',
      timeoutMs: 10_000,
      label: 'Deep research',
      describe: (job) => (job as GatewayResearchJob).title ?? null,
    });

    expect(context.reportProgress).toHaveBeenCalledWith(
      30,
      expect.stringMatching(/^Deep research: running — Battery passports \(\d+s\)$/),
    );
    // Unchanged status *and* unchanged detail: no second identical line.
    expect(context.reportProgress).toHaveBeenCalledTimes(2);
  });

  it('uses the caller\'s remediation when the job fails', async () => {
    // A generation that failed and a report that ran out of time have different
    // fixes, and the node is the only place that knows which field to name.
    const context = ctx([ok({ id: 'r', status: 'timed_out', error: 'gave up' })]);
    await expect(
      pollGatewayJob(context, gateway, {
        wrapper: 'gemini',
        path: '/v1/research',
        jobId: 'r',
        timeoutMs: 10_000,
        label: 'Deep research',
        failureRemediation: 'Raise this node\'s research timeout.',
      }),
    ).rejects.toMatchObject({ remediation: "Raise this node's research timeout." });
  });
});

describe('the Flow video queue', () => {
  const queued = (position: number, waiting = "the account's rest between batches") =>
    ok({
      id: 'j',
      status: 'queued',
      account: null,
      queue_position: position,
      estimated_start_at: '2026-09-11T14:05:30+00:00',
      waiting_for: waiting,
    });

  it('does not count time in line against the render budget', async () => {
    // A job waiting out an account's rest is not a slow render. With a render
    // budget of 1 ms the old deadline failed it on the second read.
    const context = ctx([
      queued(2),
      queued(1),
      queued(1),
      ok({ id: 'j', status: 'running', account: 'a1' }),
      ok({ id: 'j', status: 'completed', account: 'a1', assets: [{ url: '/files/a.mp4' }] }),
    ]);
    const job = await pollVideoJob(context, gateway, {
      wrapper: 'flow',
      jobId: 'j',
      timeoutMs: 60_000,
      maxQueueMs: 60_000,
      label: 'clip',
    });
    expect(job.status).toBe('completed');
  });

  it('says where the job stands while it waits', async () => {
    const context = ctx([
      queued(2),
      queued(1, 'an account to finish rendering'),
      ok({ id: 'j', status: 'completed', assets: [{ url: '/files/a.mp4' }] }),
    ]);
    await pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 60_000, maxQueueMs: 60_000, label: 'clip' });
    expect(context.reportProgress).toHaveBeenCalledWith(
      10,
      expect.stringMatching(/^clip: queued — #2, waiting for the account's rest between batches, starts ~14:05 UTC \(\d+s\)$/),
    );
    expect(context.reportProgress).toHaveBeenCalledWith(
      10,
      expect.stringContaining('#1, waiting for an account to finish rendering'),
    );
  });

  it('gives up after the queue budget, keeps the checkpoint, and says what it was waiting for', async () => {
    const previous = { wrapper: 'flow', path: '/v1/video', gatewayJobId: 'j' };
    const context = ctx([queued(3)], undefined, previous);
    const error = await pollVideoJob(context, gateway, {
      wrapper: 'flow',
      jobId: 'j',
      timeoutMs: 60_000,
      maxQueueMs: 1,
      label: 'clip',
    }).catch((cause: unknown) => cause);
    // Only in line: nothing spent, and the place in the queue is worth
    // keeping, so the next attempt resumes rather than submitting again.
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as Error).message).toMatch(/still waiting to start .* rest between batches/);
    expect(context.saved).toEqual(previous);
  });

  it('does not start the render clock while the account browser is still starting', async () => {
    const context = ctx([
      ok({ id: 'j', status: 'running', submitted_at: null }),
      ok({ id: 'j', status: 'running', submitted_at: null }),
      ok({ id: 'j', status: 'completed', submitted_at: new Date().toISOString(), assets: [] }),
    ]);
    const job = await pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 1, maxQueueMs: 60_000, label: 'clip' });
    expect(job.status).toBe('completed');
  });

  it('starts the render clock when the job leaves the queue', async () => {
    const context = ctx([queued(1), ok({ id: 'j', status: 'running' })]);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 1, maxQueueMs: 60_000, label: 'clip' }),
    ).rejects.toThrow(/has not finished within/);
  });

  it('withdraws a render stuck past its deadline so the next attempt submits afresh on another account', async () => {
    const previous = { wrapper: 'flow', path: '/v1/video', gatewayJobId: 'j' };
    const context = ctx([queued(1), ok({ id: 'j', status: 'running', account: 'acct-7' }), ok({})], undefined, previous);
    const error = await pollVideoJob(context, gateway, {
      wrapper: 'flow',
      jobId: 'j',
      timeoutMs: 1,
      maxQueueMs: 60_000,
      abandonsStuckRenders: true,
      label: 'clip',
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as Error).message).toMatch(/treated as stuck/);
    expect(context.saved).toEqual({ avoidAccounts: ['acct-7'] });
  });

  it('resubmits a job the gateway dropped from its queue on shutdown — it never started', async () => {
    const previous = { wrapper: 'flow', path: '/v1/video', gatewayJobId: 'j' };
    const context = ctx(
      [queued(1), ok({ id: 'j', status: 'failed', error: 'The gateway shut down before this job started.' })],
      undefined,
      previous,
    );
    const error = await pollVideoJob(context, gateway, {
      wrapper: 'flow',
      jobId: 'j',
      timeoutMs: 60_000,
      maxQueueMs: 60_000,
      label: 'clip',
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolTransientError);
    // The next attempt must submit, not poll a job the gateway has discarded.
    expect(context.saved).toBeNull();
  });
});

describe('pollGatewayJob, per the guide\'s job pattern (§A4)', () => {
  it('treats a 404 on a known id as the job being lost — transient, so it is resubmitted once', async () => {
    // "Jobs live in the gateway's memory. A gateway restart loses every job,
    // finished or not, and its id then returns 404."
    const context = ctx([
      ok({ id: 'j', status: 'running' }),
      () => ({ status: 404, body: { detail: 'Video job not found' } }),
    ]);
    const error = await pollVideoJob(context, gateway, {
      wrapper: 'flow',
      jobId: 'j',
      timeoutMs: 10_000,
      label: 'clip',
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as Error).message).toMatch(/no longer knows job j/);
    expect((error as ToolTransientError).retryAfterMs).toBeGreaterThan(0);
  });

  it('keeps waiting through a transient read failure, and says so after three', async () => {
    const context = ctx([
      () => ({ status: 503, body: { detail: 'browser restarting', code: 'browser' } }),
      () => ({ status: 503, body: { detail: 'browser restarting', code: 'browser' } }),
      () => ({ status: 502, body: { detail: 'proxy' } }),
      ok({ id: 'j', status: 'completed', assets: [{ url: '/files/a.mp4' }] }),
    ]);
    const job = await pollVideoJob(context, gateway, {
      wrapper: 'flow',
      jobId: 'j',
      timeoutMs: 10_000,
      label: 'clip',
    });
    expect(job.status).toBe('completed');
    const loopWarnings = (context.logger.warn as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([line]) => String(line).startsWith('Could not read gateway job'),
    );
    expect(loopWarnings.map(([line]) => line)).toEqual([
      expect.stringContaining('(1 in a row)'),
      expect.stringContaining('(2 in a row)'),
      expect.stringContaining('(3 in a row)'),
    ]);
    expect(context.reportProgress).toHaveBeenCalledWith(
      expect.any(Number),
      expect.stringContaining('not answering status reads'),
    );
  });

  it('stops waiting when the read fails permanently — a rejected key will not fix itself', async () => {
    const context = ctx([
      ok({ id: 'j', status: 'running' }),
      () => ({ status: 401, body: { detail: 'Invalid API key', code: 'invalid_api_key' } }),
    ]);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toMatchObject({ name: 'ToolPermanentError', message: expect.stringMatching(/API key/) });
  });

  it('stops waiting when every account is signed out — that needs a person', async () => {
    const context = ctx([
      () => ({ status: 401, body: { detail: 'No signed-in Flow account', code: 'signed_out' } }),
    ]);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toMatchObject({ remediation: expect.stringContaining('sign in') });
  });

  it('names the account in the progress line when the job says which one', async () => {
    const context = ctx([
      ok({ id: 'j', status: 'running', account: 'flow-2' }),
      ok({ id: 'j', status: 'completed', account: 'flow-2', assets: [{ url: '/files/a.mp4' }] }),
    ]);
    await pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' });
    expect(context.reportProgress).toHaveBeenCalledWith(30, expect.stringContaining('on flow-2'));
  });

  it('names the account in the failure when the job says which one', async () => {
    const context = ctx([
      ok({ id: 'j', status: 'failed', account: 'flow-2', error: 'daily quota exhausted' }),
    ]);
    await expect(
      pollVideoJob(context, gateway, { wrapper: 'flow', jobId: 'j', timeoutMs: 10_000, label: 'clip' }),
    ).rejects.toThrow(/\(account flow-2\): daily quota exhausted/);
  });
});
