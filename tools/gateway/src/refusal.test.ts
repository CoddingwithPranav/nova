import { describe, expect, it, vi } from 'vitest';
import { FailureCode, ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { cleanRewrite, MAX_REWRITES, withoutQuotedSpeech, withRefusalRewrite } from './refusal.js';

const gateway = { baseUrl: 'http://gw:8000', apiKey: '' };
const PROMPT = 'Aloo says: "Arre sharma kyu rahi ho... meri Samosa rani!"';

function ctx(previous: Record<string, unknown> | null, geminiAnswers: (string | Error)[]) {
  let call = 0;
  const context = {
    saved: previous as Record<string, unknown> | null,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    signal: new AbortController().signal,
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
        const answer = geminiAnswers[Math.min(call++, geminiAnswers.length - 1)]!;
        if (answer instanceof Error) throw answer;
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          url,
          redirects: [],
          durationMs: 1,
          body: Buffer.from(JSON.stringify({ text: answer, account: 'g1' })),
        };
      }),
    },
  };
  return context as unknown as ToolContext & { saved: Record<string, unknown> | null; http: { request: ReturnType<typeof vi.fn> } };
}

const refused = () =>
  new ToolPermanentError("Flow failed: I can't generate the video … third-party content providers.", undefined, {
    code: FailureCode.CONTENT_REFUSED,
  });

/** Flow's verdict on nova, word for word, for every Shiny scene. */
const refusedForMinors = () =>
  new ToolPermanentError(
    'Flow image to video failed (account 9nd11cxy-profile-7): Flow failed the generation: warning Failed This prompt might violate our policies about generating harmful content related to minors. Please try a different prompt or send feedback.',
    undefined,
    { code: FailureCode.CONTENT_REFUSED },
  );

