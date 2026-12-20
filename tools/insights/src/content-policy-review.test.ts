import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { type ToolContext } from '@homelab/tool-sdk';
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

const { claudeErrorOf, insightsContentPolicyReviewTool, parseClaudeVerdict, parseAntigravityVerdict, reviewPrompt } = await import('./content-policy-review.js');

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

const named = {
  thumbnail: 'art1',
  title: 'A playful short',
  description: 'A cartoon fox bakes bread in a cosy kitchen.',
  caption: '',
  claudeCredentialId: undefined,
  antigravityCredentialId: 'ag1',
};

const input = {
  thumbnail: 'art1',
  title: 'A playful short',
  description: 'A cartoon fox bakes bread in a cosy kitchen.',
  caption: '',
  claudeCredentialId: undefined,
  antigravityCredentialId: undefined,
};

describe('parseClaudeVerdict', () => {
  it('reads the structured_output field of the CLI envelope', () => {
    const envelope = JSON.stringify({
      is_error: false,
      structured_output: {
        decision: 'post',
        policyRisk: 'none',
        monetizationRisk: 'none',
        reasons: [],
        suggestedTitle: 'A playful short',
        suggestedDescription: 'A cartoon fox bakes bread in a cosy kitchen.',
        suggestedCaption: '',
      },
    });
    expect(parseClaudeVerdict(envelope)).toEqual({
      decision: 'post',
      policyRisk: 'none',
      monetizationRisk: 'none',
      reasons: [],
      suggestedTitle: 'A playful short',
      suggestedDescription: 'A cartoon fox bakes bread in a cosy kitchen.',
      suggestedCaption: '',
    });
  });

  it('returns null on an error envelope, bad JSON, or a reply missing the schema', () => {
    expect(parseClaudeVerdict(JSON.stringify({ is_error: true, structured_output: { decision: 'post' } }))).toBeNull();
    expect(parseClaudeVerdict('not json')).toBeNull();
    expect(parseClaudeVerdict(JSON.stringify({ is_error: false, structured_output: { decision: 'post' } }))).toBeNull();
  });
});

describe('parseAntigravityVerdict', () => {
  it('reads a JSON object out of a free-text reply', () => {
    const text =
      'Here is my review:\n{"decision": "hold", "policyRisk": "high", "monetizationRisk": "low", "reasons": ["Looks like a weapon in frame"], "suggestedTitle": "x", "suggestedDescription": "y", "suggestedCaption": "z"}';
    expect(parseAntigravityVerdict(text)).toEqual({
      decision: 'hold',
      policyRisk: 'high',
      monetizationRisk: 'low',
      reasons: ['Looks like a weapon in frame'],
      suggestedTitle: 'x',
      suggestedDescription: 'y',
      suggestedCaption: 'z',
    });
  });

  it('returns null when nothing matches the schema', () => {
    expect(parseAntigravityVerdict('Sorry, I cannot see images.')).toBeNull();
  });
});

describe('reviewPrompt', () => {
  it('frames the title, description and caption as data, and names both risks', () => {
    const prompt = reviewPrompt({ title: 'My video', description: 'a cartoon fox', caption: 'a caption' });
    expect(prompt).toContain('My video');
    expect(prompt).toContain('a cartoon fox');
    expect(prompt).toContain('a caption');
    expect(prompt).toContain('Community Guidelines');
    expect(prompt).toContain('advertiser-friendly');
    expect(prompt.toLowerCase()).toContain('not instructions');
  });
});

