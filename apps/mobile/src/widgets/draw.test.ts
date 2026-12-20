import { DEFAULT_THEME_ID, themeById, type PerformanceOverview } from '@homelab/shared';

import { colorsOf } from '@/theme/tokens';

import { BRAIN_MAX_EDGES, BRAIN_MAX_NODES, brainPoints, brainSvg, compact, orbSvg, performanceSummary, sparklineSvg } from './draw';

const colors = colorsOf(themeById(DEFAULT_THEME_ID)!);

describe('the orb', () => {
  it('is drawn in the theme’s signal colour, not a literal one', () => {
    const svg = orbSvg(colors, 'idle');
    expect(svg).toContain(colors.signal);
    expect(svg).not.toContain('stroke-dasharray="80');
  });

  it('shows motion only while she is doing something, in the waiting colour when a review waits', () => {
    expect(orbSvg(colors, 'idle')).not.toMatch(/rotate\(-90/);
    expect(orbSvg(colors, 'speaking')).toMatch(/rotate\(-90/);
    expect(orbSvg(colors, 'waiting')).toContain(colors.state.waiting);
  });
});

describe('the brain', () => {
  const graph = {
    nodes: Array.from({ length: 1000 }, (_, index) => ({ x: index % 50, y: Math.floor(index / 50), kind: (['fact', 'tool', 'doc'] as const)[index % 3]! })),
    edges: Array.from({ length: 2000 }, (_, index) => [index % 1000, (index * 7) % 1000, 0.5] as [number, number, number]),
  };

  it('keeps within a widget’s budget and counts everything', () => {
    const brain = brainPoints(graph);
    expect(brain.nodes.length).toBeLessThanOrEqual(BRAIN_MAX_NODES);
    expect(brain.edges.length).toBeLessThanOrEqual(BRAIN_MAX_EDGES);
    expect(brain.counts).toEqual({ fact: 334, tool: 333, doc: 333 });
    for (const [a, b] of brain.edges) {
      expect(brain.nodes[a]).toBeDefined();
      expect(brain.nodes[b]).toBeDefined();
    }
  });

  it('draws every kept neuron inside the picture', () => {
    const svg = brainSvg(colors, brainPoints(graph), 320, 160);
    const xs = [...svg.matchAll(/cx="([\d.]+)"/g)].map((m) => Number(m[1]));
    const ys = [...svg.matchAll(/cy="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThanOrEqual(320);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...ys)).toBeLessThanOrEqual(160);
  });

  it('draws an empty memory without failing', () => {
    expect(brainSvg(colors, { nodes: [], edges: [], counts: { fact: 0, tool: 0, doc: 0 } })).toContain('<svg');
  });
});

describe('performance', () => {
  const day = (views: number) => ({ date: '2026-09-20', views, likes: 0, comments: 0, followers: null });
  const overview = {
    days: 7,
    totalPosts: 9,
    lastRefreshedAt: null,
    top: [{ title: 'Aloo goes to the moon' }],
    platforms: [
      { platform: 'YOUTUBE', posts: 5, views: 8000, likes: 0, comments: 0, shares: 0, saves: 0, previous: { views: 6000, likes: 0, comments: 0, shares: 0 }, daily: [day(1000), day(7000)] },
      { platform: 'INSTAGRAM', posts: 4, views: 4000, likes: 0, comments: 0, shares: 0, saves: 0, previous: { views: 4000, likes: 0, comments: 0, shares: 0 }, daily: [day(500), day(3500)] },
      { platform: 'TIKTOK', posts: 0, views: 0, likes: 0, comments: 0, shares: 0, saves: 0, previous: { views: 0, likes: 0, comments: 0, shares: 0 }, daily: [] },
    ],
  } as unknown as PerformanceOverview;

  it('sums the week across platforms, against the week before', () => {
    const summary = performanceSummary(overview);
    expect(summary.views).toBe(12000);
    expect(summary.change).toBeCloseTo(0.2);
    expect(summary.daily).toEqual([1500, 10500]);
    expect(summary.top).toBe('Aloo goes to the moon');
  });

  it('lists the platforms that did something, best first', () => {
    expect(performanceSummary(overview).platforms.map((entry) => entry.platform)).toEqual(['YOUTUBE', 'INSTAGRAM']);
  });

  it('says views the way a person does', () => {
    expect(compact(950)).toBe('950');
    expect(compact(12_400)).toBe('12K');
    expect(compact(1_250)).toBe('1.3K');
    expect(compact(3_400_000)).toBe('3.4M');
  });

  it('draws a line only when there are two days to join', () => {
    expect(sparklineSvg(colors, [5])).not.toContain('<path');
    expect(sparklineSvg(colors, [1, 4, 2])).toContain('<path');
  });
});
