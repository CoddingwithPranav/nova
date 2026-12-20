import { resolveToolManifest } from '@homelab/tool-sdk';
import { describe, expect, it } from 'vitest';
import { antigravityChatTool } from './chat.js';
import { antigravityQuotaTool } from './quota.js';

const TOOLS = [antigravityChatTool, antigravityQuotaTool];

describe('the Antigravity nodes', () => {
  it.each(TOOLS.map((tool) => [tool.id, tool] as const))(
    '%s produces a manifest with no $defs',
    (_id, tool) => {
      // A schema carrying `.meta({ id })` becomes a `$ref` into `$defs`, and
      // nothing downstream dereferences one — the config panel comes out
      // blank. Asserted per package because a shared helper is the usual way
      // one arrives.
      expect(JSON.stringify(resolveToolManifest(tool))).not.toContain('$defs');
    },
  );

  it('asks for one account slot and no lane', () => {
    // A lane would claim a Gemini turn and a Claude turn can run together on
    // one account. They cannot — they share the session.
    const manifest = resolveToolManifest(antigravityChatTool);
    expect(manifest.resources.pool).toBe('antigravity');
    expect(manifest.resources.lane).toBeNull();
    // No local cost: this waits on Google, and claiming CPU or VRAM would make
    // it queue behind local work it does not compete with.
    expect(manifest.resources.cpuCores).toBe(0);
    expect(manifest.resources.vramMb).toBe(0);
    expect(manifest.resources.gpu).toBe(false);
  });

  it('takes no pool slot for the quota read, so it runs when every account is busy', () => {
    // It is what says whether waiting for an account is worth it.
    expect(resolveToolManifest(antigravityQuotaTool).resources.pool).toBeNull();
  });

  it('is not auto-retried once it has asked, because a second ask spends quota', () => {
    expect(resolveToolManifest(antigravityChatTool).idempotent).toBe(false);
    // The quota read is a read.
    expect(resolveToolManifest(antigravityQuotaTool).idempotent).toBe(true);
  });

  it('seeds no reasoning effort and no quota threshold', () => {
    // A `.default()` is applied whether or not the operator touched the field,
    // which makes a chosen value indistinguishable from an untouched one — and
    // for reasoning effort it would fail every model with no variants.
    const chat = resolveToolManifest(antigravityChatTool).inputSchema as {
      properties: Record<string, { default?: unknown }>;
    };
    expect('default' in (chat.properties['reasoningEffort'] ?? {})).toBe(false);
    expect('default' in (chat.properties['model'] ?? {})).toBe(false);

    const quota = resolveToolManifest(antigravityQuotaTool).inputSchema as {
      properties: Record<string, { default?: unknown }>;
    };
    expect('default' in (quota.properties['minimumRemaining'] ?? {})).toBe(false);
  });

  it('offers the images field as a real file list, not a generic array', () => {
    // `z.array(fileReferenceSchema())` renders as a generic array field: no
    // asset library, no upload button. `fileReferenceList` carries the control.
    const manifest = resolveToolManifest(antigravityChatTool).inputSchema as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(JSON.stringify(manifest.properties['images'])).toContain('file-list');
  });

  it('declares every output path a downstream node can bind to', () => {
    const manifest = resolveToolManifest(antigravityChatTool).outputSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(manifest.properties).sort()).toEqual([
      'accountId',
      'finishReason',
      'model',
      'text',
      'thoughts',
    ]);
  });

  it('wears the Antigravity mark on both nodes', () => {
    for (const tool of TOOLS) {
      expect(resolveToolManifest(tool).node.brand).toBe('antigravity');
    }
  });
});
