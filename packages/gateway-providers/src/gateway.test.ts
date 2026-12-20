import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { callGateway, detailOf, resolveGateway } from './gateway.js';

const gateway = { baseUrl: 'http://gw:8000', apiKey: 'k' };

function deps(status: number, body: unknown) {
  return {
    signal: new AbortController().signal,
    http: {
      request: vi.fn(async (url: string) => ({
        status,
        statusText: '',
        headers: {},
        url,
        redirects: [],
        durationMs: 1,
        body: Buffer.from(JSON.stringify(body)),
      })),
    },
  } as unknown as ToolContext;
}

describe('callGateway', () => {
  it('classifies a rejected key as permanent, naming where to fix it', async () => {
    await expect(
      callGateway(deps(401, { detail: 'Invalid API key' }), gateway, {
        wrapper: 'flow',
        path: '/v1/models',
      }),
    ).rejects.toBeInstanceOf(ToolPermanentError);
  });

  it('classifies a 503 as permanent and repeats the gateway\'s own reason', async () => {
    // The gateway names the provider and the fix; nothing written here would
    // be better than "sign in at labs.google in Firefox".
    await expect(
      callGateway(deps(503, { detail: 'sign in at labs.google in Firefox' }), gateway, {
        wrapper: 'flow',
        path: '/v1/video',
      }),
    ).rejects.toThrow(/sign in at labs.google/);
  });

  it('classifies a 5xx as transient', async () => {
    await expect(
      callGateway(deps(500, { detail: 'boom' }), gateway, { wrapper: 'qwen', path: '/v1/video' }),
    ).rejects.toBeInstanceOf(ToolTransientError);
  });

  it('reports a 422 as the parameters being wrong, not the gateway', async () => {
    await expect(
      callGateway(
        deps(422, { detail: [{ loc: ['body', 'duration'], msg: 'not a valid length' }] }),
        gateway,
        { wrapper: 'flow', path: '/v1/video' },
      ),
    ).rejects.toThrow(/body.duration: not a valid length/);
  });

  it('sends the key as x-api-key, and omits the header when there is none', async () => {
    const withKey = deps(200, {});
    await callGateway(withKey, gateway, { wrapper: 'flow', path: '/v1/models' });
    expect(
      (withKey.http.request as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1].headers,
    ).toMatchObject({ 'x-api-key': 'k' });

    const without = deps(200, {});
    await callGateway(without, { baseUrl: 'http://gw:8000', apiKey: '' }, {
      wrapper: 'flow',
      path: '/v1/models',
    });
    expect(
      (without.http.request as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1].headers,
    ).not.toHaveProperty('x-api-key');
  });
});

describe('a 200 whose body carries an error', () => {
  it('is a late failure on a synchronous generate call', async () => {
    // Behind a proxy that cut at 120 s the music route streams heartbeats and
    // can only fail inside a 200 body.
    await expect(
      callGateway(deps(200, { error: 'Something went wrong' }), gateway, { wrapper: 'gemini', path: '/v1/music' }),
    ).rejects.toMatchObject({ message: expect.stringContaining('Something went wrong') });
  });

  it('is the verdict itself on a job body, and is returned for the poller to read', async () => {
    // `GET /flow/v1/video/{id}` says `status: "failed"` with the reason in
    // `error`. Throwing here made every failed job look like an unreadable
    // poll: the node waited out its whole deadline and never moved to another
    // account (found by jobs.test.ts, which timed out on exactly this).
    const job = { id: 'j', status: 'failed', account: 'a', error: 'Flow did not finish the generation in time.' };
    const result = await callGateway(deps(200, job), gateway, { wrapper: 'flow', path: '/v1/video/j' });
    expect(result).toMatchObject(job);
  });
});

describe('detailOf', () => {
  it('reads FastAPI\'s string and validation-list shapes', () => {
    expect(detailOf(JSON.stringify({ detail: 'nope' }))).toBe('nope');
    expect(detailOf(JSON.stringify({ detail: [{ loc: ['body', 'x'], msg: 'bad' }] }))).toBe(
      'body.x: bad',
    );
  });

  it('falls back to the raw body rather than losing it', () => {
    expect(detailOf('<html>502</html>')).toBe('<html>502</html>');
  });
});

