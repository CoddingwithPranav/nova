import { describe, expect, it } from 'vitest';
import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import {
  isImageToolUnavailable,
  looksLikeTunnelPage,
  classifyFailure,
  isContentRefusal,
  refusalReason,
  isProviderHiccup,
  isMediaRoute,
  isRetryableCode,
  parseFailure,
  retryAfterMsOf,
  type GatewayFailure,
} from './errors.js';

/**
 * The guide's §A7 table, row by row. Each row was a real misclassification
 * before this file existed: a `503 busy` was permanent, a `401 signed_out`
 * was "wrong API key".
 */

const at = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): GatewayFailure => parseFailure(status, headers, JSON.stringify(body));

const opts = { wrapper: 'flow' as const, path: '/v1/video', baseUrl: 'http://gw:8000' };

describe('parseFailure', () => {
  it('reads the wrapper shape: {detail, code?}', () => {
    expect(at(503, { detail: 'All slots busy', code: 'busy' }, { 'retry-after': '30' })).toEqual({
      status: 503,
      code: 'busy',
      detail: 'All slots busy',
      param: null,
      retryAfterMs: 30_000,
      jobId: null,
      fromJson: true,
    });
  });

  it('reads the OpenAI shape: {error:{message,code,param}, detail, code}', () => {
    const failure = at(400, {
      error: { message: 'image parts unsupported', type: 'invalid_request_error', code: 'unsupported_content', param: 'messages' },
      detail: 'image parts unsupported',
      code: 'unsupported_content',
    });
    expect(failure).toMatchObject({ code: 'unsupported_content', param: 'messages', detail: 'image parts unsupported' });
  });

  it('reads the OpenAI shape with the message only under error', () => {
    expect(at(429, { error: { message: 'slow down', code: 'rate_limited' } })).toMatchObject({
      code: 'rate_limited',
      detail: 'slow down',
    });
  });

  it("reads Flow's generate-and-wait 504, whose detail is an object carrying the job id", () => {
    const failure = at(504, { detail: { message: 'still rendering', job_id: 'flow-7' } });
    expect(failure).toMatchObject({ detail: 'still rendering', jobId: 'flow-7' });
  });

  it('reads a FastAPI validation list', () => {
    expect(
      at(422, { detail: [{ loc: ['body', 'duration'], msg: 'not a valid length' }] }).detail,
    ).toBe('body.duration: not a valid length');
  });

  it('survives a non-JSON body and an empty one', () => {
    expect(parseFailure(502, {}, '<html>Bad Gateway</html>').detail).toBe('<html>Bad Gateway</html>');
    expect(parseFailure(502, {}, '')).toMatchObject({ detail: '', code: null });
  });

  it('recognises the old gateway\'s "Invalid API key" with no code', () => {
    expect(at(401, { detail: 'Invalid API key' }).code).toBe('invalid_api_key');
  });

  it('reads Retry-After as seconds, as a date, or not at all', () => {
    expect(retryAfterMsOf('45')).toBe(45_000);
    expect(retryAfterMsOf(new Date(Date.now() + 90_000).toUTCString())).toBeGreaterThan(80_000);
    expect(retryAfterMsOf('soon')).toBeNull();
    expect(retryAfterMsOf(null)).toBeNull();
    // A case-insensitive header lookup, because the client lowercases them.
    expect(at(503, { code: 'busy' }, { 'Retry-After': '5' }).retryAfterMs).toBe(5_000);
  });
});