describe('withRefusalRewrite', () => {
  it('passes a success straight through, with nothing rewritten', async () => {
    const context = ctx(null, []);
    const out = await withRefusalRewrite(context, gateway, { prompt: PROMPT, label: 'clip', hasImage: true }, async (p) => p);
    expect(out).toEqual({ result: PROMPT, sentPrompt: null, rewrites: 0 });
    expect(context.http.request).not.toHaveBeenCalled();
  });

  it('rewrites a refused prompt and asks for another attempt', async () => {
    const context = ctx(null, ['Aloo says, grinning: "Arre, why so shy, my little samosa?"']);
    const error = await withRefusalRewrite(context, gateway, { prompt: PROMPT, label: 'clip', hasImage: true }, async () => {
      throw refused();
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect(context.saved).toEqual({
      nodeState: {
        refusal: expect.objectContaining({
          forPrompt: PROMPT,
          rewrittenPrompt: 'Aloo says, grinning: "Arre, why so shy, my little samosa?"',
          rewrites: 1,
          refused: [PROMPT],
        }),
      },
    });
  });

  it('submits the saved rewrite on the next attempt and reports it', async () => {
    const previous = { nodeState: { refusal: { forPrompt: PROMPT, rewrittenPrompt: 'the rewrite', rewrites: 1, refused: [PROMPT] } } };
    const context = ctx(previous, []);
    const sent: string[] = [];
    const out = await withRefusalRewrite(context, gateway, { prompt: PROMPT, label: 'clip', hasImage: false }, async (p) => {
      sent.push(p);
      return 'clip';
    });
    expect(sent).toEqual(['the rewrite']);
    expect(out).toEqual({ result: 'clip', sentPrompt: 'the rewrite', rewrites: 1 });
  });

  it('ignores a rewrite made for a different prompt — the operator edited it', async () => {
    const previous = { nodeState: { refusal: { forPrompt: 'old prompt', rewrittenPrompt: 'the rewrite', rewrites: 1, refused: [] } } };
    const sent: string[] = [];
    await withRefusalRewrite(ctx(previous, []), gateway, { prompt: PROMPT, label: 'clip', hasImage: false }, async (p) => {
      sent.push(p);
      return 'clip';
    });
    expect(sent).toEqual([PROMPT]);
  });

  it(`fails for good after ${MAX_REWRITES} refused rewrites, and forgets them for the next manual retry`, async () => {
    const previous = { nodeState: { refusal: { forPrompt: PROMPT, rewrittenPrompt: 'second', rewrites: MAX_REWRITES, refused: [PROMPT, 'first'] } } };
    const context = ctx(previous, []);
    const error = await withRefusalRewrite(context, gateway, { prompt: PROMPT, label: 'clip', hasImage: true }, async () => {
      throw refused();
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error).toMatchObject({ code: 'CONTENT_REFUSED' });
    expect((error as ToolPermanentError).remediation).toContain('second');
    expect(context.saved).toBeNull();
    expect(context.http.request).not.toHaveBeenCalled();
  });

  it('falls back to stripping the quoted speech when Gemini will not rewrite', async () => {
    const context = ctx(null, [new Error('connect ECONNREFUSED')]);
    const error = await withRefusalRewrite(context, gateway, { prompt: PROMPT, label: 'clip', hasImage: false }, async () => {
      throw refused();
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((context.saved as { nodeState: { refusal: { rewrittenPrompt: string } } }).nodeState.refusal.rewrittenPrompt).toBe('Aloo says a short line.');
  });

  it('fails with the refusal when nothing is left to change', async () => {
    const plain = 'A potato sits on a kitchen counter and looks at the camera for eight seconds.';
    const context = ctx(null, ["I'm sorry, I can't help with that."]);
    const error = await withRefusalRewrite(context, gateway, { prompt: plain, label: 'clip', hasImage: false }, async () => {
      throw refused();
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error).toMatchObject({ code: 'CONTENT_REFUSED' });
  });

  it('leaves every other failure alone', async () => {
    const other = new ToolTransientError('busy');
    const error = await withRefusalRewrite(ctx(null, []), gateway, { prompt: PROMPT, label: 'clip', hasImage: false }, async () => {
      throw other;
    }).catch((e: unknown) => e);
    expect(error).toBe(other);
  });
});

describe('cleanRewrite', () => {
  const original = 'A potato walks into a kitchen and waves at a chilli.';
  it('strips what a chat wraps the answer in', () => {
    expect(cleanRewrite('Here is the rewritten prompt:\n"A round potato strolls into a kitchen."', original)).toBe(
      'A round potato strolls into a kitchen.',
    );
    expect(cleanRewrite('```\nA round potato strolls into a kitchen.\n```', original)).toBe('A round potato strolls into a kitchen.');
  });
  it('refuses an answer that is not a rewrite', () => {
    expect(cleanRewrite('ok', original)).toBeNull();
    expect(cleanRewrite(original, original)).toBeNull();
  });
  it("refuses Gemini declining — the sentence that was once sent to Flow as a scene", () => {
    const long = 'A'.repeat(1900);
    expect(cleanRewrite("I'm having a hard time fulfilling your request. Can I help you with something else instead?", long)).toBeNull();
    expect(cleanRewrite("I'm sorry, but I can't help with that.", long)).toBeNull();
    // A real rewrite of a long prompt is long.
    expect(cleanRewrite('A short summary of the scene.', long)).toBeNull();
    expect(cleanRewrite('B'.repeat(900), long)).toBe('B'.repeat(900));
  });
});

describe('withoutQuotedSpeech', () => {
  it('replaces a spoken line with an indirect description and drops stray quotes', () => {
    const prompt = 'Aloo turns to the samosa. Aloo says in a slow, laid-back male voice: "Arre sharma kyu rahi ho... meri Samosa rani!" Baingan gasps "wow".';
    expect(withoutQuotedSpeech(prompt, [])).toBe('Aloo turns to the samosa. Aloo says a short line in a slow, laid-back male voice. Baingan gasps.');
  });
  it('is null when there is nothing to strip', () => {
    expect(withoutQuotedSpeech('A potato waves.', [])).toBeNull();
  });
});

describe('an image-to-video refusal', () => {
  it('is not rewritten on the first refusal — the frame is the likelier trigger', async () => {
    const context = ctx(null, ['a rewrite that must never be asked for']);
    const error = await withRefusalRewrite(context, gateway, { prompt: PROMPT, label: 'clip', hasImage: true, maxRewrites: 0 }, async () => {
      throw refused();
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error).toMatchObject({ code: 'CONTENT_REFUSED' });
    expect((error as ToolPermanentError).remediation).toContain('redraws the still it came from');
    expect(context.http.request).not.toHaveBeenCalled();
  });

  // Rung 2 of ADR 0030's ladder. On nova the frame was redrawn, refused
  // again on a second account, and the run died with the wording untouched
  // on all three attempts — this is what closes that.
  it('rewrites the wording once the orchestrator has already tried a new frame', async () => {
    const long = `${PROMPT} ${'She stands on a gleaming glass surface beside a giant strawberry. '.repeat(3)}`;
    const rewritten = `${'A woman of fifty-five stands on a gleaming glass surface beside a giant strawberry. '.repeat(3)}`;
    const context = ctx(null, [rewritten]);
    const error = await withRefusalRewrite(
      context,
      gateway,
      { prompt: long, label: 'clip', hasImage: true, maxRewrites: 1 },
      async () => {
        throw refusedForMinors();
      },
    ).catch((e: unknown) => e);
    // Transient, so the job's own ladder resubmits with the rewrite.
    expect(error).toBeInstanceOf(ToolTransientError);
    expect(context.http.request).toHaveBeenCalledTimes(1);
    expect(context.saved).toMatchObject({ nodeState: { refusal: { rewrittenPrompt: rewritten.trim(), rewrites: 1 } } });

    // And the instruction Gemini was given is the safety one, not the
    // originality one — asking it to remove studio names it never had is
    // what made the live run's recovery useless.
    const sent = JSON.parse(String(context.http.request.mock.calls[0]![1].body)) as { prompt: string };
    expect(sent.prompt).toContain('policy about harmful content involving minors');
    expect(sent.prompt).toContain('Mary Jane shoes');
    expect(sent.prompt).not.toContain('third-party content');
  });

  it('is final on the refusal after the rewrite, and says both rungs were tried', async () => {
    const long = `${PROMPT} ${'She stands beside a giant strawberry. '.repeat(4)}`;
    const context = ctx(
      { nodeState: { refusal: { forPrompt: long, rewrittenPrompt: 'an adult woman of fifty-five beside a giant strawberry, at length', rewrites: 1, refused: [long], lastRefusal: 'minors' } } },
      ['another rewrite that must never be asked for'],
    );
    const error = await withRefusalRewrite(
      context,
      gateway,
      { prompt: long, label: 'clip', hasImage: true, maxRewrites: 1 },
      async () => {
        throw refusedForMinors();
      },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error).toMatchObject({ code: 'CONTENT_REFUSED' });
    expect((error as ToolPermanentError).remediation).toContain('Both rungs were tried');
    // No second rewrite asked for, and the state is dropped so a manual
    // retry starts clean rather than failing on arrival.
    expect(context.http.request).not.toHaveBeenCalled();
    expect(context.saved).toBeNull();
  });
});
