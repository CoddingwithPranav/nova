import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ToolRegistry } from './registry.js';
import { defineTool, ToolInputError } from './tool.js';
import { toJsonSchema } from './json-schema.js';

const sample = defineTool({
  id: 'sample',
  name: 'Sample',
  version: '1.0.0',
  description: 'Test fixture',
  category: 'test',
  inputSchema: z.object({ text: z.string().min(1), repeat: z.number().int().min(1).default(1) }),
  outputSchema: z.object({ text: z.string() }),
  healthCheck: async () => ({ status: 'HEALTHY' as const, checkedAt: new Date().toISOString() }),
  execute: async (input) => ({ text: input.text.repeat(input.repeat) }),
});

describe('ToolRegistry', () => {
  it('registers and looks up tools', () => {
    const registry = new ToolRegistry().register(sample);
    expect(registry.has('sample')).toBe(true);
    expect(registry.require('sample').name).toBe('Sample');
    expect(registry.list()).toHaveLength(1);
  });

  it('rejects duplicate ids', () => {
    const registry = new ToolRegistry().register(sample);
    expect(() => registry.register(sample)).toThrow(/Duplicate tool id/);
  });

  it('names the registered tools when one is missing', () => {
    const registry = new ToolRegistry().register(sample);
    expect(() => registry.require('nope')).toThrow(/Registered: sample/);
  });

  it('accepts valid input and applies schema defaults', () => {
    const registry = new ToolRegistry().register(sample);
    expect(registry.validateInput('sample', { text: 'hi' })).toEqual({ text: 'hi', repeat: 1 });
  });

  it('rejects invalid input with structured issues', () => {
    const registry = new ToolRegistry().register(sample);
    expect(() => registry.validateInput('sample', { text: '' })).toThrow(ToolInputError);
  });
});

describe('toJsonSchema', () => {
  it('exposes the tool input shape the dashboard form is built from', () => {
    const schema = toJsonSchema(sample.inputSchema);
    expect(schema).toMatchObject({
      type: 'object',
      properties: { text: { type: 'string' }, repeat: { type: 'integer' } },
    });
    expect(schema['required']).toEqual(['text']);
  });
});