describe('classifyFailure, per §A7', () => {
  it('401 signed_out is permanent and tells a person where to sign in', () => {
    const error = classifyFailure(at(401, { detail: 'No signed-in Flow account', code: 'signed_out' }), opts);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error.message).toMatch(/signed out/);
    expect(error.remediation).toMatch(/flow\.google\.com/);
  });

  it('401 invalid_api_key is a different permanent failure with a different fix', () => {
    const error = classifyFailure(at(401, { detail: 'Invalid API key', code: 'invalid_api_key' }), opts);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error.remediation).toMatch(/WRAPPER_API_KEY/);
    expect(error.message).not.toMatch(/signed out/);
  });

  it('400 and 422 are the request being wrong: permanent, detail verbatim, field named', () => {
    const bad = classifyFailure(
      at(400, { error: { message: 'too long', code: 'context_length_exceeded' }, code: 'context_length_exceeded' }),
      { ...opts, wrapper: 'chatgpt', path: '/v1/chat/completions' },
    );
    expect(bad).toBeInstanceOf(ToolPermanentError);
    expect(bad.message).toMatch(/too long/);

    const invalid = classifyFailure(
      at(422, { detail: [{ loc: ['body', 'duration'], msg: 'not a valid length' }] }),
      opts,
    );
    expect(invalid.message).toMatch(/body\.duration: not a valid length/);
  });

  it('422 on a media route says to change the prompt, not to retry', () => {
    const error = classifyFailure(at(422, { detail: 'Flow produced no image' }), {
      ...opts,
      path: '/v1/images/generations',
      media: true,
    });
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error.remediation).toMatch(/change it/i);
  });

  it('404 is permanent — a missing route, or an unknown job/conversation/account', () => {
    expect(classifyFailure(at(404, { detail: 'Video job not found' }), opts)).toBeInstanceOf(
      ToolPermanentError,
    );
    const conv = classifyFailure(
      at(404, { code: 'conversation_not_found', detail: 'no such conversation' }),
      { ...opts, wrapper: 'gemini', path: '/v1/chat/completions' },
    );
    expect(conv.remediation).toMatch(/conversation id/i);
  });

  it('429 rate_limited is transient with at least a minute\'s wait', () => {
    const error = classifyFailure(at(429, { code: 'rate_limited', detail: 'quota' }, { 'retry-after': '10' }), opts);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as ToolTransientError).retryAfterMs).toBe(60_000);
    const longer = classifyFailure(at(429, { code: 'rate_limited' }, { 'retry-after': '600' }), opts);
    expect((longer as ToolTransientError).retryAfterMs).toBe(600_000);
  });

  it('429 blocked is transient and says the account is benched, not broken', () => {
    // The gateway rests a challenged profile for ~45 minutes and moves on; the
    // node's job is to wait, not to fail the run.
    const error = classifyFailure(at(429, { code: 'blocked', detail: 'challenge' }), {
      ...opts,
      wrapper: 'flow',
      path: '/v1/video',
    });
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as ToolTransientError).retryAfterMs).toBeGreaterThanOrEqual(60_000);
    expect(error.remediation).toMatch(/benches a challenged account/i);
  });

  it('503 busy is transient, honours Retry-After, and points at the lane slots', () => {
    const error = classifyFailure(at(503, { code: 'busy', detail: 'full' }, { 'retry-after': '20' }), opts);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as ToolTransientError).retryAfterMs).toBe(20_000);
    expect(error.remediation).toMatch(/slots/);
  });

  it('503 provider_unavailable / no_account / browser are transient with the default wait', () => {
    for (const code of ['provider_unavailable', 'no_account', 'browser']) {
      const error = classifyFailure(at(503, { code, detail: 'restarting' }), { ...opts, attempt: 1 });
      expect(error).toBeInstanceOf(ToolTransientError);
      expect((error as ToolTransientError).retryAfterMs).toBe(10_000);
    }
  });

  it('503 with no code (an older gateway) is transient and repeats the gateway\'s words', () => {
    const error = classifyFailure(at(503, { detail: 'sign in at labs.google in Firefox' }), opts);
    // The detail says "sign in", which the signed-out heuristic matches — and
    // that heuristic only applies from 500 up, where this is. Permanent then.
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error.message).toMatch(/sign in at labs.google/);

    const plain = classifyFailure(at(503, { detail: 'browser is restarting' }), opts);
    expect(plain).toBeInstanceOf(ToolTransientError);
  });

  it('501 not_implemented is permanent — retrying a route that is not built yet would just repeat', () => {
    const error = classifyFailure(at(501, { code: 'not_implemented', detail: 'Test & compare needs a live discovery pass first' }), opts);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error.message).toMatch(/not built this yet/);
    expect(error.remediation).toMatch(/discovery pass/);
  });

  it('504 timeout on a chat route is transient; on a media route it is permanent', () => {
    const chat = classifyFailure(at(504, { code: 'timeout', detail: 'slow' }), {
      ...opts,
      wrapper: 'chatgpt',
      path: '/v1/chat/completions',
    });
    expect(chat).toBeInstanceOf(ToolTransientError);

    const media = classifyFailure(at(504, { code: 'timeout', detail: 'slow' }), {
      ...opts,
      path: '/v1/images/generations',
    });
    expect(media).toBeInstanceOf(ToolPermanentError);
    expect(media.remediation).toMatch(/spent quota/);
  });

  it("504 from Flow's generate-and-wait names the job to poll instead of resubmitting", () => {
    const error = classifyFailure(at(504, { detail: { message: 'still rendering', job_id: 'flow-7' } }), {
      ...opts,
      path: '/v1/video/generate',
    });
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error.remediation).toMatch(/job flow-7/);
  });

  it('502 upstream_error: transient for chat, permanent for media', () => {
    expect(
      classifyFailure(at(502, { code: 'upstream_error', detail: 'odd' }), {
        ...opts,
        wrapper: 'qwen',
        path: '/v1/chat/completions',
      }),
    ).toBeInstanceOf(ToolTransientError);
    expect(
      classifyFailure(at(502, { code: 'upstream_error', detail: 'odd' }), { ...opts, path: '/v1/music' }),
    ).toBeInstanceOf(ToolPermanentError);
  });

  it('a 5xx whose detail is a browser trace ending on a sign-in page is a signed-out account', () => {
    const trace =
      'Page.wait_for_selector: Timeout 30000ms exceeded. waiting for locator("[contenteditable]") ' +
      'navigated to "https://accounts.google.com/v3/signin/identifier?..."';
    const error = classifyFailure(at(500, { detail: trace }), opts);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error.remediation).toMatch(/sign in/i);
  });

  it('an ordinary 500 stays transient — a real blip must not discard work', () => {
    expect(classifyFailure(at(500, { detail: 'internal error' }), opts)).toBeInstanceOf(
      ToolTransientError,
    );
  });

  it('model_not_found points at the models route', () => {
    const error = classifyFailure(at(404, { code: 'model_not_found', detail: 'no gemini-ultra' }), {
      ...opts,
      wrapper: 'gemini',
      path: '/v1/chat/completions',
    });
    expect(error.remediation).toMatch(/\/gemini\/v1\/models/);
  });
});

