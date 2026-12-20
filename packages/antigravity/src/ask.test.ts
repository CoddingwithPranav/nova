import { describe, expect, it, vi } from 'vitest';

/**
 * The transport is stubbed at the class, not with a spy: `askAntigravity`
 * calls `resolveAccount` inside its own module, so a namespace spy never sees
 * it. `chatStub` is what each test swaps.
 */
let chatStub: (request: { model: string }) => Promise<unknown> = async () => {
  throw new Error('no chat stub set');
};
let quotaStub: () => Promise<Record<string, unknown>> = async () => {
  throw new Error('no quota stub set');
};
vi.mock('./gateway.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    AntigravityGateway: class {
      chat(request: { model: string }) {
        return chatStub(request);
      }
      quota() {
        return quotaStub();
      }
    },
  };
});
import { FailureCode, ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { antigravityHttpFailure, askAntigravity, MODEL_FALLBACKS, resolveAccount } from './ask.js';
import { DEFAULT_TEXT_MODEL } from './models.js';

/**
 * The four statuses that were wrong.
 *
 * Every non-ok response used to become one blanket permanent error, so a rate
 * limit failed the job on its first attempt and threw away the wait Google had
 * just asked for. These are the cases that regressed a real run, and they are
 * pure — a `Response` is all it takes.
 */

function response(status: number, headers: Record<string, string> = {}): Response {
  return new Response('upstream said no', { status, headers });
}

describe('antigravityHttpFailure', () => {
  it('treats 429 as transient and honours Retry-After in seconds', () => {
    const error = antigravityHttpFailure(response(429, { 'retry-after': '120' }), 'cred_1', 'body');

    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as ToolTransientError).code).toBe(FailureCode.RATE_LIMITED);
    expect((error as ToolTransientError).retryAfterMs).toBe(120_000);
  });

  it('falls back to a minute when 429 carries no Retry-After', () => {
    const error = antigravityHttpFailure(response(429), 'cred_1', 'body');

    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as ToolTransientError).retryAfterMs).toBe(60_000);
  });

  it('parks on a 5xx, because that is Google’s edge and not this request', () => {
    const error = antigravityHttpFailure(response(503), 'cred_1', 'body');

    expect(error).toBeInstanceOf(ToolTransientError);
    // UPSTREAM_DOWN is a parking code, so an outage spends no attempts.
    expect((error as ToolTransientError).code).toBe(FailureCode.UPSTREAM_DOWN);
  });

  it('keeps a 4xx permanent — that one is the request', () => {
    const error = antigravityHttpFailure(response(400), 'cred_1', 'body');

    expect(error).toBeInstanceOf(ToolPermanentError);
  });
});

describe('resolveAccount', () => {
  const ctx = (assigned: string | null, get: (id: string) => Promise<Record<string, string>>) =>
    ({
      assignedCredentialId: assigned,
      credentials: { get: (id: string) => get(id) },
      logger: { warn: () => {} },
    }) as unknown as ToolContext;

  const tokens = { refreshToken: 'r', accessToken: 'a' };

  it('uses the account the scheduler assigned when the named one is gone', async () => {
    const asked: string[] = [];
    const resolved = await resolveAccount(
      ctx('pool-1', async (id) => {
        asked.push(id);
        if (id === 'disconnected') throw new Error('Credential "disconnected" not found');
        return tokens;
      }),
      'disconnected',
    );

    expect(resolved.accountId).toBe('pool-1');
    expect(asked).toEqual(['disconnected', 'pool-1']);
  });

  it('reports the original failure when the assigned account is the missing one', async () => {
    await expect(
      resolveAccount(
        ctx('gone', async () => {
          throw new Error('Credential "gone" not found');
        }),
        'gone',
      ),
    ).rejects.toThrow(/not found/);
  });
});

