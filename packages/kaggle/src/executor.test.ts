import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, ToolTransientError, type HttpClient } from '@homelab/tool-sdk';
import { executeNotebook, type NotebookAdapter } from './executor.js';

/**
 * The polling loop, tested against a scripted Kaggle rather than a real one.
 *
 * What matters here is the decisions: when to keep waiting, when to give up,
 * what to call permanent, and whether the notebook is always cleaned up. None
 * of that needs a GPU.
 */

const adapter: NotebookAdapter = {
  kind: 'image',
  accelerator: 'NvidiaTeslaT4',
  needsInternet: true,
  keepFile: (name) => name.endsWith('.png'),
  body: () => 'pass',
};

function json(payload: unknown, status = 200) {
  return {
    status,
    statusText: 'OK',
    headers: {},
    url: 'https://www.kaggle.com/api/v1/x',
    redirects: [],
    durationMs: 1,
    body: Buffer.from(JSON.stringify(payload)),
  };
}

/**
 * A Kaggle that walks through `statuses` one poll at a time.
 *
 * It echoes back the run marker from the notebook it was pushed, because that
 * is how the real thing behaves and the loop's hardest decision depends on it:
 * `kernels/status` and `kernels/output` are per *kernel*, not per version, and
 * the lab pushes every run to one stable slug. Set `staleLog` to model the
 * kernel still serving the previous run's result.
 */
function fakeKaggle(options: {
  statuses: string[];
  files?: Array<{ fileName: string; url: string }>;
  log?: string;
  pushStatus?: number;
  /** Polls to serve the previous version's output before this run's appears. */
  stalePolls?: number;
  staleFiles?: Array<{ fileName: string; url: string }>;
}) {
  const calls: string[] = [];
  let poll = 0;
  let outputCalls = 0;
  let marker = '';

  const http: HttpClient = {
    request: vi.fn(async (url: string, init?: { stream?: boolean; body?: string }) => {
      calls.push(url);
      if (url.includes('/kernels/push')) {
        if (options.pushStatus && options.pushStatus >= 400) {
          return json({ message: 'nope' }, options.pushStatus);
        }
        // Whatever the executor stamped into the notebook is what this kernel
        // will eventually print.
        const pushed = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
        marker = /homelab-run-id:[0-9a-f-]+/.exec(pushed.text ?? '')?.[0] ?? '';
        return json({ url: 'https://www.kaggle.com/code/me/homelab-image-x', versionNumber: 7 });
      }
      if (url.includes('/kernels/status')) {
        const status = options.statuses[Math.min(poll, options.statuses.length - 1)];
        poll += 1;
        return json({ status });
      }
      if (url.includes('/kernels/output')) {
        outputCalls += 1;
        if (options.stalePolls && outputCalls <= options.stalePolls) {
          return json({
            files: options.staleFiles ?? [{ fileName: 'stale.png', url: 'https://x/stale.png' }],
            log: 'homelab-run-id:00000000-0000-0000-0000-000000000000\nan earlier run',
          });
        }
        return json({
          files: options.files ?? [],
          log: `${marker}\n${options.log ?? ''}`,
        });
      }
      if (url.includes('/kernels/delete')) return json({});
      if (init?.stream) {
        return {
          ...json({}),
          body: undefined,
          stream: Readable.from([Buffer.from('bytes')]),
        };
      }
      return json({});
    }),
  };

  return { http, calls };
}

function run(http: HttpClient, over: Partial<Parameters<typeof executeNotebook>[0]> = {}) {
  const onFile = vi.fn(async (_f: unknown, body: NodeJS.ReadableStream) => {
    for await (const _chunk of body) {
      /* drain */
    }
  });
  return {
    onFile,
    promise: executeNotebook({
      adapter,
      params: { prompt: 'a cat' },
      credentials: { username: 'me', key: 'k' },
      http,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      signal: new AbortController().signal,
      timeoutMs: 60_000,
      pollIntervalMs: 1,
      reportProgress: vi.fn(async () => undefined),
      onFile,
      ...over,
    }),
  };
}

const onePng = [{ fileName: 'image-01.png', url: 'https://kaggleusercontent.com/a.png' }];

describe('a successful run', () => {
  it('polls until complete, then hands over each kept file', async () => {
    const { http } = fakeKaggle({ statuses: ['queued', 'running', 'complete'], files: onePng });
    const { onFile, promise } = run(http);
    const result = await promise;

    expect(result.filesKept).toBe(1);
    expect(result.jobId).toBe('me/homelab-image');
    expect(onFile).toHaveBeenCalledTimes(1);
  });

  it('pushes to a stable slug, so runs become versions of one kernel', async () => {
    const { http, calls } = fakeKaggle({ statuses: ['complete'], files: onePng });
    await run(http).promise;
    // Nothing is ever deleted: Kaggle's REST API has no working delete, which
    // is exactly why the slug does not vary per run.
    expect(calls.some((url) => url.includes('/kernels/delete'))).toBe(false);
    expect(calls.some((url) => url.includes('/kernels/push'))).toBe(true);
  });

  it('ignores output files the adapter does not want', async () => {
    const { http } = fakeKaggle({
      statuses: ['complete'],
      files: [...onePng, { fileName: '__notebook__.ipynb', url: 'https://x/nb' }],
    });
    const { onFile, promise } = run(http);

    expect((await promise).filesKept).toBe(1);
    expect(onFile).toHaveBeenCalledTimes(1);
  });
});