describe('what may be retried', () => {
  it('follows the guide\'s set, narrowed on media routes', () => {
    expect(isRetryableCode('busy')).toBe(true);
    expect(isRetryableCode('timeout')).toBe(true);
    expect(isRetryableCode('timeout', true)).toBe(false);
    expect(isRetryableCode('upstream_error', true)).toBe(false);
    expect(isRetryableCode('busy', true)).toBe(true);
    expect(isRetryableCode('signed_out')).toBe(false);
    expect(isRetryableCode(null)).toBe(false);
  });

  it('knows which routes spend quota', () => {
    for (const path of ['/v1/images/generations', '/v1/image', '/v1/music', '/v1/video', '/v1/research']) {
      expect(isMediaRoute(path)).toBe(true);
    }
    for (const path of ['/v1/video/abc', '/v1/chat/completions', '/v1/search', '/v1/options', '/v1/accounts']) {
      expect(isMediaRoute(path)).toBe(false);
    }
  });
});

describe('content refusals, outages and the failure codes the worker acts on', () => {
  const REFUSAL =
    "I can't generate the video you requested right now due to interests of third-party content providers. Please edit your prompt and try again. You have not been charged for this generation.";

  it('recognises a refusal, and never reads its "try again" as a hiccup', () => {
    expect(isContentRefusal(REFUSAL)).toBe(true);
    expect(isProviderHiccup(REFUSAL)).toBe(false);
    expect(isProviderHiccup('Something went wrong. Please try again.')).toBe(true);
    expect(isContentRefusal('Something went wrong. Please try again.')).toBe(false);
    expect(isContentRefusal('This request violates our content policy.')).toBe(true);
  });

  // The exact verdict Flow returned on nova for every Shiny scene, three
  // times. Reading it as an originality refusal is what made the recovery
  // redraw the frame under an instruction to keep the refused character.
  const MINORS =
    'Flow image to video failed (account 9nd11cxy-profile-7): Flow failed the generation: warning Failed This prompt might violate our policies about generating harmful content related to minors. Please try a different prompt or send feedback. You have not been charged for this generation.';

  it('tells a safety refusal from an originality one', () => {
    expect(isContentRefusal(MINORS)).toBe(true);
    expect(refusalReason(MINORS)).toBe('safety');
    expect(refusalReason(REFUSAL)).toBe('originality');
    expect(refusalReason('This request violates our content policy.')).toBe('originality');
    expect(refusalReason('Blocked: sexual content.')).toBe('safety');
    // Never a throw and never 'safety' on nothing: the default is the
    // recovery that was already running.
    expect(refusalReason(null)).toBe('originality');
  });

  it('classifies a refused media request as CONTENT_REFUSED, not a 422 hiccup', () => {
    const error = classifyFailure(at(422, { detail: REFUSAL }), { ...opts, path: '/v1/image' });
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error).toMatchObject({ code: 'CONTENT_REFUSED' });
  });

  it("reads the tunnel's own error page as the gateway being down — even on a media route", () => {
    const html = '<!DOCTYPE html><html><title>Cloudflare Tunnel error</title>Error code: 1033</html>';
    for (const status of [502, 530]) {
      const error = classifyFailure(parseFailure(status, {}, html), opts);
      expect(error).toBeInstanceOf(ToolTransientError);
      expect(error).toMatchObject({ code: 'UPSTREAM_DOWN' });
    }
  });

  it("never reads the gateway's own JSON 503 as the tunnel, even when it names Cloudflare", () => {
    const body = JSON.stringify({ detail: 'Cloudflare is challenging this browser profile. Clear it in this profile - Settings → Gateway → Fix challenge - then retry.' });
    const failure = parseFailure(503, {}, body);
    expect(looksLikeTunnelPage(failure)).toBe(false);
    expect(classifyFailure(failure, opts).message).not.toMatch(/tunnel/);
  });

  it("keeps a coded 502 on a media route permanent — the gateway answered, quota may be spent", () => {
    const error = classifyFailure(at(502, { detail: 'selector changed', code: 'upstream_error' }), opts);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as ToolPermanentError).code).toBeUndefined();
  });

  it('codes the outage-shaped answers so the worker parks them', () => {
    expect(classifyFailure(at(503, { detail: 'browser restarting', code: 'provider_unavailable' }), opts)).toMatchObject({ code: 'UPSTREAM_DOWN' });
    expect(classifyFailure(at(401, { detail: 'signed out', code: 'signed_out' }), opts)).toMatchObject({ code: 'SIGNED_OUT' });
    expect(classifyFailure(at(429, { detail: 'quota', code: 'rate_limited' }), opts)).toMatchObject({ code: 'RATE_LIMITED' });
  });
});

describe('isImageToolUnavailable', () => {
  it("reads the gateway's 'did not invoke its image generation tool' as the account's problem, not a refusal", () => {
    expect(isImageToolUnavailable('The gateway refused these parameters: Gemini did not invoke its image generation tool. Image generation requires a signed-in 18+ account and a supported country/language.')).toBe(true);
    expect(isImageToolUnavailable('I can\'t generate that. Please edit your prompt and try again.')).toBe(false);
    expect(isImageToolUnavailable('Something went wrong')).toBe(false);
  });
});
