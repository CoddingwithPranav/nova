'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { JobStreamEvent, SystemMetrics } from '@homelab/shared';
import { useJobStream, useSystemStream, type VitalsTrace } from '@/lib/use-live';

interface LiveContextValue {
  metrics: SystemMetrics | null;
  trace: VitalsTrace;
  systemConnected: boolean;
  jobsConnected: boolean;
  /**
   * The most recent job or run event.
   *
   * The stream already carried this and the provider threw it away. Nova's Work
   * column follows a job it started, and re-deriving that from a second
   * EventSource would open a third connection for something already on the wire.
   */
  lastEvent: JobStreamEvent | null;
}

const LiveContext = createContext<LiveContextValue | null>(null);

/**
 * Opens exactly two EventSource connections for the whole app — one for
 * machine metrics, one for job events — and shares them. Mounting the streams
 * per component would open a connection per panel.
 */
export function LiveProvider({ children }: { children: ReactNode }) {
  const { metrics, trace, connected: systemConnected } = useSystemStream();
  const { connected: jobsConnected, lastEvent } = useJobStream();

  return (
    <LiveContext.Provider value={{ metrics, trace, systemConnected, jobsConnected, lastEvent }}>
      {children}
    </LiveContext.Provider>
  );
}

export function useLive(): LiveContextValue {
  const value = useContext(LiveContext);
  if (!value) throw new Error('useLive must be used inside <LiveProvider>');
  return value;
}