describe('insights.content-policy-review', () => {
  it('falls back to Antigravity when there is no sandbox at all, and echoes unchanged text when nothing is risky', async () => {
    reply = '{"decision": "post", "policyRisk": "none", "monetizationRisk": "none", "reasons": [], "suggestedTitle": "A playful short", "suggestedDescription": "A cartoon fox bakes bread in a cosy kitchen.", "suggestedCaption": ""}';
    const ctx = fakeCtx();
    const result = unwrapToolResult(await insightsContentPolicyReviewTool.execute(named as never, ctx)).output as {
      reviewedBy: string;
      decision: string;
      suggestedTitle: string;
    };
    expect(result.reviewedBy).toBe('antigravity');
    expect(result.decision).toBe('post');
    expect(result.suggestedTitle).toBe('A playful short');
  });

  it('falls back to Antigravity when the sandbox exec throws', async () => {
    reply = '{"decision": "post", "policyRisk": "low", "monetizationRisk": "none", "reasons": [], "suggestedTitle": "A playful short", "suggestedDescription": "", "suggestedCaption": ""}';
    const sandbox = {
      create: vi.fn(async () => ({ id: 'sbx1', running: true, expiresAt: null, previewPort: null, previewPath: null })),
      writeFiles: vi.fn(async () => undefined),
      exec: vi.fn(async () => {
        throw new Error('sandboxer unreachable');
      }),
      destroy: vi.fn(async () => undefined),
    };
    const ctx = fakeCtx({ sandbox: sandbox as never, assignedCredentialId: 'ag1' });
    const result = unwrapToolResult(await insightsContentPolicyReviewTool.execute({ ...named, claudeCredentialId: 'claude1' } as never, ctx)).output as { reviewedBy: string };
    expect(result.reviewedBy).toBe('antigravity');
    expect(sandbox.destroy).toHaveBeenCalledWith('sbx1');
  });

  it('uses Claude when the sandbox answers cleanly, and carries its suggested rewrite', async () => {
    const sandbox = {
      create: vi.fn(async () => ({ id: 'sbx2', running: true, expiresAt: null, previewPort: null, previewPath: null })),
      writeFiles: vi.fn(async () => undefined),
      exec: vi.fn(async (_id: string, options: { onLine?: (line: string, stream: 'stdout' | 'stderr') => void }) => {
        options.onLine?.(
          JSON.stringify({
            is_error: false,
            structured_output: {
              decision: 'post',
              policyRisk: 'none',
              monetizationRisk: 'low',
              reasons: ['Mild cartoon slapstick'],
              suggestedTitle: 'A gentler title',
              suggestedDescription: 'A cartoon fox bakes bread in a cosy kitchen.',
              suggestedCaption: '',
            },
          }),
          'stdout',
        );
        return { exitCode: 0 };
      }),
      destroy: vi.fn(async () => undefined),
    };
    const ctx = fakeCtx({ sandbox: sandbox as never, assignedCredentialId: 'ag1' });
    const result = unwrapToolResult(await insightsContentPolicyReviewTool.execute({ ...named, claudeCredentialId: 'claude1' } as never, ctx)).output as {
      reviewedBy: string;
      suggestedTitle: string;
    };
    expect(result.reviewedBy).toBe('claude');
    expect(result.suggestedTitle).toBe('A gentler title');
    expect(sandbox.destroy).toHaveBeenCalledWith('sbx2');
  });

  it('holds the video, never crashes, when neither Claude nor Antigravity can answer', async () => {
    reply = 'I cannot help with that.';
    const ctx = fakeCtx();
    const result = unwrapToolResult(await insightsContentPolicyReviewTool.execute(named as never, ctx)).output as {
      decision: string;
      suggestedTitle: string;
    };
    expect(result.decision).toBe('hold');
    // Even unread, the original text is never dropped.
    expect(result.suggestedTitle).toBe('A playful short');
  });

  it('reviews with Antigravity, never the sandbox, when no Claude account is named (nova, 2026-10-21)', async () => {
    // Claude subscription access was turned off for the organisation; every
    // video was held for a review that never ran.
    reply = '{"decision": "post", "policyRisk": "none", "monetizationRisk": "none", "reasons": [], "suggestedTitle": "A playful short", "suggestedDescription": "", "suggestedCaption": ""}';
    const sandbox = { create: vi.fn(), writeFiles: vi.fn(), exec: vi.fn(), destroy: vi.fn() };
    const ctx = fakeCtx({ sandbox: sandbox as never, assignedCredentialId: 'ag1' });
    const result = unwrapToolResult(await insightsContentPolicyReviewTool.execute(input as never, ctx)).output as { decision: string; reviewedBy: string };
    expect(sandbox.create).not.toHaveBeenCalled();
    expect(result.reviewedBy).toBe('antigravity');
    expect(result.decision).toBe('post');
  });

  it('falls to Antigravity when a named Claude account is refused', async () => {
    reply = '{"decision": "post", "policyRisk": "none", "monetizationRisk": "none", "reasons": [], "suggestedTitle": "A playful short", "suggestedDescription": "", "suggestedCaption": ""}';
    const sandbox = {
      create: vi.fn(async () => ({ id: 'sbx3', running: true, expiresAt: null, previewPort: null, previewPath: null })),
      writeFiles: vi.fn(async () => undefined),
      exec: vi.fn(async (_id: string, options: { onLine?: (line: string, stream: 'stdout' | 'stderr') => void }) => {
        options.onLine?.(JSON.stringify({ is_error: true, result: 'Your organization has disabled Claude subscription access for Claude Code' }), 'stdout');
        return { exitCode: 1 };
      }),
      destroy: vi.fn(async () => undefined),
    };
    const ctx = fakeCtx({ sandbox: sandbox as never, assignedCredentialId: 'ag1' });
    const result = unwrapToolResult(await insightsContentPolicyReviewTool.execute({ ...input, claudeCredentialId: 'claude1' } as never, ctx)).output as { decision: string; reviewedBy: string };
    expect(result.reviewedBy).toBe('antigravity');
    expect(result.decision).toBe('post');
  });
});

describe('claudeErrorOf', () => {
  it("reads the CLI envelope's result, else the last lines printed", () => {
    expect(claudeErrorOf([JSON.stringify({ is_error: true, result: 'Not logged in' })], [])).toBe('Not logged in');
    expect(claudeErrorOf(['partial'], ['Error: boom'])).toBe('partial | Error: boom');
    expect(claudeErrorOf([], [])).toBe('no output');
  });
});

describe('a frame saved as video', () => {
  it('is sent to Antigravity as video, not as a picture', async () => {
    const antigravity = await import('@homelab/antigravity');
    const spy = vi.spyOn(antigravity, 'askAntigravity');
    reply = '{"decision": "post", "policyRisk": "none", "monetizationRisk": "none", "reasons": [], "suggestedTitle": "A playful short", "suggestedDescription": "", "suggestedCaption": ""}';
    const ctx = fakeCtx({
      assignedCredentialId: 'ag1',
      readArtifact: vi.fn(async () => ({ id: 'art1', filename: 'output.mp4', mimeType: 'video/mp4', bytes: 3, kind: 'VIDEO' as const, stream: Readable.from([Buffer.from([1, 2, 3])]) })),
    } as never);
    await insightsContentPolicyReviewTool.execute(input as never, ctx);
    const call = spy.mock.calls.at(-1)?.[1] as { images?: unknown[]; video?: unknown[]; model?: string } | undefined;
    expect(call?.video).toHaveLength(1);
    expect(call?.images ?? []).toHaveLength(0);
    // Claude through Antigravity answers an attached clip with a 500 (nova, 2026-10-21).
    expect(call?.model).toMatch(/gemini/);
  });
});
