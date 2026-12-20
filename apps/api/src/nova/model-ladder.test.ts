import { describe, expect, it, vi } from 'vitest';
import { antigravityHttpFailure, DEFAULT_TEXT_MODEL, MODEL_FALLBACKS } from '@homelab/antigravity';
import { errorCodeOf, FailureCode } from '@homelab/tool-sdk';
import { NovaService } from './nova.service.js';

/**
 * A rate limit is about the model before it is about the account.
 *
 * Found on nova the day this was written, on the first real turn Nova ever
 * took: `gemini-flash` answered "Resource has been exhausted" while the same
 * account served `claude-sonnet-4-6` instantly and every quota bucket read
 * 100%. Every other text node in the lab survives that, because
 * `askAntigravity` walks `MODEL_FALLBACKS` — but that path sends no tools, so
 * Nova goes through `gateway.chat()` and had no ladder of its own.
 *
 * Since 2026-10-31 the ladder is empty — Antigravity serves Gemini 3.8 Flash
 * alone — so these hold the shape that remains: one model, asked once.
 */

function sse(text: string): Response {
  return new Response(
    `data: {"candidates":[{"content":{"parts":[{"text":${JSON.stringify(text)}}]},"finishReason":"STOP"}]}\n\n`,
    { status: 200 },
  );
}

function exhausted(): Response {
  return new Response(
    JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).' } }),
    { status: 429 },
  );
}

/** A Nova service whose gateway answers a scripted response per attempt. */
function service(responses: Response[]) {
  const asked: string[] = [];
  const chat = vi.fn(async (request: { model: string }) => {
    asked.push(request.model);
    const response = responses[asked.length - 1];
    if (!response) throw new Error('the ladder asked for more models than were scripted');
    return { response, effectiveModel: request.model, accountId: 'acct-1', requestedModel: request.model };
  });

  const instance = new NovaService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  // The transport is built in the constructor, so the double replaces it.
  (instance as unknown as { gateway: unknown }).gateway = { chat };

  return { instance, asked };
}

/** `askWithFallback` is private; the ladder is what is under test, not its name. */
function askWithFallback(instance: NovaService, onStart = vi.fn(), model = DEFAULT_TEXT_MODEL) {
  const call = (
    instance as unknown as {
      askWithFallback: (
        conversation: unknown,
        turn: unknown,
        messages: unknown,
        tools: unknown,
        signal: AbortSignal,
        onStart: (model: string, accountId: string) => void,
      ) => Promise<Response>;
    }
  ).askWithFallback.bind(instance);

  return call(
    { id: 'c1', model, credentialId: 'acct-1', reasoningEffort: null },
    { content: 'hello' },
    [{ role: 'user', content: 'hello' }],
    [],
    new AbortController().signal,
    onStart,
  );
}

describe('the model ladder', () => {
  it('asks the conversation\'s own model first', async () => {
    const { instance, asked } = service([sse('hi')]);
    await askWithFallback(instance);

    expect(asked).toEqual([DEFAULT_TEXT_MODEL]);
  });

  it('asks a stored alias as its catalogue id', async () => {
    const { instance, asked } = service([sse('hi')]);
    await askWithFallback(instance, vi.fn(), 'gemini-flash');

    expect(asked).toEqual([DEFAULT_TEXT_MODEL]);
  });

  it('asks a conversation saved on a retired model as the served one', async () => {
    // Antigravity serves Gemini 3.8 Flash alone (2026-10-31); a conversation
    // started on Claude must keep working rather than fail for naming it.
    const { instance, asked } = service([sse('hi')]);
    await askWithFallback(instance, vi.fn(), 'antigravity-claude-sonnet-4-6-thinking');

    expect(asked).toEqual([DEFAULT_TEXT_MODEL]);
  });

  it('reports the model that answered, and the catalogue id it was asked on', async () => {
    const onStart = vi.fn();
    const { instance } = service([sse('ok')]);
    await askWithFallback(instance, onStart);

    expect(onStart).toHaveBeenCalledOnce();
    expect(onStart).toHaveBeenCalledWith(DEFAULT_TEXT_MODEL, 'acct-1', DEFAULT_TEXT_MODEL);
  });

  it('has no other model to walk to: a rate limit is the account’s, at once', async () => {
    expect(MODEL_FALLBACKS).toEqual([]);
    const { instance, asked } = service([exhausted()]);
    const failure = await askWithFallback(instance).catch((error: unknown) => error);
    expect(errorCodeOf(failure)).toBe(FailureCode.RATE_LIMITED);
    expect(asked).toEqual([DEFAULT_TEXT_MODEL]);
  });

  it('gives up once every model is exhausted, having tried each once', async () => {
    const all = Array.from({ length: MODEL_FALLBACKS.length + 1 }, () => exhausted());
    const { instance, asked } = service(all);

    // The wording is the shared classifier's and blames the account, which is
    // a little unfair by this point — but the code is what the caller
    // branches on, and it is still a rate limit.
    const failure = await askWithFallback(instance).catch((error: unknown) => error);
    expect(errorCodeOf(failure)).toBe(FailureCode.RATE_LIMITED);

    expect(asked).toHaveLength(MODEL_FALLBACKS.length + 1);
    expect(new Set(asked).size).toBe(asked.length);
  });

  it('does not walk on a failure that is not a rate limit', async () => {
    const { instance, asked } = service([new Response('nope', { status: 500 })]);

    await expect(askWithFallback(instance)).rejects.toThrow();
    // A 500 is the provider being unwell, not this model being full — asking
    // a different one would just spend another minute arriving at the same
    // place.
    expect(asked).toEqual([DEFAULT_TEXT_MODEL]);
  });
});

describe('the classifier the ladder branches on', () => {
  it('reads a 429 as RATE_LIMITED', () => {
    const failure = antigravityHttpFailure(exhausted(), 'acct-1', 'Resource has been exhausted');
    expect(errorCodeOf(failure)).toBe(FailureCode.RATE_LIMITED);
  });

  it('does not read a 500 as one', () => {
    const failure = antigravityHttpFailure(new Response('', { status: 500 }), 'acct-1', '');
    expect(errorCodeOf(failure)).not.toBe(FailureCode.RATE_LIMITED);
  });
});
