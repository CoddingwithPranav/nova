import { describe, expect, it, vi } from 'vitest';
import { consoleLogger, type ToolContext } from '@homelab/tool-sdk';
import { loggerTool } from './index.js';

/** A context that records what the tool did, without a worker or a database. */
function makeContext(overrides: Partial<ToolContext> = {}): ToolContext & {
  progress: Array<[number, string | undefined]>;
  artifacts: Array<{ data: Buffer; filename: string }>;
} {
  const progress: Array<[number, string | undefined]> = [];
  const artifacts: Array<{ data: Buffer; filename: string }> = [];

  return {
    jobId: 'job-1',
    logger: { ...consoleLogger, info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    async reportProgress(percent, message) {
      progress.push([percent, message]);
    },
    async saveArtifact(data, options) {
      artifacts.push({ data, filename: options.filename });
      return {
        id: 'artifact1',
        filename: options.filename,
        kind: options.kind,
        mimeType: options.mimeType,
        bytes: data.byteLength,
      };
    },
    progress,
    artifacts,
    ...overrides,
  };
}

const baseInput = { label: 'Logger', level: 'INFO' as const, saveArtifact: false };

describe('loggerTool', () => {
  it('passes its input through unchanged, so it can sit mid-graph', async () => {
    const data = { temperature: 21.5, location: { name: 'Berlin' } };
    const result = await loggerTool.execute({ ...baseInput, data }, makeContext());

    expect(result.data).toEqual(data);
  });

  it('preserves falsy values rather than swallowing them', async () => {
    for (const value of [0, false, '', null]) {
      const result = await loggerTool.execute({ ...baseInput, data: value }, makeContext());
      expect(result.data).toEqual(value);
    }
  });

  it('summarises the shape of an object', async () => {
    const result = await loggerTool.execute(
      { ...baseInput, data: { a: 1, b: 2 } },
      makeContext(),
    );
    expect(result.summary).toBe('object{a, b}');
  });

  it('summarises arrays and scalars distinctly', async () => {
    const array = await loggerTool.execute({ ...baseInput, data: [1, 2, 3] }, makeContext());
    expect(array.summary).toBe('array(3)');

    const text = await loggerTool.execute({ ...baseInput, data: 'hello' }, makeContext());
    expect(text.summary).toBe('string(5)');
  });

  it('logs at the requested level', async () => {
    const ctx = makeContext();
    await loggerTool.execute({ ...baseInput, level: 'WARN', data: 'x' }, ctx);

    expect(ctx.logger.warn).toHaveBeenCalled();
    expect(ctx.logger.info).not.toHaveBeenCalled();
  });

  it('writes an artifact only when asked', async () => {
    const without = makeContext();
    const quiet = await loggerTool.execute({ ...baseInput, data: { a: 1 } }, without);
    expect(without.artifacts).toHaveLength(0);
    expect(quiet.artifactId).toBeNull();

    const withArtifact = makeContext();
    const saved = await loggerTool.execute(
      { ...baseInput, saveArtifact: true, label: 'My Label', data: { a: 1 } },
      withArtifact,
    );
    expect(withArtifact.artifacts[0]?.filename).toBe('my-label.json');
    expect(saved.artifactId).toBe('artifact1');
  });

  it('survives a circular structure instead of throwing', async () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular['self'] = circular;

    const result = await loggerTool.execute({ ...baseInput, data: circular }, makeContext());
    expect(result.data).toBe(circular);
    expect(result.bytes).toBeGreaterThan(0);
  });

  it('reports progress so the run timeline shows what passed through', async () => {
    const ctx = makeContext();
    await loggerTool.execute({ ...baseInput, data: 'x' }, ctx);
    expect(ctx.progress.at(-1)?.[0]).toBe(100);
  });

  it('is always healthy — it has nothing external to reach', async () => {
    expect((await loggerTool.healthCheck()).status).toBe('HEALTHY');
  });
});
