'use client';

/**
 * What Nova's turn tells the brain, without either knowing the other.
 *
 * Events arrive in `applyEvent`, which runs for a typed turn and a spoken one
 * alike and holds no query client. The brain may not be mounted at all — the
 * orb could be showing. So this is a tiny broadcast: the turn announces, and
 * whatever is listening reacts.
 */

type Listener = (signal: BrainSignal) => void;

export type BrainSignal =
  /** These neurons were recalled for the turn: fire them. */
  | { type: 'fire'; ids: string[] }
  /** A memory was written or forgotten: the graph is stale. */
  | { type: 'changed' };

const listeners = new Set<Listener>();

export function signalBrain(signal: BrainSignal): void {
  for (const listener of listeners) listener(signal);
}

export function onBrainSignal(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
