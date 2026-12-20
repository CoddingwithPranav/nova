import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ToolRegistry } from './registry.js';
import { defineTool, type AnyTool } from './tool.js';

/**
 * Registration is the last cheap moment to reject a malformed tool. A tool id
 * ends up in job rows and saved workflow graphs, so a bad one is expensive to
 * walk back once anything references it.
 */
function tool(overrides: Partial<AnyTool> = {}): AnyTool {
  return defineTool({
    id: 'valid.tool',
    name: 'Valid Tool',
    version: '1.0.0',
    description: 'A tool that passes validation.',
    category: 'utility',
    inputSchema: z.object({ a: z.string() }),
    outputSchema: z.object({ b: z.string() }),
    async healthCheck() {
      return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
    },
    async execute() {
      return { b: 'ok' };
    },
    ...overrides,
  }) as AnyTool;
}

describe('ToolRegistry.register', () => {
  it('accepts a well-formed tool', () => {
    expect(() => new ToolRegistry().register(tool())).not.toThrow();
  });

  it('accepts a dotted or hyphenated id', () => {
    expect(() => new ToolRegistry().register(tool({ id: 'weather.current' }))).not.toThrow();
    expect(() => new ToolRegistry().register(tool({ id: 'background-remove' }))).not.toThrow();
  });

  it('rejects an id that would be awkward to reference', () => {
    for (const id of ['Weather', 'weather current', 'weather_current', '.weather', 'weather.']) {
      expect(() => new ToolRegistry().register(tool({ id }))).toThrow(/lowercase alphanumeric/);
    }
  });

  it('rejects a non-semver version', () => {
    expect(() => new ToolRegistry().register(tool({ version: 'v1' }))).toThrow(/semver/);
  });

  it('rejects a missing description — it is the node subtitle', () => {
    expect(() => new ToolRegistry().register(tool({ description: '  ' }))).toThrow(
      /description is required/,
    );
  });

  it('rejects a missing category — it groups the node palette', () => {
    expect(() => new ToolRegistry().register(tool({ category: '' }))).toThrow(
      /category is required/,
    );
  });

  it('reports every problem at once rather than one per attempt', () => {
    let message = '';
    try {
      new ToolRegistry().register(tool({ id: 'Bad Id', version: 'nope', description: '' }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('lowercase alphanumeric');
    expect(message).toContain('semver');
    expect(message).toContain('description is required');
  });

  it('rejects a publisher whose output does not report the post', () => {
    // The worker records a publish from `output.published`; a publisher that
    // leaves it out would publish and leave no trace on the Performance page.
    const registry = new ToolRegistry();
    expect(() =>
      registry.register(tool({ social: { platform: 'YOUTUBE', role: 'publish' } })),
    ).toThrow(/published/);
    expect(() =>
      registry.register(
        tool({
          id: 'good.publisher',
          social: { platform: 'YOUTUBE', role: 'publish' },
          outputSchema: z.object({ published: z.object({ externalId: z.string() }) }),
        }),
      ),
    ).not.toThrow();
  });

  it('rejects a stats reader whose output has no posts', () => {
    const registry = new ToolRegistry();
    expect(() => registry.register(tool({ social: { platform: 'TIKTOK', role: 'stats' } }))).toThrow(
      /posts/,
    );
  });

  it('rejects a duplicate id', () => {
    const registry = new ToolRegistry().register(tool());
    expect(() => registry.register(tool())).toThrow(/Duplicate tool id/);
  });
});

describe('ToolRegistry lookup', () => {
  it('lists alphabetically by name', () => {
    const registry = new ToolRegistry().registerAll([
      tool({ id: 'z.tool', name: 'Zebra' }),
      tool({ id: 'a.tool', name: 'Apple' }),
    ]);
    expect(registry.list().map((t) => t.name)).toEqual(['Apple', 'Zebra']);
  });

  it('names the registered tools when required lookup fails', () => {
    const registry = new ToolRegistry().register(tool({ id: 'a.tool' }));
    expect(() => registry.require('missing')).toThrow(/Registered: a.tool/);
  });

  it('exposes resolved manifests, not raw definitions', () => {
    const registry = new ToolRegistry().register(tool());
    const manifest = registry.manifest('valid.tool');
    expect(manifest.timeoutMs).toBe(300_000);
    expect(manifest.inputSchema).toMatchObject({ type: 'object' });
  });
});

describe('ToolRegistry.validateInput', () => {
  it('returns the parsed value, with defaults applied', () => {
    const registry = new ToolRegistry().register(
      tool({ inputSchema: z.object({ a: z.string(), n: z.number().default(7) }) }),
    );
    expect(registry.validateInput('valid.tool', { a: 'x' })).toEqual({ a: 'x', n: 7 });
  });

  it('throws a field-level error the API can turn into a 400', () => {
    const registry = new ToolRegistry().register(tool());
    expect(() => registry.validateInput('valid.tool', { a: 42 })).toThrow(/Invalid input/);
  });
});
