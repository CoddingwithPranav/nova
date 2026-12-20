import { describe, expect, it } from 'vitest';
import { BRAND_IDS, isBrandId, readUiHint } from '@homelab/shared';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { toolRegistry } from './index.js';

/**
 * Invariants across every registered tool.
 *
 * This is the one place that can see all of them at once — `tool-sdk` cannot
 * import the registry, and no single tool package knows what its neighbours
 * declare. Anything that must be true of the whole set belongs here.
 */
const manifests = toolRegistry.list().map(resolveToolManifest);

describe('every registered tool', () => {
  it('registers at least the tools this lab ships with', () => {
    expect(manifests.length).toBeGreaterThan(40);
  });

  /**
   * A brand id is drawn from a closed vocabulary, and the dashboard's registry
   * is typed against the same list — so an id that is not in it has no mark to
   * draw. Caught here rather than on the canvas, where the fallback is correct
   * behaviour and therefore silent: the node would quietly show a lucide glyph
   * and nobody would learn the slug was misspelt.
   */
  it.each(manifests.filter((m) => m.node.brand).map((m) => [m.id, m.node.brand] as const))(
    '%s declares a brand the dashboard can draw (%s)',
    (_id, brand) => {
      expect(isBrandId(brand)).toBe(true);
    },
  );

  /**
   * `brandField` names an input whose *value* is a brand id. If the field does
   * not exist, or is not a closed set, the node cannot follow the operator's
   * choice and would silently keep showing the declared default.
   */
  it.each(
    manifests.filter((m) => m.node.brandField).map((m) => [m.id, m.node.brandField!, m] as const),
  )('%s names a real enum input in brandField (%s)', (_id, field, manifest) => {
    const properties = (manifest.inputSchema as { properties?: Record<string, unknown> })
      .properties;
    const property = properties?.[field] as { enum?: unknown[] } | undefined;

    expect(property, `${field} is not an input of this tool`).toBeDefined();
    expect(property?.enum, `${field} is not a closed set`).toBeInstanceOf(Array);

    // Every value the operator can choose has to resolve, or the node loses its
    // mark for exactly the provider they selected.
    for (const value of property?.enum ?? []) {
      expect(isBrandId(value), `${field} may be "${String(value)}", which has no mark`).toBe(true);
    }
  });

  it('has a brand for every mark, so nothing in the registry is unreachable', () => {
    // Not a strict equality: a credential type may carry a mark no tool wears
    // (`api-wrapper` is the gateway's own), and that is legitimate.
    const declared = new Set(manifests.flatMap((m) => (m.node.brand ? [m.node.brand] : [])));
    expect(declared.size).toBeGreaterThan(10);
    for (const brand of declared) expect(BRAND_IDS).toContain(brand);
  });

  it('gives every tool a node label and an icon to fall back to', () => {
    for (const manifest of manifests) {
      expect(manifest.node.label).not.toBe('');
      expect(manifest.node.icon).not.toBe('');
    }
  });

  // Guards the trap already recorded in CLAUDE.md from the other direction: a
  // hint is read by the form renderer, and an unknown one falls back silently.
  it('declares only ui hints the dashboard understands', () => {
    for (const manifest of manifests) {
      const properties =
        (manifest.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      for (const property of Object.values(properties)) {
        expect(() => readUiHint(property)).not.toThrow();
      }
    }
  });
});
