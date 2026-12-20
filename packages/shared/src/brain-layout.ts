import { z } from 'zod';

/**
 * Where each of Nova's neurons sits.
 *
 * Nova's memory drawn as a brain: every `fact` she was told is a neuron, every
 * tool she can run is one, and every documentation page she has read is one.
 * Synapses are the nearest neighbours by meaning, from the same embeddings
 * `recall` searches — so what is drawn connected is what she would actually
 * recall together.
 *
 * Pure, and in `shared` rather than the dashboard, because the property that
 * matters is one only a test can hold: **adding a memory moves nothing else**.
 * A layout that re-relaxed the whole graph on every `remember` would shuffle
 * the brain each time Nova learned something, and the new neuron — the one
 * thing worth watching — would be lost in the motion.
 *
 * So there are two passes. The *structure* (tools and docs) is relaxed once,
 * deterministically from the ids, and only changes when a reindex changes it.
 * *Facts* are then placed one at a time, oldest first, at the centroid of what
 * they connect to, pulled toward the centre — and never moved again.
 */

export const BRAIN_KINDS = ['fact', 'tool', 'doc'] as const;
export type BrainKind = (typeof BRAIN_KINDS)[number];

export const brainNodeSchema = z.object({
  id: z.string(),
  kind: z.enum(BRAIN_KINDS),
  title: z.string(),
  /** A tool's category, a doc's folder, or `memory`. What a lobe is made of. */
  group: z.string(),
  x: z.number(),
  y: z.number(),
  z: z.number(),
  createdAt: z.string(),
});
export type BrainNode = z.infer<typeof brainNodeSchema>;

/** `[from, to, strength]` — indices into `nodes`, strength 0..1 (1 = identical). */
export const brainEdgeSchema = z.tuple([z.number().int(), z.number().int(), z.number()]);
export type BrainEdge = z.infer<typeof brainEdgeSchema>;

export const brainGraphSchema = z.object({
  /** Changes whenever a node is added or removed, so a client rebuilds only then. */
  version: z.string(),
  nodes: z.array(brainNodeSchema),
  edges: z.array(brainEdgeSchema),
});
export type BrainGraph = z.infer<typeof brainGraphSchema>;

export const brainNeuronSchema = z.object({
  id: z.string(),
  kind: z.enum(BRAIN_KINDS),
  title: z.string(),
  group: z.string(),
  source: z.string(),
  content: z.string(),
  /** How many chunks a doc neuron is made of; 1 otherwise. */
  parts: z.number().int(),
  createdAt: z.string(),
  neighbours: z.array(z.object({ id: z.string(), title: z.string(), kind: z.enum(BRAIN_KINDS) })),
});
export type BrainNeuron = z.infer<typeof brainNeuronSchema>;

/** A node before it has a place. `createdAt` orders facts; ISO strings sort. */
export interface BrainSeed {
  id: string;
  kind: BrainKind;
  title: string;
  group: string;
  createdAt: string;
}

/**
 * The brain's outer shape: an ellipsoid a little wider than it is tall and
 * longer front to back than wide, which is enough to read as a brain at a
 * glance without modelling one.
 */
export const BRAIN_RADII = { x: 4.2, y: 3.1, z: 3.6 } as const;

/** The hippocampus-ish core where memories sit, as a fraction of the shell. */
const FACT_CORE = 0.35;
const RELAX_ITERATIONS = 140;
const SPRING_LENGTH = 0.9;
const REPEL_RADIUS = 1.1;
const ANCHOR_PULL = 0.06;

