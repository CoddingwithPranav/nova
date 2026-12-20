'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { BrainGraph } from '@homelab/shared';
import { OrbScene, type NovaState } from '@homelab/nova-visual';
import { api } from '@/lib/api';
import { useGestures } from '../gestures/gesture-provider';
import { onBrainSignal } from './brain-signals';
import { NeuronCard } from './neuron-card';

/**
 * The hologram — Nova's memory in the shape of a JARVIS display.
 *
 * It reads the same graph as the brain view (`GET /nova/memory/graph`, one
 * cached query), so every point and every ring segment is something she
 * holds. The drawing is `OrbScene` in `@homelab/nova-visual` — the same class
 * the phone runs in its WebView — and this component is its React host: the
 * query, the gestures, the hover label and the `NeuronCard`.
 *
 * **Its neurons can be read, as the brain's can**: hovering names one,
 * clicking it — or holding a pointing finger on it — opens the same
 * `NeuronCard`, lights its connections and holds the globe still while it is
 * open.
 */
export function Orb({
  state,
  level,
  zoom,
  bare = false,
}: {
  /**
   * The globe alone, as the phone's home draws it (`NovaVisual` with no
   * graph): no neurons, no hover, no readout — just Nova and her state.
   */
  bare?: boolean;
  state: NovaState;
  /** Microphone amplitude, 0-1, while listening. */
  level: number;
  /** Camera distance, when a gesture is driving it. */
  zoom: number | null;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const hoverRef = useRef<HTMLDivElement>(null);
  const reticleRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<OrbScene | null>(null);
  const graphRef = useRef<BrainGraph | null>(null);
  const queryClient = useQueryClient();
  const { pointerRef, describe } = useGestures();

  const [selected, setSelected] = useState<string | null>(null);
  const brain = useQuery({
    queryKey: ['nova', 'brain'],
    queryFn: () => api.nova.brain(),
    staleTime: 60_000,
    enabled: !bare,
  });

  // ── The scene: built once ────────────────────────────────────────────────
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const scene = new OrbScene(
      mount,
      reticleRef.current,
      {
        onSelect: (index) => setSelected(index >= 0 ? (graphRef.current?.nodes[index]?.id ?? null) : null),
        // Written straight to the DOM: hover changes at pointer speed, and a
        // React render per change would be the most expensive thing on the page.
        onHover: (index) => {
          const label = hoverRef.current;
          if (!label) return;
          const node = index >= 0 ? graphRef.current?.nodes[index] : undefined;
          if (label.textContent !== (node?.title ?? '')) label.textContent = node?.title ?? '';
          label.style.opacity = node ? '1' : '0';
          mount.style.cursor = node ? 'pointer' : '';
          const at = node ? scene.screenOf(index) : null;
          if (at) label.style.transform = `translate(${at.x}px, ${at.y - 14}px) translate(-50%, -100%)`;
        },
      },
      () => pointerRef.current,
      // The web draws the orb as light over the page — no ground, no box.
      { transparent: true },
    );
    sceneRef.current = scene;
    scene.setGraph(graphRef.current);

    const unsubscribe = onBrainSignal((signal) => {
      if (signal.type === 'fire') scene.fire(signal.ids);
      else void queryClient.invalidateQueries({ queryKey: ['nova', 'brain'] });
    });

    return () => {
      unsubscribe();
      scene.dispose();
      sceneRef.current = null;
    };
  }, [queryClient, pointerRef]);

  // ── The graph and the live inputs, into the loop ────────────────────────
  useEffect(() => {
    const graph = bare ? null : (brain.data ?? null);
    graphRef.current = graph;
    sceneRef.current?.setGraph(graph);
  }, [brain.data, bare]);

  useEffect(() => {
    sceneRef.current?.setLive(state, level, zoom);
  }, [state, level, zoom]);

  // Pointing is how a hand aims here, as in the brain view.
  useEffect(() => (bare ? undefined : describe('point', 'Aim — hold on a neuron')), [describe, bare]);

  /** From the card: travel along a synapse, or close. */
  const selectById = (id: string | null) => {
    sceneRef.current?.focus(id);
    setSelected(id);
  };

  return (
    <div className="absolute inset-0 overflow-hidden">
      <div ref={mountRef} className="absolute inset-0" aria-hidden />

      {/* The hovered neuron's name, placed by the loop. */}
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

      {bare ? null : <OrbReadout state={state} graph={brain.data ?? null} />}
      {!bare && selected ? <NeuronCard id={selected} onSelect={selectById} onClose={() => selectById(null)} /> : null}
    </div>
  );
}

/**
 * The readout in the corner, in the films' register: small uppercase,
 * tracked out, bracketed. It is the legend for what the rings encode, so the
 * numbers are the real ones.
 */
function OrbReadout({ state, graph }: { state: NovaState; graph: BrainGraph | null }) {
  const counts = { fact: 0, tool: 0, doc: 0 };
  const categories = new Set<string>();
  for (const node of graph?.nodes ?? []) {
    counts[node.kind] += 1;
    if (node.kind === 'tool') categories.add(node.group);
  }

  const rows: [string, string][] = [
    ['State', state],
    ['Memories · core', String(counts.fact)],
    ['Capabilities · segments', `${counts.tool} / ${categories.size}`],
    ['Knowledge · ticks', String(counts.doc)],
    ['Synapses', String(graph?.edges.length ?? 0)],
  ];

  return (
    <div className="pointer-events-none absolute left-3 top-3 border-l border-t border-signal/60 py-1.5 pl-2.5 pr-3 text-[10px] uppercase tracking-[0.18em] text-signal">
      <p className="mb-1 text-text">Nova · memory core</p>
      <dl className="grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-text-faint">{label}</dt>
            <dd className="tabular text-right">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
