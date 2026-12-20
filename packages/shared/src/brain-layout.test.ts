import { describe, expect, it } from 'vitest';
import { BRAIN_RADII, layoutBrain, type BrainEdge, type BrainSeed } from './brain-layout.js';

function seeds(): BrainSeed[] {
  const out: BrainSeed[] = [];
  for (let i = 0; i < 40; i += 1) {
    out.push({ id: `tool:t${i}`, kind: 'tool', title: `t${i}`, group: ['media', 'social', 'ai'][i % 3]!, createdAt: '2026-01-01T00:00:00.000Z' });
  }
  for (let i = 0; i < 60; i += 1) {
    out.push({ id: `doc:d${i}`, kind: 'doc', title: `d${i}`, group: ['adr', 'tools', 'docs'][i % 3]!, createdAt: '2026-01-01T00:00:00.000Z' });
  }
  for (let i = 0; i < 12; i += 1) {
    out.push({ id: `f${i}`, kind: 'fact', title: `f${i}`, group: 'memory', createdAt: `2026-02-${String(i + 1).padStart(2, '0')}T00:00:00.000Z` });
  }
  return out;
}

function edgesFor(nodes: BrainSeed[]): BrainEdge[] {
  const edges: BrainEdge[] = [];
  nodes.forEach((_, i) => {
    edges.push([i, (i * 7 + 3) % nodes.length, 0.6]);
    edges.push([i, (i * 13 + 5) % nodes.length, 0.3]);
  });
  return edges;
}

describe('layoutBrain', () => {
  it('is deterministic', () => {
    const nodes = seeds();
    expect(layoutBrain(nodes, edgesFor(nodes))).toEqual(layoutBrain(nodes, edgesFor(nodes)));
  });

  it('produces finite positions inside the shell', () => {
    const nodes = seeds();
    for (const [x, y, z] of layoutBrain(nodes, edgesFor(nodes))) {
      expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)).toBe(true);
      expect(Math.hypot(x / BRAIN_RADII.x, y / BRAIN_RADII.y, z / BRAIN_RADII.z)).toBeLessThanOrEqual(1.0001);
    }
  });

  it('adding a memory moves nothing that was already there', () => {
    const nodes = seeds();
    const edges = edgesFor(nodes);
    const before = layoutBrain(nodes, edges);

    const grown: BrainSeed[] = [...nodes, { id: 'new', kind: 'fact', title: 'new', group: 'memory', createdAt: '2026-03-01T00:00:00.000Z' }];
    const newIndex = grown.length - 1;
    const after = layoutBrain(grown, [...edges, [newIndex, 0, 0.8], [newIndex, 45, 0.7]]);

    expect(after.slice(0, nodes.length)).toEqual(before);
  });

  it('keeps tools in front and documentation behind', () => {
    const nodes = seeds();
    const positions = layoutBrain(nodes, edgesFor(nodes));
    const mean = (kind: string) => {
      const zs = positions.filter((_, i) => nodes[i]!.kind === kind).map((p) => p[2]);
      return zs.reduce((a, b) => a + b, 0) / zs.length;
    };
    expect(mean('tool')).toBeGreaterThan(0.5);
    expect(mean('doc')).toBeLessThan(-0.5);
  });

  it('puts memories nearer the centre than the structure', () => {
    const nodes = seeds();
    const positions = layoutBrain(nodes, edgesFor(nodes));
    const radius = (kind: string) => {
      const rs = positions.filter((_, i) => nodes[i]!.kind === kind).map(([x, y, z]) => Math.hypot(x, y, z));
      return rs.reduce((a, b) => a + b, 0) / rs.length;
    };
    expect(radius('fact')).toBeLessThan(radius('doc'));
    expect(radius('fact')).toBeLessThan(radius('tool'));
  });
});
