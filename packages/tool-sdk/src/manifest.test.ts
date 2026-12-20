import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineTool } from './tool.js';
import {
  DEFAULT_TIMEOUT_MS,
  NO_RESOURCES,
  resolveResources,
  resolveRetry,
  resolveTimeout,
  resolveToolManifest,
} from './manifest.js';
import { artifactIdOf, artifactIdsOf, fileReference } from './ui.js';
import { readUiHint } from '@homelab/shared';

/** The minimum a tool can declare — everything else must come from defaults. */
const bare = defineTool({
  id: 'bare',
  name: 'Bare',
  version: '1.0.0',
  description: 'Declares nothing beyond the required fields.',
  category: 'utility',
  inputSchema: z.object({ a: z.string().describe('An input') }),
  outputSchema: z.object({ b: z.number() }),
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute() {
    return { b: 1 };
  },
});

describe('resolveResources', () => {
  it('reserves nothing when a tool declares nothing', () => {
    expect(resolveResources(bare)).toEqual(NO_RESOURCES);
  });

  it('infers gpu from vram, so the two cannot disagree', () => {
    const tool = { ...bare, resources: { vramMb: 8000 } };
    expect(resolveResources(tool)).toMatchObject({ gpu: true, vramMb: 8000 });
  });

  it('allows a GPU claim with no VRAM, for exclusive access', () => {
    const tool = { ...bare, resources: { gpu: true } };
    expect(resolveResources(tool)).toMatchObject({ gpu: true, vramMb: 0 });
  });

  it('clamps negatives rather than trusting them', () => {
    const tool = { ...bare, resources: { vramMb: -100, cpuCores: -2 } };
    expect(resolveResources(tool)).toMatchObject({ vramMb: 0, cpuCores: 0 });
  });
});

describe('resolveTimeout and resolveRetry', () => {
  it('defaults to five minutes and three attempts', () => {
    expect(resolveTimeout(bare)).toBe(DEFAULT_TIMEOUT_MS);
    expect(resolveRetry(bare)).toEqual({ attempts: 3, backoffMs: 2000 });
  });

  it('ignores a non-positive timeout', () => {
    expect(resolveTimeout({ ...bare, timeoutMs: 0 })).toBe(DEFAULT_TIMEOUT_MS);
  });

  it('clamps the attempt budget to something a human would wait for', () => {
    expect(resolveRetry({ ...bare, retry: { attempts: 99 } }).attempts).toBe(10);
    expect(resolveRetry({ ...bare, retry: { attempts: 0 } }).attempts).toBe(1);
  });
});

describe('resolveToolManifest', () => {
  it('converts both schemas to JSON Schema', () => {
    const manifest = resolveToolManifest(bare);
    expect(manifest.inputSchema).toMatchObject({
      type: 'object',
      properties: { a: { type: 'string', description: 'An input' } },
    });
    expect(manifest.outputSchema).toMatchObject({ type: 'object' });
  });

  it('defaults a tool to idempotent, so retries must be opted out of', () => {
    expect(resolveToolManifest(bare).idempotent).toBe(true);
    expect(resolveToolManifest({ ...bare, idempotent: false }).idempotent).toBe(false);
  });

  it('falls back to the tool name and a generic icon for the node', () => {
    expect(resolveToolManifest(bare).node).toEqual({
      label: 'Bare',
      icon: 'Box',
      brand: null,
      brandField: null,
      hidden: false,
    });
  });

  it('carries declared node presentation through', () => {
    const tool = { ...bare, node: { label: 'Custom', icon: 'CloudSun', hidden: true } };
    expect(resolveToolManifest(tool).node).toMatchObject({
      label: 'Custom',
      icon: 'CloudSun',
      hidden: true,
    });
  });

  // A tool that fronts a vendor says so on itself; the dashboard never keys a
  // lookup on the tool id (ADR 0008).
  it('carries a declared brand, and the field that overrides it, through', () => {
    const tool = {
      ...bare,
      node: { icon: 'Image', brand: 'gemini', brandField: 'provider' },
    };
    expect(resolveToolManifest(tool).node).toMatchObject({
      brand: 'gemini',
      brandField: 'provider',
    });
  });

  it('is JSON-safe, so it can be served straight to any consumer', () => {
    expect(() => JSON.stringify(resolveToolManifest(bare))).not.toThrow();
  });
});

