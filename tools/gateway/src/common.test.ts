import { describe, expect, it, vi } from 'vitest';
import { ToolCancelledError } from '@homelab/tool-sdk';
import { gatewayMetadata, paceFlow, trimmedResponse } from './common.js';
import { musicPrompt } from './music.js';

describe('trimmedResponse', () => {
  it('elides base64 and other very long strings, keeping the shape', () => {
    const image = 'A'.repeat(50_000);
    const out = trimmedResponse({ id: 'j', assets: [{ url: '/files/a.png', data: image }] }) as {
      assets: { data: string }[];
    };
    expect(out.assets[0]!.data).toMatch(/^A{200}… \(50000 chars elided\)$/);
    expect(JSON.stringify(out).length).toBeLessThan(1_000);
  });

  it('caps the whole thing rather than storing an unbounded body', () => {
    const wide = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, 'x'.repeat(100)]));
    const out = trimmedResponse(wide, 4_000) as { truncated?: boolean; preview?: string };
    expect(out.truncated).toBe(true);
    expect(out.preview?.length).toBe(4_000);
  });

  it('survives a cycle', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic['self'] = cyclic;
    expect(trimmedResponse(cyclic)).toEqual({ a: 1, self: '…' });
  });
});

describe('gatewayMetadata', () => {
  it('names provider, route, account and job, and keeps the trimmed response', () => {
    expect(
      gatewayMetadata({
        provider: 'flow',
        route: 'POST /flow/v1/video',
        account: 'flow-1',
        gatewayJobId: 'j1',
        model: null,
        response: { id: 'j1', status: 'completed' },
        extra: { variations: 1 },
      }),
    ).toEqual({
      provider: 'flow',
      route: 'POST /flow/v1/video',
      account: 'flow-1',
      gatewayJobId: 'j1',
      variations: 1,
      gatewayResponse: { id: 'j1', status: 'completed' },
    });
  });
});

describe('paceFlow', () => {
  const ctx = (signal = new AbortController().signal) => ({
    jobId: 'job-1',
    signal,
    reportProgress: vi.fn(async () => undefined),
    logger: { info: vi.fn() },
  });

  it('does nothing when disabled', async () => {
    process.env['APIWRAPPER_FLOW_PACING_MS'] = '0';
    const context = ctx();
    await paceFlow(context);
    expect(context.reportProgress).not.toHaveBeenCalled();
  });

  it('waits a jittered interval around the configured base, and says so', async () => {
    process.env['APIWRAPPER_FLOW_PACING_MS'] = '20';
    const context = ctx();
    const started = Date.now();
    await paceFlow(context);
    expect(Date.now() - started).toBeGreaterThanOrEqual(8);
    expect(context.logger.info).toHaveBeenCalledWith(expect.stringContaining('Pacing Flow'));
    process.env['APIWRAPPER_FLOW_PACING_MS'] = '0';
  });

  it('is cancellable', async () => {
    process.env['APIWRAPPER_FLOW_PACING_MS'] = '60000';
    const controller = new AbortController();
    const pending = paceFlow(ctx(controller.signal));
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ToolCancelledError);
    process.env['APIWRAPPER_FLOW_PACING_MS'] = '0';
  });
});

describe('musicPrompt', () => {
  it('leaves an instrumental alone and appends lyrics under a heading', () => {
    expect(musicPrompt('lofi beat', undefined)).toBe('lofi beat');
    expect(musicPrompt('lofi beat', '   ')).toBe('lofi beat');
    // "original … written for this track" is what stops Gemini's copyright
    // caution refusing verses the idea node wrote a minute earlier.
    expect(musicPrompt('lofi beat ', 'line one\nline two')).toBe(
      'lofi beat\n\nSing these original lyrics, written for this track (not from any existing song), in this order:\nline one\nline two',
    );
  });
});

