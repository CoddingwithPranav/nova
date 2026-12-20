import type { PerformanceOverview } from '@homelab/shared';

import type { ThemeColors } from '@/theme/tokens';

/**
 * What the home-screen widgets draw, as pure functions of the lab's data and
 * the theme's tokens — no React, no native module — so the drawing is tested
 * here and the widget files only lay it out.
 *
 * The orb and brain *widgets* animate natively (`modules/nova-widgets`,
 * frames flipped by the launcher); the SVGs here draw their launcher previews.
 * `brainPoints` is what both are fed.
 */

/** The brain as the widget needs it: positions and kinds, nothing else. */
export interface BrainPoints {
  /** `z` too: the animated brain widget turns the cloud in 3D. */
  nodes: Array<{ x: number; y: number; z: number; kind: 'fact' | 'tool' | 'doc' }>;
  edges: Array<[number, number]>;
  counts: { fact: number; tool: number; doc: number };
}

export type OrbState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'waiting';

const esc = (value: string) => value.replace(/[<>&"]/g, '');

/**
 * The orb: a core in the signal colour with a soft glow, two rings, and — for
 * the states that are doing something — an arc that reads as motion.
 */
export function orbSvg(colors: ThemeColors, state: OrbState, size = 160): string {
  const c = size / 2;
  const core = size * 0.2;
  const signal = esc(colors.signal);
  const accent = state === 'waiting' ? esc(colors.state.waiting) : signal;
  const arc =
    state === 'idle'
      ? ''
      : `<circle cx="${c}" cy="${c}" r="${size * 0.42}" fill="none" stroke="${accent}" stroke-width="${size * 0.02}" stroke-linecap="round" stroke-dasharray="${size * 0.5} ${size * 2}" transform="rotate(-90 ${c} ${c})"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
<defs>
<radialGradient id="glow" cx="50%" cy="50%" r="50%">
<stop offset="0%" stop-color="${signal}" stop-opacity="0.55"/>
<stop offset="55%" stop-color="${signal}" stop-opacity="0.12"/>
<stop offset="100%" stop-color="${signal}" stop-opacity="0"/>
</radialGradient>
<radialGradient id="core" cx="40%" cy="35%" r="70%">
<stop offset="0%" stop-color="${esc(colors.text)}" stop-opacity="0.9"/>
<stop offset="45%" stop-color="${signal}"/>
<stop offset="100%" stop-color="${esc(colors.signalDim)}"/>
</radialGradient>
</defs>
<circle cx="${c}" cy="${c}" r="${c}" fill="url(#glow)"/>
<circle cx="${c}" cy="${c}" r="${size * 0.34}" fill="none" stroke="${signal}" stroke-opacity="0.35" stroke-width="${size * 0.008}"/>
<circle cx="${c}" cy="${c}" r="${size * 0.28}" fill="none" stroke="${signal}" stroke-opacity="0.2" stroke-width="${size * 0.006}" stroke-dasharray="${size * 0.02} ${size * 0.03}"/>
${arc}
<circle cx="${c}" cy="${c}" r="${core}" fill="url(#core)"/>
</svg>`;
}

/** At most this many neurons and links: a widget is a bitmap with a size budget. */
export const BRAIN_MAX_NODES = 300;
export const BRAIN_MAX_EDGES = 400;

/**
 * The graph the API serves (`/nova/memory/graph`), reduced to what a widget
 * draws: an even sample of neurons, the links between those kept, and the
 * counts of everything.
 */
export function brainPoints(graph: {
  nodes: Array<{ x: number; y: number; z?: number; kind: 'fact' | 'tool' | 'doc' }>;
  edges: Array<[number, number, number]>;
}): BrainPoints {
  const counts = { fact: 0, tool: 0, doc: 0 };
  for (const node of graph.nodes) counts[node.kind] += 1;
  const step = Math.max(1, Math.ceil(graph.nodes.length / BRAIN_MAX_NODES));
  const kept = new Map<number, number>();
  const nodes: BrainPoints['nodes'] = [];
  graph.nodes.forEach((node, index) => {
    if (index % step !== 0) return;
    kept.set(index, nodes.length);
    nodes.push({ x: node.x, y: node.y, z: node.z ?? 0, kind: node.kind });
  });
  const edges: BrainPoints['edges'] = [];
  for (const [from, to] of graph.edges) {
    const a = kept.get(from);
    const b = kept.get(to);
    if (a !== undefined && b !== undefined) edges.push([a, b]);
    if (edges.length >= BRAIN_MAX_EDGES) break;
  }
  return { nodes, edges, counts };
}

/** The brain from the front: each neuron by its stored x/y, coloured by what it is. */
export function brainSvg(colors: ThemeColors, brain: BrainPoints, width = 320, height = 160): string {
  const pad = 10;
  const xs = brain.nodes.map((node) => node.x);
  const ys = brain.nodes.map((node) => node.y);
  const [minX, maxX] = [Math.min(...xs, 0), Math.max(...xs, 1)];
  const [minY, maxY] = [Math.min(...ys, 0), Math.max(...ys, 1)];
  const scale = Math.min((width - pad * 2) / (maxX - minX || 1), (height - pad * 2) / (maxY - minY || 1));
  const offsetX = (width - (maxX - minX) * scale) / 2;
  const offsetY = (height - (maxY - minY) * scale) / 2;
  // y up in the scene, y down in SVG.
  const at = (node: { x: number; y: number }) => [
    offsetX + (node.x - minX) * scale,
    height - (offsetY + (node.y - minY) * scale),
  ];
  const tint = { fact: esc(colors.signal), tool: esc(colors.category.ai), doc: esc(colors.textDim) };
  const lines = brain.edges
    .map(([a, b]) => {
      const [x1, y1] = at(brain.nodes[a]!);
      const [x2, y2] = at(brain.nodes[b]!);
      return `<line x1="${x1!.toFixed(1)}" y1="${y1!.toFixed(1)}" x2="${x2!.toFixed(1)}" y2="${y2!.toFixed(1)}"/>`;
    })
    .join('');
  const dots = brain.nodes
    .map((node) => {
      const [x, y] = at(node);
      const r = node.kind === 'fact' ? 2.6 : 1.8;
      return `<circle cx="${x!.toFixed(1)}" cy="${y!.toFixed(1)}" r="${r}" fill="${tint[node.kind]}" fill-opacity="${node.kind === 'doc' ? 0.6 : 0.95}"/>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><g stroke="${esc(colors.lineBright)}" stroke-opacity="0.45" stroke-width="0.6">${lines}</g>${dots}</svg>`;
}

export interface PerformanceSummary {
  views: number;
  /** Against the period before; null when there is nothing to compare with. */
  change: number | null;
  posts: number;
  platforms: Array<{ platform: string; views: number; posts: number }>;
  daily: number[];
  top: string | null;
}

/** The overview the Performance tab reads, reduced to a widget's worth. */
export function performanceSummary(overview: PerformanceOverview): PerformanceSummary {
  const views = overview.platforms.reduce((sum, entry) => sum + entry.views, 0);
  const before = overview.platforms.reduce((sum, entry) => sum + entry.previous.views, 0);
  const length = Math.max(0, ...overview.platforms.map((entry) => entry.daily.length));
  const daily = Array.from({ length }, (_, index) =>
    overview.platforms.reduce((sum, entry) => sum + (entry.daily[index]?.views ?? 0), 0),
  );
  return {
    views,
    change: before > 0 ? (views - before) / before : null,
    posts: overview.totalPosts,
    platforms: overview.platforms
      .filter((entry) => entry.posts > 0 || entry.views > 0)
      .sort((a, b) => b.views - a.views)
      .map((entry) => ({ platform: entry.platform, views: entry.views, posts: entry.posts })),
    daily,
    top: overview.top[0]?.title ?? null,
  };
}

/** Views as a person says them: 1234 → "1.2K". */
export function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}

/** The daily views as a line with a soft fill under it. */
export function sparklineSvg(colors: ThemeColors, values: number[], width = 300, height = 56): string {
  const signal = esc(colors.signal);
  if (values.length < 2) return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`;
  const max = Math.max(...values, 1);
  const points = values.map((value, index) => [
    (index / (values.length - 1)) * width,
    height - 4 - (value / max) * (height - 8),
  ]);
  const path = points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x!.toFixed(1)} ${y!.toFixed(1)}`).join(' ');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<path d="${path} L${width} ${height} L0 ${height} Z" fill="${signal}" fill-opacity="0.14"/>
<path d="${path}" fill="none" stroke="${signal}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
</svg>`;
}