describe('resolveGateway', () => {
  const ctx = (values: Record<string, string>, assigned: string | null = null) =>
    ({
      assignedCredentialId: assigned,
      credentials: { get: vi.fn(async () => values) },
    }) as unknown as ToolContext;

  it('trims a trailing slash so the path join cannot double it', async () => {
    const resolved = await resolveGateway(ctx({ baseUrl: 'http://gw:8000/', apiKey: 'k' }), 'c');
    expect(resolved.baseUrl).toBe('http://gw:8000');
  });

  it('falls back to the account the scheduler assigned', async () => {
    const resolved = await resolveGateway(
      ctx({ baseUrl: 'http://gw:8000', apiKey: '' }, 'pool-1'),
      undefined,
    );
    expect(resolved.apiKey).toBe('');
  });

  it('uses the assigned gateway when the one the node names is gone', async () => {
    // A gateway deleted in Settings is still pinned in every saved graph, and
    // the run used to fail on attempt one over the name. Twice on nova.
    const warn = vi.fn();
    const get = vi.fn(async (id: string) => {
      if (id === 'deleted') throw new Error('Credential "deleted" not found');
      return { baseUrl: 'http://pool:8000', apiKey: 'k' };
    });
    const resolved = await resolveGateway(
      {
        assignedCredentialId: 'pool-1',
        credentials: { get },
        logger: { warn },
      } as unknown as ToolContext,
      'deleted',
    );
    expect(resolved.baseUrl).toBe('http://pool:8000');
    expect(get).toHaveBeenNthCalledWith(2, 'pool-1', 'api-wrapper');
    expect(warn.mock.calls[0]?.[0]).toMatch(/could not be opened/);
  });

  it('reports the original failure when there is no other gateway to use', async () => {
    const get = vi.fn(async () => {
      throw new Error('Credential "deleted" not found');
    });
    await expect(
      resolveGateway(
        { assignedCredentialId: 'deleted', credentials: { get }, logger: { warn: vi.fn() } } as unknown as ToolContext,
        'deleted',
      ),
    ).rejects.toThrow(/not found/);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('refuses a credential with no base URL', async () => {
    await expect(resolveGateway(ctx({ baseUrl: '', apiKey: 'k' }), 'c')).rejects.toThrow(
      /no base URL/,
    );
  });
});

/**
 * A signed-out provider, as its generation route actually reports it.
 *
 * The gateway answers `503` once its own health check has noticed, but a
 * generation route gets to the page first and comes back with Playwright's
 * error — observed live from Flow: a wait for the composer's prompt box that
 * ended on `accounts.google.com/v3/signin/accountchooser`.
 */
describe('a signed-out session behind a 5xx', () => {
  const flowSignedOut =
    'Page.wait_for_selector: Target page, context or browser has been closed\n' +
    'Call log:\n  - waiting for locator("[contenteditable=\\"true\\"]") to be visible\n' +
    '    - waiting for "https://accounts.google.com/v3/signin/accountchooser?client_id=365941595420" navigation to finish...';

  it('is permanent, because only a person can fix it', async () => {
    // A retry spends two more minutes reaching the same login page.
    await expect(
      callGateway(deps(500, { detail: flowSignedOut }), gateway, {
        wrapper: 'flow',
        path: '/v1/video',
        body: {},
      }),
    ).rejects.toBeInstanceOf(ToolPermanentError);
  });

  it('says who has to sign in, and where', async () => {
    await expect(
      callGateway(deps(500, { detail: flowSignedOut }), gateway, {
        wrapper: 'flow',
        path: '/v1/video',
        body: {},
      }),
    ).rejects.toMatchObject({ remediation: expect.stringContaining('flow.google.com') });
  });

  it('leaves an ordinary 500 transient', async () => {
    // Narrow on purpose. Calling a real blip permanent would throw away work a
    // retry would have finished.
    await expect(
      callGateway(deps(500, { detail: 'internal error' }), gateway, {
        wrapper: 'qwen',
        path: '/v1/video',
        body: {},
      }),
    ).rejects.toBeInstanceOf(ToolTransientError);
  });
});