describe('a rate limit walks the models, not the accounts', () => {
  const chatCtx = () =>
    ({
      jobId: 'job-1',
      assignedCredentialId: 'acct-1',
      signal: new AbortController().signal,
      credentials: { get: async () => ({ refreshToken: 'r' }) },
      logger: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} },
    }) as unknown as ToolContext;

  /** An SSE body the parser accepts, carrying one text frame. */
  const sse = (text: string) =>
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] })}\n\n`;

  /** Answers 429 for the named models and a real frame for anything else. */
  function stubChat(failFor: readonly string[]) {
    const asked: string[] = [];
    chatStub = async (request: { model: string }) => {
      asked.push(request.model);
      const exhausted = failFor.includes(request.model);
      return {
        response: exhausted
          ? new Response('{"error":{"code":429,"message":"Resource exhausted"}}', {
              status: 429,
              headers: { 'retry-after': '60' },
            })
          : new Response(sse('pong'), { status: 200 }),
        requestedModel: request.model,
        effectiveModel: request.model,
      };
    };
    return asked;
  }

  it('asks the one served model once on a rate limit, and never another account', async () => {
    // The ladder is empty since Antigravity serves Gemini 3.8 Flash alone
    // (2026-10-31): walking to a retired model only spends a refused call.
    const asked = stubChat([DEFAULT_TEXT_MODEL]);
    await expect(askAntigravity(chatCtx(), { prompt: 'ping' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(asked).toEqual([DEFAULT_TEXT_MODEL]);
  });

  it('asks a model saved before the others were retired as the served one', async () => {
    const asked = stubChat([]);
    const result = await askAntigravity(chatCtx(), { prompt: 'ping', model: 'antigravity-claude-sonnet-4-6-thinking' });
    expect(result.text).toBe('pong');
    expect(asked).toEqual([DEFAULT_TEXT_MODEL]);
  });

  it('benches the account until its quota refreshes once every model is spent', async () => {
    stubChat([DEFAULT_TEXT_MODEL, ...MODEL_FALLBACKS]);
    const reset = new Date(Date.now() + 3 * 3600_000).toISOString();
    quotaStub = async () => ({
      summary: {
        groups: [
          { buckets: [{ window: '5h', remainingFraction: 0, resetTime: reset }] },
          { buckets: [{ window: 'weekly', remainingFraction: 0, resetTime: '2099-01-01T00:00:00Z' }] },
        ],
      },
    });
    const failure = (await askAntigravity(chatCtx(), { prompt: 'ping' }).catch((e: unknown) => e)) as ToolTransientError;
    expect(failure.code).toBe(FailureCode.RATE_LIMITED);
    // The Gemini group's reset, not the made-up minute.
    expect(failure.retryAfterMs).toBeGreaterThan(2.9 * 3600_000);
    expect(failure.retryAfterMs).toBeLessThanOrEqual(3 * 3600_000);
  });

  it('keeps the minute when the quota has room — a capacity hiccup, not a spent account', async () => {
    stubChat([DEFAULT_TEXT_MODEL, ...MODEL_FALLBACKS]);
    quotaStub = async () => ({ summary: { groups: [{ buckets: [{ remainingFraction: 0.99, resetTime: '2099-01-01T00:00:00Z' }] }] } });
    const failure = (await askAntigravity(chatCtx(), { prompt: 'ping' }).catch((e: unknown) => e)) as ToolTransientError;
    expect(failure.retryAfterMs).toBe(60_000);
  });

  it('keeps the minute when the quota cannot be read', async () => {
    stubChat([DEFAULT_TEXT_MODEL, ...MODEL_FALLBACKS]);
    quotaStub = async () => {
      throw new Error('quota read failed');
    };
    const failure = (await askAntigravity(chatCtx(), { prompt: 'ping' }).catch((e: unknown) => e)) as ToolTransientError;
    expect(failure.code).toBe(FailureCode.RATE_LIMITED);
    expect(failure.retryAfterMs).toBe(60_000);
  });

  it('never sends a bare alias — Google stopped serving them (nova, 2026-10-06)', async () => {
    const asked = stubChat([]);
    await askAntigravity(chatCtx(), { prompt: 'ping', model: 'gemini-flash' });
    expect(asked).toEqual([DEFAULT_TEXT_MODEL]);
  });

  it('does not take a retired model’s apology as its answer', async () => {
    chatStub = async (request: { model: string }) => ({
      response: new Response(
        sse('Gemini 3.8 Flash is no longer available. Please switch to Gemini 4 in the latest version of Antigravity.'),
        { status: 200 },
      ),
      requestedModel: request.model,
      effectiveModel: request.model,
    });
    await expect(askAntigravity(chatCtx(), { prompt: 'ping' })).rejects.toBeDefined();
  });

  /**
   * A stream the server never closes — the finish frame already answered,
   * but the underlying connection stays open (observed for real against a
   * multimodal answer: the model replied in ~7s and the connection then sat
   * open to the 4-minute budget). `response.text()` waits for the socket to
   * close; it must never be the thing this path waits on.
   */
  function neverClosingSse(text: string): Response {
    const frame = sse(text);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame));
        // Deliberately never closed or further enqueued.
      },
    });
    return new Response(stream, { status: 200 });
  }

  it('returns once the finish frame arrives, without waiting for the stream to close', async () => {
    chatStub = async (request: { model: string }) => ({
      response: neverClosingSse('pong'),
      requestedModel: request.model,
      effectiveModel: request.model,
    });

    const race = await Promise.race([
      askAntigravity(chatCtx(), { prompt: 'ping' }).then(() => 'resolved' as const),
      new Promise<'timed out'>((resolve) => setTimeout(() => resolve('timed out'), 200)),
    ]);

    expect(race).toBe('resolved');
  });
});

describe('the idle budget a generation is given', () => {
  it('is minutes, not the chat-sized default — a long episode thinks before its first token', async () => {
    const { ASK_IDLE_TIMEOUT_MS } = await import('./ask.js');
    // Comfortably above the sixty seconds that failed nova's idea node, and
    // inside `idea.generate`'s own six-minute budget so the tool still wins.
    expect(ASK_IDLE_TIMEOUT_MS).toBeGreaterThan(60_000);
    expect(ASK_IDLE_TIMEOUT_MS).toBeLessThan(6 * 60_000);
  });
});
