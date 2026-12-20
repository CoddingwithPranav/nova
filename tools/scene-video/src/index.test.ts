import { resolveToolManifest } from '@homelab/tool-sdk';
import { describe, expect, it } from 'vitest';
import { sceneVideoTool } from './index.js';

describe('the scene video node', () => {
  it('produces a manifest with no $defs', () => {
    expect(JSON.stringify(resolveToolManifest(sceneVideoTool))).not.toContain('$defs');
  });

  it('claims local CPU and no pool — it contends for the machine, not an account', () => {
    const manifest = resolveToolManifest(sceneVideoTool);
    expect(manifest.resources.pool).toBeNull();
    expect(manifest.resources.cpuCores).toBeGreaterThan(0);
    expect(manifest.resources.gpu).toBe(false);
  });

  it('is idempotent: the same spec renders the same file', () => {
    expect(resolveToolManifest(sceneVideoTool).idempotent).toBe(true);
  });

  it('offers the format as a real enum the form can render', () => {
    // `z.union([z.literal(...)])` serialises as anyOf+const and the select
    // reads `enum`, so the dropdown would come out empty.
    const schema = resolveToolManifest(sceneVideoTool).inputSchema as {
      properties: { format: { enum?: string[] } };
    };
    expect(schema.properties.format.enum).toEqual(['1280x720', '720x1280', '1080x1080']);
  });

  it('does not expose fps as an input', () => {
    const schema = resolveToolManifest(sceneVideoTool).inputSchema as {
      properties: Record<string, unknown>;
    };
    expect('fps' in schema.properties).toBe(false);
  });

  it('declares the file output every downstream node binds to', () => {
    const schema = resolveToolManifest(sceneVideoTool).outputSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties)).toContain('video');
    expect(Object.keys(schema.properties)).toContain('artifactId');
  });
});
