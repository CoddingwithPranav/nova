'use client';

import { useCallback, useRef, useState } from 'react';
import type { WorkflowGraph } from '@homelab/shared';

/**
 * Undo/redo over whole-graph snapshots.
 *
 * A graph is small — a few hundred nodes at most — so snapshotting is simpler
 * and more obviously correct than an inverse-operation log, which has to get
 * every operation's inverse right to avoid corrupting the document.
 *
 * The canvas commits once per drag rather than once per frame, so undo steps
 * back through the moves you made rather than through every intermediate pixel.
 */
const MAX_HISTORY = 50;

export interface GraphHistory {
  graph: WorkflowGraph;
  /** Replaces the graph and pushes the previous state onto the undo stack. */
  commit: (next: WorkflowGraph | ((previous: WorkflowGraph) => WorkflowGraph)) => void;
  /** Discards history, e.g. after loading a saved workflow. */
  reset: (next: WorkflowGraph) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  dirty: boolean;
  markClean: () => void;
}

export function useGraphHistory(initial: WorkflowGraph): GraphHistory {
  const [graph, setGraph] = useState(initial);
  const [past, setPast] = useState<WorkflowGraph[]>([]);
  const [future, setFuture] = useState<WorkflowGraph[]>([]);
  const [dirty, setDirty] = useState(false);
  const graphRef = useRef(graph);
  graphRef.current = graph;

  const commit = useCallback(
    (next: WorkflowGraph | ((previous: WorkflowGraph) => WorkflowGraph)) => {
      const previous = graphRef.current;
      const resolved = typeof next === 'function' ? next(previous) : next;
      setPast((stack) => [...stack, previous].slice(-MAX_HISTORY));
      // Any new edit invalidates the redo branch, as in every editor.
      setFuture([]);
      setGraph(resolved);
      setDirty(true);
    },
    [],
  );

  const reset = useCallback((next: WorkflowGraph) => {
    setGraph(next);
    setPast([]);
    setFuture([]);
    setDirty(false);
  }, []);

  const undo = useCallback(() => {
    setPast((stack) => {
      const previous = stack.at(-1);
      if (!previous) return stack;
      setFuture((forward) => [graphRef.current, ...forward].slice(0, MAX_HISTORY));
      setGraph(previous);
      setDirty(true);
      return stack.slice(0, -1);
    });
  }, []);

  const redo = useCallback(() => {
    setFuture((stack) => {
      const next = stack[0];
      if (!next) return stack;
      setPast((back) => [...back, graphRef.current].slice(-MAX_HISTORY));
      setGraph(next);
      setDirty(true);
      return stack.slice(1);
    });
  }, []);

  return {
    graph,
    commit,
    reset,
    undo,
    redo,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    dirty,
    markClean: () => setDirty(false),
  };
}