describe('resolveToolManifest — the $ref trap', () => {
  /**
   * `z.toJSONSchema` hoists any schema carrying `meta({ id })` into `$defs` and
   * emits a `$ref` at every use site — even for a single use. Nothing that
   * consumes these schemas dereferences a `$ref`: not the dashboard's form
   * renderer, not `validateGraph`'s `hasOutputPath`, not the binding picker.
   *
   * So a shared helper that sets an id would silently blank the config panel
   * for every tool using it. This asserts the shape rather than the discipline,
   * because the discipline is invisible at the call site.
   */
  it('emits no $ref or $defs, whatever a tool declares', () => {
    const shared = z.string().min(1).meta({ 'x-ui': { control: 'credential' } });
    const tool = defineTool({
      ...bare,
      inputSchema: z.object({ apiKey: shared, backupKey: shared }),
      outputSchema: z.object({ ok: z.boolean() }),
    });

    const manifest = resolveToolManifest(tool);
    for (const schema of [manifest.inputSchema, manifest.outputSchema]) {
      const serialised = JSON.stringify(schema);
      expect(serialised).not.toContain('$ref');
      expect(serialised).not.toContain('$defs');
    }
  });

  it('carries a field-level UI hint through to the JSON Schema', () => {
    // This is the whole mechanism behind the richer config controls: a hint is
    // one `.meta()` at the definition site and the dashboard sees it.
    const tool = defineTool({
      ...bare,
      inputSchema: z.object({
        timezone: z
          .string()
          .describe('IANA zone')
          .meta({ 'x-ui': { control: 'searchable-select', optionsSource: 'timezones' } }),
      }),
    });

    const properties = resolveToolManifest(tool).inputSchema['properties'] as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties['timezone']).toMatchObject({
      type: 'string',
      description: 'IANA zone',
      'x-ui': { control: 'searchable-select', optionsSource: 'timezones' },
    });
  });
});

describe('fileReference', () => {
  it('renders as the asset picker, restricted to the kinds the tool named', () => {
    const schema = z.object({ image: fileReference({ kinds: ['IMAGE'], describe: 'A still' }) });
    const properties = z.toJSONSchema(schema)['properties'] as Record<string, unknown>;
    const hint = readUiHint(properties['image']);
    expect(hint?.control).toBe('file');
    expect(hint?.artifactKinds).toEqual(['IMAGE']);
  });

  it('is a factory, so two fields never collapse into one $ref', () => {
    // A shared instance carrying `.meta({ id })` becomes a `$ref` into `$defs`,
    // and nothing downstream dereferences one — it would blank the panel.
    const schema = z.object({
      image: fileReference({ kinds: ['IMAGE'] }),
      overlay: fileReference({ kinds: ['IMAGE'] }),
    });
    const serialised = JSON.stringify(z.toJSONSchema(schema));
    expect(serialised).not.toContain('$defs');
    expect(serialised).not.toContain('$ref');
  });

  it('accepts every shape already in saved graphs', () => {
    const field = fileReference({ kinds: ['VIDEO'] });
    for (const value of ['abc', { artifactId: 'abc' }, { id: 'abc', extra: 1 }]) {
      expect(() => field.parse(value)).not.toThrow();
    }
    expect(() => field.parse({ nothing: true })).toThrow();
    expect(() => field.parse('')).toThrow();
  });
});

describe('artifactIdOf', () => {
  it('reads a bare id and both key spellings', () => {
    expect(artifactIdOf('abc')).toBe('abc');
    expect(artifactIdOf({ artifactId: 'abc' })).toBe('abc');
    expect(artifactIdOf({ id: 'abc' })).toBe('abc');
    // `artifactId` wins: an `ArtifactDto` spread into a tool's own output would
    // otherwise be read by the wrong key.
    expect(artifactIdOf({ artifactId: 'a', id: 'b' })).toBe('a');
  });

  it('is null for anything that is not one, so the caller can say which field', () => {
    for (const value of [null, undefined, '', '   ', 42, {}, { id: '' }]) {
      expect(artifactIdOf(value)).toBeNull();
    }
  });

  it('collects every id from a list, dropping what is not a reference', () => {
    expect(artifactIdsOf(['a', { artifactId: 'b' }, null, { id: 'c' }])).toEqual(['a', 'b', 'c']);
    expect(artifactIdsOf('a')).toEqual(['a']);
  });
});
