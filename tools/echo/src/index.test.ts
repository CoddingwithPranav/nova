import { describe, expect, it, vi } from 'vitest';
import type { StoredArtifact, ToolContext } from '@homelab/tool-sdk';
import { ToolCancelledError } from '@homelab/tool-sdk';
import { echoTool } from './index.js';

function makeContext(overrides: Partial<ToolContext> = {}) {
  const progress: number[] = [];
  const saved: Buffer[] = [];

  const ctx: ToolContext = {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    signal: new AbortController().signal,
    reportProgress: async (percent) => {
      progress.push(percent);
    },
    saveArtifact: async (data): Promise<StoredArtifact> => {
      saved.push(data);
      return {
        id: 'artifact1',
        filename: 'echo.txt',
        kind: 'TEXT',
        mimeType: 'text/plain',
        bytes: data.byteLength,
      };
    },
    ...overrides,
  };

  return { ctx, progress, saved };
}

describe('echo tool', () => {
  it('declares a schema the dashboard can build a form from', () => {
    expect(echoTool.id).toBe('echo');
    expect(echoTool.inputSchema.safeParse({ message: 'hi' }).success).toBe(true);
    expect(echoTool.inputSchema.safeParse({ message: '' }).success).toBe(false);
    expect(echoTool.inputSchema.safeParse({ message: 'hi', repeat: 99 }).success).toBe(false);
  });

  it('reports progress on every step, finishing at 100', async () => {
    const { ctx, progress } = makeContext();
    const input = echoTool.inputSchema.parse({ message: 'hi', repeat: 4, delayMs: 0 });

    await echoTool.execute(input, ctx);

    expect(progress).toEqual([25, 50, 75, 100]);
  });

  it('writes an artifact containing every repetition', async () => {
    const { ctx, saved } = makeContext();
    const input = echoTool.inputSchema.parse({ message: 'ping', repeat: 2, delayMs: 0 });

    const output = await echoTool.execute(input, ctx);

    expect(saved).toHaveLength(1);
    expect(saved[0]?.toString()).toBe('[1/2] ping\n[2/2] ping');
    expect(output.steps).toBe(2);
    expect(output.artifactId).toBe('artifact1');
  });

  it('skips the artifact when the caller asks it to', async () => {
    const { ctx, saved } = makeContext();
    const input = echoTool.inputSchema.parse({ message: 'x', repeat: 1, delayMs: 0, saveArtifact: false });

    const output = await echoTool.execute(input, ctx);

    expect(saved).toHaveLength(0);
    expect(output.artifactId).toBeNull();
  });

  it('stops with ToolCancelledError once the signal aborts', async () => {
    const controller = new AbortController();
    const { ctx } = makeContext({ signal: controller.signal });
    const input = echoTool.inputSchema.parse({ message: 'long', repeat: 20, delayMs: 20 });

    const running = echoTool.execute(input, ctx);
    setTimeout(() => controller.abort(), 30);

    await expect(running).rejects.toBeInstanceOf(ToolCancelledError);
  });

  it('reports healthy without needing an external service', async () => {
    await expect(echoTool.healthCheck()).resolves.toMatchObject({ status: 'HEALTHY' });
  });
});
