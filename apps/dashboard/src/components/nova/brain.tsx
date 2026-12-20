'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { BrainGraph } from '@homelab/shared';
import { api } from '@/lib/api';
import { useGestureBinding, useGestures } from '../gestures/gesture-provider';
import { BrainScene, radialOf } from '@homelab/nova-visual';
import { onBrainSignal } from './brain-signals';
import { NeuronCard } from './neuron-card';
import type { NovaState } from './use-nova';

/**
 * Nova's memory, drawn as the brain it is.
 *
 * Every neuron is something real: a fact she was told (the bright core), a
 * tool she can run (the front lobes), a page of the lab's documentation she
 * has read (the back). Synapses join what is near in meaning — the same
 * embeddings `recall` searches — so a neuron that lights when she answers is
 * one she actually used.
 *
 * It grows. `remember` sends a signal, the graph is re-read, and whatever id
 * is new is born where the layout puts it — nothing else moves, which is the
 * property `brain-layout.ts` exists to hold.
 */
export function Brain({ state, level, zoom }: { state: NovaState; level: number; zoom: number | null }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const reticleRef = useRef<HTMLDivElement>(null);
  const hoverRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<BrainScene | null>(null);
  const graphRef = useRef<BrainGraph | null>(null);
  const knownRef = useRef<Set<string> | null>(null);
  const queryClient = useQueryClient();
  const { pointerRef, describe } = useGestures();

  const [selected, setSelected] = useState<string | null>(null);
  const [born, setBorn] = useState<{ title: string; at: number } | null>(null);

  const brain = useQuery({
    queryKey: ['nova', 'brain'],
    queryFn: () => api.nova.brain(),
    staleTime: 60_000,
  });

  // ── The scene: built once ────────────────────────────────────────────────
  useEffect(() => {
    const mount = mountRef.current;
    const reticle = reticleRef.current;
    if (!mount || !reticle) return;

    const scene = new BrainScene(
      mount,
      reticle,
      {
        onSelect: (index) => setSelected(graphRef.current?.nodes[index]?.id ?? null),
        // Called every frame while something is hovered, so the label rides
        // the camera rather than being left where the neuron used to be.
        onHover: (index) => {
          const label = hoverRef.current;
          if (!label) return;
          const node = graphRef.current?.nodes[index];
          // Written straight to the DOM: hover changes at pointer speed, and
          // a React render per change would be the most expensive thing here.
          if (label.textContent !== (node?.title ?? '')) label.textContent = node?.title ?? '';
          label.style.opacity = node ? '1' : '0';
          const at = node ? scene.screenOf(index) : null;
          if (at) label.style.transform = `translate(${at.x}px, ${at.y - 18}px) translate(-50%, -100%)`;
        },
      },
      () => pointerRef.current,
      // The web draws the brain over the page — no ground, no box.
      { transparent: true },
    );
    sceneRef.current = scene;

    const unsubscribe = onBrainSignal((signal) => {
      if (signal.type === 'fire') scene.fire(signal.ids);
      else void queryClient.invalidateQueries({ queryKey: ['nova', 'brain'] });
    });

    return () => {
      unsubscribe();
      scene.dispose();
      sceneRef.current = null;
    };
  }, [pointerRef, queryClient]);

  // ── The graph: rebuilt only when its version changes ────────────────────
  useEffect(() => {
    const scene = sceneRef.current;
    const graph = brain.data;
    if (!scene || !graph || graphRef.current?.version === graph.version) return;

    const known = knownRef.current;
    const now = scene.now();
    const fresh: string[] = [];

    // First sight grows the whole brain outward from its core, in about two
    // seconds; afterwards only what is new is born.
    scene.setGraph(graph, (id, index) => {
      if (!known) return now + 0.2 + radialOf(graph.nodes[index]!) * 1.8;
      if (known.has(id)) return -1000;
      fresh.push(id);
      return now;
    });

    graphRef.current = graph;
    knownRef.current = new Set(graph.nodes.map((node) => node.id));

    const newest = graph.nodes.filter((node) => fresh.includes(node.id) && node.kind === 'fact').at(-1);
    if (newest) {
      setBorn({ title: newest.title, at: Date.now() });
      scene.fire([newest.id]);
    }
  }, [brain.data]);

  // ── Live inputs, into the loop ───────────────────────────────────────────
  useEffect(() => {
    sceneRef.current?.setLive(state, level, zoom);
  }, [state, level, zoom]);

  useEffect(() => {
    if (!born) return;
    const timer = setTimeout(() => setBorn(null), 5000);
    return () => clearTimeout(timer);
  }, [born]);

  // Pointing is how a hand aims here; say so where the vocabulary is listed.
  useEffect(() => describe('point', 'Aim — hold on a neuron'), [describe]);
  useEffect(() => describe('clamp', 'Zoom the brain'), [describe]);

  const selectById = (id: string | null) => {
    const scene = sceneRef.current;
    const graph = graphRef.current;
    if (!scene || !graph) return;
    scene.select(id ? graph.nodes.findIndex((node) => node.id === id) : -1);
  };

  const step = (direction: 1 | -1) => {
    const scene = sceneRef.current;
    const graph = graphRef.current;
    if (!scene || !graph || graph.nodes.length === 0) return;
    const current = selected ? graph.nodes.findIndex((node) => node.id === selected) : -1;
    if (current < 0) {
      // Nothing chosen: start with the newest memory, the thing most worth seeing.
      const facts = graph.nodes
        .map((node, index) => ({ node, index }))
        .filter(({ node }) => node.kind === 'fact')
        .sort((a, b) => b.node.createdAt.localeCompare(a.node.createdAt));
      scene.select(facts[0]?.index ?? 0);
      return;
    }
    const around = scene.neighboursOf(current);
    if (around.length === 0) return;
    // Walk the synapses: right follows the strongest, left the weakest.
    scene.select(direction === 1 ? around[0]! : around[around.length - 1]!);
  };

  const counts = brain.data ? countKinds(brain.data) : null;

  return (
    <div className="absolute inset-0 overflow-hidden">
      <div ref={mountRef} className="absolute inset-0 cursor-crosshair" aria-hidden />

      {/* The hovered neuron's name, placed by the scene. */}
      <div
        ref={hoverRef}
        className="pointer-events-none absolute left-0 top-0 max-w-56 truncate rounded-2xl border border-line-bright/50 bg-panel px-2 py-0.5 text-[11px] text-text opacity-0 transition-opacity"
        aria-hidden
      />

      {/* A pointing finger's reticle, with its dwell filling as a ring. */}
      <div
        ref={reticleRef}
        className="pointer-events-none absolute left-0 top-0 opacity-0"
        style={{ willChange: 'transform' }}
        aria-hidden
      >
        <svg width="44" height="44" viewBox="0 0 44 44" className="-translate-x-1/2 -translate-y-1/2">
          <circle cx="22" cy="22" r="18" fill="none" className="stroke-line-bright" strokeWidth="1.5" />
          <circle
            cx="22"
            cy="22"
            r="18"
            fill="none"
            className="stroke-signal"
            strokeWidth="2.5"
            strokeDasharray="113.1"
            style={{ strokeDashoffset: 'calc(113.1 * (1 - var(--dwell, 0)))' }}
            transform="rotate(-90 22 22)"
          />
          <circle cx="22" cy="22" r="2" className="fill-signal" />
        </svg>
      </div>

      {/* What the brain is made of, and the legend for its colours. */}
      {counts ? (
        <ul className="pointer-events-none absolute left-3 top-3 space-y-0.5 text-[11px] text-text-dim">
          <Legend swatch="bg-signal" label={`${counts.fact} memories`} />
          <Legend swatch="bg-trace-gpu" label={`${counts.tool} capabilities`} />
          <Legend swatch="bg-trace-memory" label={`${counts.doc} pages of knowledge`} />
        </ul>
      ) : null}

      {brain.isError ? (
        <p className="absolute inset-x-0 top-1/2 text-center text-sm text-text-faint">Could not read Nova&apos;s memory.</p>
      ) : brain.data && brain.data.nodes.length === 0 ? (
        <p className="absolute inset-x-0 top-1/2 px-6 text-center text-sm text-text-faint">
          Nothing indexed yet. Reindex her memory, or tell her something to remember.
        </p>
      ) : null}

      {born ? (
        <p
          key={born.at}
          role="status"
          className="pointer-events-none absolute left-1/2 top-3 max-w-[70%] -translate-x-1/2 truncate rounded-sm border border-signal bg-panel px-3 py-1 text-xs text-text"
        >
          New memory: {born.title}
        </p>
      ) : null}

      <NeighbourSwipe onStep={step} />
      {selected ? <NeuronCard id={selected} onSelect={selectById} onClose={() => selectById(null)} /> : null}
    </div>
  );
}

/**
 * Swipes walk the synapses while the brain is showing.
 *
 * A component of its own so the binding is pushed on mount and popped on
 * unmount — the page underneath gets its page-turning back when the brain
 * closes, which is what the binding stack is for.
 */
function NeighbourSwipe({ onStep }: { onStep: (direction: 1 | -1) => void }) {
  useGestureBinding('swipeRight', 'Strongest connection', () => onStep(1));
  useGestureBinding('swipeLeft', 'Weakest connection', () => onStep(-1));
  return null;
}

function Legend({ swatch, label }: { swatch: string; label: string }) {
  return (
    <li className="flex items-center gap-1.5">
      <span className={`size-2 rounded-full ${swatch}`} aria-hidden />
      <span className="tabular">{label}</span>
    </li>
  );
}

function countKinds(graph: BrainGraph) {
  const counts = { fact: 0, tool: 0, doc: 0 };
  for (const node of graph.nodes) counts[node.kind] += 1;
  return counts;
}
