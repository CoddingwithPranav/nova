import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import type * as Antigravity from '@homelab/antigravity';

let reply = '';
vi.mock('@homelab/antigravity', async (importOriginal) => ({
  ...(await importOriginal<typeof Antigravity>()),
  askAntigravity: async () => ({
    text: reply,
    thoughts: null,
    accountId: 'acct_fallback',
    requestedModel: 'antigravity-claude-sonnet-4-6-thinking',
    effectiveModel: 'antigravity-claude-sonnet-4-6-thinking',
    finishReason: 'STOP',
    usage: null,
    providerMs: 1,
  }),
}));

const { insightsRateVideoTool, parseClaudeRating, parseAntigravityRating, ratePrompt } = await import('./rate-video.js');

function fakeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    jobId: 'job1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    signal: new AbortController().signal,
    assignedCredentialId: null,
    sandbox: undefined,
    reportProgress: vi.fn(async () => undefined),
    readArtifact: vi.fn(async () => ({
      id: 'art1',
      filename: 'thumb.jpg',
      mimeType: 'image/jpeg',
      bytes: 3,
      kind: 'IMAGE' as const,
      stream: Readable.from([Buffer.from([1, 2, 3])]),
    })),
    ...overrides,
  } as unknown as ToolContext;
}

const input = {
  thumbnail: 'art1',
  title: 'Otters vs hedgehogs',
  caption: '',
  description: 'A glass decanter pours otters onto marble. Polished, clearly staged, playful.',
  claudeCredentialId: undefined,
  antigravityCredentialId: undefined,
};

describe('parseClaudeRating', () => {
  it('reads the structured_output field of the CLI envelope', () => {
    const envelope = JSON.stringify({
      is_error: false,
      structured_output: { hookScore: 8, thumbnailScore: 6, verdict: 'Strong hook, weak thumbnail.', suggestions: ['Brighten the thumbnail'] },
    });
    expect(parseClaudeRating(envelope)).toEqual({ hookScore: 8, thumbnailScore: 6, verdict: 'Strong hook, weak thumbnail.', suggestions: ['Brighten the thumbnail'] });
  });

  it('returns null on an error envelope, bad JSON, or a reply missing the schema', () => {
    expect(parseClaudeRating(JSON.stringify({ is_error: true, structured_output: { hookScore: 5 } }))).toBeNull();
    expect(parseClaudeRating('not json')).toBeNull();
    expect(parseClaudeRating(JSON.stringify({ is_error: false, structured_output: { hookScore: 5 } }))).toBeNull();
  });
});

describe('parseAntigravityRating', () => {
  it('reads a JSON object out of a free-text reply', () => {
    const text = 'Here is my rating:\n{"hookScore": 7, "thumbnailScore": 4, "verdict": "Thumbnail undersells it.", "suggestions": ["Show the payoff frame"]}';
    expect(parseAntigravityRating(text)).toEqual({ hookScore: 7, thumbnailScore: 4, verdict: 'Thumbnail undersells it.', suggestions: ['Show the payoff frame'] });
  });

  it('returns null when nothing matches the schema', () => {
    expect(parseAntigravityRating('Sorry, I cannot see images.')).toBeNull();
  });
});

describe('ratePrompt', () => {
  it('names the title, caption and the first opinion', () => {
    const prompt = ratePrompt({ title: 'My video', caption: 'a caption', description: 'a glass decanter' });
    expect(prompt).toContain('My video');
    expect(prompt).toContain('a caption');
    expect(prompt).toContain('a glass decanter');
  });
});

describe('insights.rate-video', () => {
  it('falls back to Antigravity when there is no sandbox at all', async () => {
    reply = '{"hookScore": 6, "thumbnailScore": 5, "verdict": "Fine, not exciting.", "suggestions": ["Tighten the first second"]}';
    const ctx = fakeCtx();
    const result = unwrapToolResult(await insightsRateVideoTool.execute(input as never, ctx)).output as {
      ratedBy: string;
      hookScore: number;
    };
    expect(result.ratedBy).toBe('antigravity');
    expect(result.hookScore).toBe(6);
  });

  it('falls back to Antigravity when the sandbox exec throws', async () => {
    reply = '{"hookScore": 3, "thumbnailScore": 3, "verdict": "Weak.", "suggestions": ["Redo the hook"]}';
    const sandbox = {
      create: vi.fn(async () => ({ id: 'sbx1', running: true, expiresAt: null, previewPort: null, previewPath: null })),
      writeFiles: vi.fn(async () => undefined),
      exec: vi.fn(async () => {
        throw new Error('sandboxer unreachable');
      }),
      destroy: vi.fn(async () => undefined),
    };
    const ctx = fakeCtx({ sandbox: sandbox as never, assignedCredentialId: 'claude1' });
    const result = unwrapToolResult(await insightsRateVideoTool.execute(input as never, ctx)).output as { ratedBy: string };
    expect(result.ratedBy).toBe('antigravity');
    expect(sandbox.destroy).toHaveBeenCalledWith('sbx1'); // the sandbox is still cleaned up even though exec failed
  });

  it('uses Claude when the sandbox answers cleanly', async () => {
    const sandbox = {
      create: vi.fn(async () => ({ id: 'sbx2', running: true, expiresAt: null, previewPort: null, previewPath: null })),
      writeFiles: vi.fn(async () => undefined),
      exec: vi.fn(async (_id: string, options: { onLine?: (line: string, stream: 'stdout' | 'stderr') => void }) => {
        options.onLine?.(
          JSON.stringify({ is_error: false, structured_output: { hookScore: 9, thumbnailScore: 8, verdict: 'Strong.', suggestions: ['Nothing — ship it'] } }),
          'stdout',
        );
        return { exitCode: 0 };
      }),
      destroy: vi.fn(async () => undefined),
    };
    const ctx = fakeCtx({ sandbox: sandbox as never, assignedCredentialId: 'claude1' });
    const result = unwrapToolResult(await insightsRateVideoTool.execute(input as never, ctx)).output as { ratedBy: string; hookScore: number };
    expect(result.ratedBy).toBe('claude');
    expect(result.hookScore).toBe(9);
    expect(sandbox.destroy).toHaveBeenCalledWith('sbx2');
  });

  it('throws when neither Claude nor Antigravity can answer', async () => {
    reply = 'I cannot help with that.';
    const ctx = fakeCtx();
    await expect(insightsRateVideoTool.execute(input as never, ctx)).rejects.toThrow();
  });
});