describe('withOriginality', () => {
  it('prepends the originality hint once, and the redesign hint when asked', async () => {
    const { ORIGINALITY_HINT, REDESIGN_HINT, withOriginality, redesignRequested, withSafety } = await import('./common.js');
    expect(withOriginality('a kite')).toBe(withSafety(`${ORIGINALITY_HINT}a kite`));
    expect(withOriginality('an original design of a kite')).toBe(withSafety('an original design of a kite'));
    expect(withSafety('a wholesome kite')).toBe('a wholesome kite');
    expect(withOriginality('a kite', { redesign: true })).toBe(withSafety(`${REDESIGN_HINT}${ORIGINALITY_HINT}a kite`));
    expect(redesignRequested({ nodeState: { redesign: true } })).toBe(true);
    expect(redesignRequested({ gatewayJobId: 'x' })).toBe(false);
    expect(redesignRequested(null)).toBe(false);
  });

  it('sends a fan-art prompt without the originality line, until it is refused', async () => {
    const { ORIGINALITY_HINT, REDESIGN_HINT, withOriginality, withSafety } = await import('./common.js');
    expect(withOriginality('Son Goku powers up', { fanArt: true })).toBe(withSafety('Son Goku powers up'));
    // Refused once: the redesign makes a lookalike, like any other topic.
    expect(withOriginality('Son Goku powers up', { fanArt: true, redesign: true })).toBe(withSafety(`${REDESIGN_HINT}${ORIGINALITY_HINT}Son Goku powers up`));
  });

  it('asks to keep the reference character when the refused still was drawn from one', async () => {
    // A frame drawn from a character sheet and refused downstream is the
    // *scene* resembling something, not the character: "redesign every
    // character" would throw away the very consistency the sheet is for.
    const { ORIGINALITY_HINT, REFERENCE_REDESIGN_HINT, REDESIGN_HINT, withOriginality, withSafety } = await import('./common.js');
    const hinted = withOriginality('a kite', { redesign: true, hasReference: true });
    expect(hinted).toBe(withSafety(`${REFERENCE_REDESIGN_HINT}${ORIGINALITY_HINT}a kite`));
    expect(hinted).not.toContain(REDESIGN_HINT);
    expect(REFERENCE_REDESIGN_HINT).toMatch(/keep the reference character/i);
    // Without a redesign the reference changes nothing.
    expect(withOriginality('a kite', { hasReference: true })).toBe(withSafety(`${ORIGINALITY_HINT}a kite`));
  });

  // The bug that made the live recovery futile: a minors refusal redrew the
  // frame under an instruction to keep the refused character exactly as
  // shown, and Flow refused the new frame for the same reason in 2m36s.
  it('changes the character for a safety refusal, never keeps it', async () => {
    const { ORIGINALITY_HINT, SAFETY_REDESIGN_HINT, REFERENCE_REDESIGN_HINT, withOriginality, unsafeRefusal, rewriteAfterFrame, withSafety } =
      await import('./common.js');
    const hinted = withOriginality('a kite', { redesign: true, hasReference: true, unsafe: true });
    expect(hinted).toBe(withSafety(`${SAFETY_REDESIGN_HINT}${ORIGINALITY_HINT}a kite`));
    expect(hinted).not.toContain(REFERENCE_REDESIGN_HINT);
    expect(SAFETY_REDESIGN_HINT).toMatch(/unmistakably a grown adult/i);
    expect(SAFETY_REDESIGN_HINT).toMatch(/smallness is not youth/i);
    expect(unsafeRefusal({ nodeState: { unsafe: true } })).toBe(true);
    expect(unsafeRefusal({ nodeState: { redesign: true } })).toBe(false);
    expect(unsafeRefusal(null)).toBe(false);
    expect(rewriteAfterFrame({ nodeState: { rewriteAfterFrame: true } })).toBe(true);
    expect(rewriteAfterFrame({ nodeState: { redesign: true } })).toBe(false);
    expect(rewriteAfterFrame(null)).toBe(false);
  });
});