/** FNV-1a — a stable number from an id, so a layout is reproducible anywhere. */
export function hashId(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** mulberry32 — a seeded generator, so each node's jitter is its own. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Vec = [number, number, number];

/**
 * A lobe's direction on the shell.
 *
 * Tools are the frontal lobe (+z), documentation the back (−z), and a group's
 * place inside its hemisphere comes from its name. Hashing rather than
 * enumerating means a new category lands somewhere of its own without
 * shifting the lobes that were already there.
 */
function lobeDirection(kind: BrainKind, group: string): Vec {
  const random = rng(hashId(`${kind}:${group}`));
  const theta = random() * Math.PI * 2;
  // Within ~65° of the hemisphere's pole, so lobes stay on their own side.
  const spread = 0.25 + random() * 0.85;
  const lateral: Vec = [Math.cos(theta) * Math.sin(spread), Math.sin(theta) * Math.sin(spread) * 0.8, 0];
  const forward = Math.cos(spread) * (kind === 'tool' ? 1 : -1);
  return [lateral[0], lateral[1], forward];
}

/** Pushes a point back inside the shell and out of the memory core. */
function constrain(p: Vec): void {
  const r = Math.hypot(p[0] / BRAIN_RADII.x, p[1] / BRAIN_RADII.y, p[2] / BRAIN_RADII.z);
  if (r === 0) return;
  // Structure lives in the cortex: between 55% and 100% of the shell.
  const clamped = Math.min(1, Math.max(0.55, r));
  if (clamped !== r) {
    const k = clamped / r;
    p[0] *= k;
    p[1] *= k;
    p[2] *= k;
  }
}

/**
 * Places every node.
 *
 * `edges` are index pairs into `seeds`. The result is in the same order as the
 * input, so edge indices remain valid against it.
 */
export function layoutBrain(seeds: readonly BrainSeed[], edges: readonly BrainEdge[]): Vec[] {
  const positions: Vec[] = seeds.map(() => [0, 0, 0]);
  const structural: number[] = [];
  const facts: number[] = [];

  seeds.forEach((seed, index) => (seed.kind === 'fact' ? facts : structural).push(index));

  // ── Seed the structure near its lobe ──────────────────────────────────────
  const anchors: Vec[] = seeds.map(() => [0, 0, 0]);
  for (const index of structural) {
    const seed = seeds[index]!;
    const [dx, dy, dz] = lobeDirection(seed.kind, seed.group);
    anchors[index] = [dx * BRAIN_RADII.x * 0.85, dy * BRAIN_RADII.y * 0.85, dz * BRAIN_RADII.z * 0.85];
    const random = rng(hashId(seed.id));
    const depth = 0.7 + random() * 0.3;
    const jitter = 0.9;
    positions[index] = [
      dx * BRAIN_RADII.x * depth + (random() - 0.5) * jitter * 2,
      dy * BRAIN_RADII.y * depth + (random() - 0.5) * jitter * 2,
      dz * BRAIN_RADII.z * depth + (random() - 0.5) * jitter * 2,
    ];
    constrain(positions[index]!);
  }

  // ── Relax the structure: springs along synapses, repulsion between all ────
  const isStructural = new Uint8Array(seeds.length);
  for (const index of structural) isStructural[index] = 1;
  const springs = edges.filter(([a, b]) => isStructural[a] && isStructural[b]);

  const force: Vec[] = seeds.map(() => [0, 0, 0]);
  for (let step = 0; step < RELAX_ITERATIONS; step += 1) {
    const cooling = 1 - step / RELAX_ITERATIONS;
    for (const index of structural) force[index] = [0, 0, 0];

    for (let i = 0; i < structural.length; i += 1) {
      const a = structural[i]!;
      const pa = positions[a]!;
      for (let j = i + 1; j < structural.length; j += 1) {
        const b = structural[j]!;
        const pb = positions[b]!;
        const dx = pa[0] - pb[0];
        const dy = pa[1] - pb[1];
        const dz = pa[2] - pb[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= REPEL_RADIUS * REPEL_RADIUS) continue;
        const d = Math.sqrt(d2) || 0.01;
        const push = ((REPEL_RADIUS - d) / d) * 0.5;
        const fa = force[a]!;
        const fb = force[b]!;
        fa[0] += dx * push;
        fa[1] += dy * push;
        fa[2] += dz * push;
        fb[0] -= dx * push;
        fb[1] -= dy * push;
        fb[2] -= dz * push;
      }
    }

    for (const [a, b, strength] of springs) {
      const pa = positions[a]!;
      const pb = positions[b]!;
      const dx = pb[0] - pa[0];
      const dy = pb[1] - pa[1];
      const dz = pb[2] - pa[2];
      const d = Math.hypot(dx, dy, dz) || 0.01;
      const pull = ((d - SPRING_LENGTH) / d) * 0.05 * (0.5 + strength);
      const fa = force[a]!;
      const fb = force[b]!;
      fa[0] += dx * pull;
      fa[1] += dy * pull;
      fa[2] += dz * pull;
      fb[0] -= dx * pull;
      fb[1] -= dy * pull;
      fb[2] -= dz * pull;
    }

    for (const index of structural) {
      const p = positions[index]!;
      const f = force[index]!;
      // A weak tether to its lobe. Synapses cross lobes — a tool is described
      // in a doc — and without this they fold the brain into one ball.
      const anchor = anchors[index]!;
      f[0] += (anchor[0] - p[0]) * ANCHOR_PULL;
      f[1] += (anchor[1] - p[1]) * ANCHOR_PULL;
      f[2] += (anchor[2] - p[2]) * ANCHOR_PULL;
      // A cap per step, so one crowded corner cannot fling a node across.
      const magnitude = Math.hypot(f[0], f[1], f[2]);
      const limit = 0.3 * cooling + 0.02;
      const k = magnitude > limit ? limit / magnitude : 1;
      p[0] += f[0] * k;
      p[1] += f[1] * k;
      p[2] += f[2] * k;
      constrain(p);
    }
  }

  // ── Facts, one at a time, never moved again ───────────────────────────────
  const neighbours = new Map<number, number[]>();
  for (const [a, b] of edges) {
    (neighbours.get(a) ?? neighbours.set(a, []).get(a)!).push(b);
    (neighbours.get(b) ?? neighbours.set(b, []).get(b)!).push(a);
  }

  const placed = new Uint8Array(seeds.length);
  for (const index of structural) placed[index] = 1;

  const ordered = [...facts].sort((a, b) => {
    const left = seeds[a]!;
    const right = seeds[b]!;
    return left.createdAt === right.createdAt
      ? left.id.localeCompare(right.id)
      : left.createdAt.localeCompare(right.createdAt);
  });

  for (const index of ordered) {
    positions[index] = placeFact(seeds[index]!, (neighbours.get(index) ?? []).filter((n) => placed[n]).map((n) => positions[n]!));
    placed[index] = 1;
  }

  return positions;
}

/**
 * Where a new memory goes, given what it connects to.
 *
 * Halfway from the centroid of its (already placed) neighbours toward the
 * core, plus its own jitter — so a memory about publishing leans toward the
 * publishing tools, but every memory still reads as living in the middle.
 * Exported because the dashboard uses it to predict a neuron's place before
 * the server's graph arrives.
 */
export function placeFact(seed: Pick<BrainSeed, 'id'>, neighbours: readonly Vec[]): Vec {
  const random = rng(hashId(seed.id));
  let cx = 0;
  let cy = 0;
  let cz = 0;
  if (neighbours.length > 0) {
    for (const [x, y, z] of neighbours) {
      cx += x;
      cy += y;
      cz += z;
    }
    cx /= neighbours.length;
    cy /= neighbours.length;
    cz /= neighbours.length;
  }

  const pull = 0.3;
  const core = FACT_CORE;
  // A point inside the core's ellipsoid, uniform-ish.
  const theta = random() * Math.PI * 2;
  const phi = Math.acos(random() * 2 - 1);
  const r = Math.cbrt(random());
  return [
    cx * pull + Math.sin(phi) * Math.cos(theta) * r * BRAIN_RADII.x * core,
    cy * pull + Math.sin(phi) * Math.sin(theta) * r * BRAIN_RADII.y * core,
    cz * pull + Math.cos(phi) * r * BRAIN_RADII.z * core,
  ];
}