/**
 * The kernel is reused, so `kernels/status` answers `complete` from the run
 * *before* this one until Kaggle gets round to starting the version just
 * pushed. Taking that at face value is not a slow run or a flaky poll — it
 * downloads the previous run's files and reports them as this run's output.
 * It is what made every image from "Web search to image gen" identical
 * whatever the prompt said, in four seconds, on a node whose real generation
 * takes over a minute.
 */
describe('the previous version of the same kernel', () => {
  it('is not mistaken for this run, even though the status says complete', async () => {
    const { http } = fakeKaggle({
      statuses: ['complete'],
      files: onePng,
      stalePolls: 2,
    });
    const { onFile, promise } = run(http);
    const result = await promise;

    expect(result.filesKept).toBe(1);
    expect(onFile).toHaveBeenCalledTimes(1);
    expect(onFile.mock.calls[0]?.[0]).toMatchObject({ fileName: 'image-01.png' });
  });

  it('times out rather than returning a stale image as this run\'s output', async () => {
    const { http } = fakeKaggle({ statuses: ['complete'], files: onePng, stalePolls: 10_000 });
    const { onFile, promise } = run(http, { timeoutMs: 40 });
    const error = await promise.catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as Error).message).toContain('did not start this run');
    expect(onFile).not.toHaveBeenCalled();
  });
});

describe('every push', () => {
  it('carries a marker unique to the run', async () => {
    const bodies: string[] = [];
    const inner = fakeKaggle({ statuses: ['complete'], files: onePng });
    const http: HttpClient = {
      request: vi.fn(async (url: string, init?: { stream?: boolean; body?: string }) => {
        if (url.includes('/kernels/push')) bodies.push(String(init?.body ?? ''));
        return inner.http.request(url, init);
      }),
    };

    await run(http).promise;
    await run(http).promise;

    const markers = bodies.map((body) => /homelab-run-id:[0-9a-f-]+/.exec(body)?.[0]);
    expect(markers.filter(Boolean)).toHaveLength(2);
    expect(markers[0]).not.toBe(markers[1]);
  });
});

describe('failure', () => {
  it('treats a notebook error as permanent, and attaches the log', async () => {
    const { http } = fakeKaggle({
      statuses: ['running', 'error'],
      log: 'Traceback\nRuntimeError: CUDA out of memory',
    });
    const error = await run(http).promise.catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    // Permanent because the same source and parameters fail identically —
    // retrying would spend GPU quota to see the same traceback.
    expect((error as ToolPermanentError).remediation).toContain('CUDA out of memory');
  });

  it('explains a blocked sandbox instead of surfacing a Python traceback', async () => {
    // Kaggle accepts enableInternet and records it on the kernel, but an
    // unverified account still has no DNS — so the real failure surfaces
    // several frames deep in huggingface_hub, mentioning neither Kaggle nor
    // verification. Confirmed against a real unverified account.
    const { http } = fakeKaggle({
      statuses: ['error'],
      log: 'RuntimeError: Cannot send a request, as the client has been closed.',
    });
    const error = await run(http).promise.catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as Error).message).toContain('could not reach the internet');
    expect((error as ToolPermanentError).remediation).toContain('phone verified');
  });

  it('recognises the name-resolution wording of the same block', async () => {
    const { http } = fakeKaggle({
      statuses: ['error'],
      log: 'URLError <urlopen error [Errno -3] Temporary failure in name resolution>',
    });
    const error = await run(http).promise.catch((caught: unknown) => caught);
    expect((error as Error).message).toContain('could not reach the internet');
  });

  it('fails when the notebook completed but wrote nothing', async () => {
    const { http } = fakeKaggle({ statuses: ['complete'], files: [] });
    const error = await run(http).promise.catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as Error).message).toContain('no output files');
  });

  it('calls a bad key permanent, not retryable', async () => {
    const { http } = fakeKaggle({ statuses: [], pushStatus: 401 });
    const error = await run(http).promise.catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as ToolPermanentError).remediation).toContain('kaggle.json');
  });

  it('calls a Kaggle server error transient, so it is retried', async () => {
    const { http } = fakeKaggle({ statuses: [], pushStatus: 503 });
    const error = await run(http).promise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolTransientError);
  });

  it('times out rather than polling forever', async () => {
    // A short budget rather than a negative one, so the loop actually observes
    // the run in progress before giving up — which is what separates "this is
    // taking too long" from "Kaggle never started it".
    const { http } = fakeKaggle({ statuses: ['running'] });
    const error = await run(http, { timeoutMs: 30 }).promise.catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as Error).message).toContain('did not finish');
  });

  it('keeps waiting when a status poll itself fails', async () => {
    // A flaky status read is not a failed run. This must not be mistaken for
    // the notebook erroring, or a blip would kill a 30-minute video job.
    let call = 0;
    const inner = fakeKaggle({ statuses: ['complete'], files: onePng });
    const http: HttpClient = {
      request: vi.fn(async (url: string, init?: { stream?: boolean }) => {
        if (url.includes('/kernels/status')) {
          call += 1;
          if (call === 1) throw new Error('socket hang up');
        }
        return inner.http.request(url, init);
      }),
    };

    expect((await run(http).promise).filesKept).toBe(1);
  });
});
