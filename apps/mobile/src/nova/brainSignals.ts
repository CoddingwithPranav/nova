/**
 * What the orb and brain are told between renders — the phone's copy of the
 * dashboard's `brain-signals.ts`. The controller lives outside React, so this
 * is a plain listener set rather than a store.
 */
export type BrainSignal = { type: 'fire'; ids: string[] };

const listeners = new Set<(signal: BrainSignal) => void>();

export function signalBrain(signal: BrainSignal): void {
  for (const listener of listeners) listener(signal);
}

export function onBrainSignal(listener: (signal: BrainSignal) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
