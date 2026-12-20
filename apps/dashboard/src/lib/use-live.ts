'use client';

import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { keysToInvalidate } from '@homelab/shared';
import type { JobStreamEvent, SystemMetrics } from '@homelab/shared';
import { API_URL } from './api';

/** How many samples the vitals sparklines keep. At the 2s tick that is ~2min. */
const TRACE_LENGTH = 60;

export interface VitalsTrace {
  cpu: number[];
  memory: number[];
  gpu: number[];
}

/**
 * One EventSource for machine metrics, shared by every consumer through the
 * provider below — the API samples once regardless of how many panels watch.
 */
export function useSystemStream(): { metrics: SystemMetrics | null; trace: VitalsTrace; connected: boolean } {
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [connected, setConnected] = useState(false);
  const [trace, setTrace] = useState<VitalsTrace>({ cpu: [], memory: [], gpu: [] });

  useEffect(() => {
    const source = new EventSource(`${API_URL}/system/stream`, { withCredentials: true });

    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.onmessage = (event) => {
      const next = JSON.parse(event.data) as SystemMetrics;
      setMetrics(next);
      setTrace((previous) => ({
        cpu: push(previous.cpu, next.cpu.usagePercent),
        memory: push(previous.memory, next.memory.usedPercent),
        gpu: push(previous.gpu, next.gpus[0]?.utilizationPercent ?? 0),
      }));
    };

    return () => source.close();
  }, []);

  return { metrics, trace, connected };
}

function push(series: number[], value: number): number[] {
  const next = [...series, value];
  return next.length > TRACE_LENGTH ? next.slice(next.length - TRACE_LENGTH) : next;
}

/**
 * Reconciles job events into the query cache instead of refetching, so a
 * progress bar advancing costs one SSE frame rather than a round trip.
 */
export function useJobStream(): { connected: boolean; lastEvent: JobStreamEvent | null } {
  const queryClient = useQueryClient();
  const [connected, setConnected] = useState(false);
  const [lastEvent, setLastEvent] = useState<JobStreamEvent | null>(null);
  const pendingInvalidate = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Every event type seen since the coalescing timer was last armed.
   *
   * A set rather than the newest type: the timer is re-armed on each event,
   * and keeping only the last one meant a burst threw away what the earlier
   * events asked for — see `keysToInvalidate`.
   */
  const pendingTypes = useRef<Set<JobStreamEvent['type']>>(new Set());

  useEffect(() => {
    const source = new EventSource(`${API_URL}/jobs/stream`, { withCredentials: true });

    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.onmessage = (event) => {
      const parsed = JSON.parse(event.data) as JobStreamEvent;
      setLastEvent(parsed);

      if (parsed.type === 'job.progress') {
        patchJob(queryClient, parsed.jobId, {
          progress: parsed.progress,
          // The caption under the bar. Carried by the frame, so it costs
          // nothing extra and survives until the next report.
          ...(parsed.message === undefined ? {} : { progressMessage: parsed.message }),
        });
        return;
      }

      if (parsed.type === 'job.status') {
        patchJob(queryClient, parsed.jobId, { status: parsed.status });
      }

      // Any other transition changes counts and terminal fields the stream
      // does not carry, so refetch — coalesced to avoid a burst of requests.
      scheduleRefresh(parsed.type);

      function scheduleRefresh(type: JobStreamEvent['type']): void {
        pendingTypes.current.add(type);
        if (pendingInvalidate.current) clearTimeout(pendingInvalidate.current);
        pendingInvalidate.current = setTimeout(() => {
          const types = [...pendingTypes.current];
          pendingTypes.current.clear();
          for (const key of keysToInvalidate(types)) {
            void queryClient.invalidateQueries({ queryKey: [key] });
          }
        }, 250);
      }
    };

    return () => {
      source.close();
      if (pendingInvalidate.current) clearTimeout(pendingInvalidate.current);
    };
  }, [queryClient]);

  return { connected, lastEvent };
}

type JobPatch = { progress?: number; status?: string; progressMessage?: string };

type JobRow = Record<string, unknown>;
type JobPage = { jobs: JobRow[] };
/** The jobs list is paginated, so its cache entry holds pages, not rows. */
type InfiniteJobs = { pages: JobPage[]; pageParams: unknown[] };

function isInfinite(value: unknown): value is InfiniteJobs {
  return typeof value === 'object' && value !== null && Array.isArray((value as InfiniteJobs).pages);
}

/**
 * Applies one event to every cached copy of the job.
 *
 * Written into the cache rather than triggering a refetch, so a progress bar
 * advancing costs one SSE frame. It has to understand both cache shapes: the
 * jobs list is an infinite query holding pages, while the overview holds a
 * single page — and silently missing one of them is a list that never moves.
 */
function patchJob(
  queryClient: ReturnType<typeof useQueryClient>,
  jobId: string,
  patch: JobPatch,
): void {
  const applyToRows = (rows: JobRow[]): JobRow[] =>
    rows.map((job) => (job['id'] === jobId ? { ...job, ...patch } : job));

  queryClient.setQueriesData({ queryKey: ['jobs'] }, (previous: unknown) => {
    if (isInfinite(previous)) {
      return {
        ...previous,
        pages: previous.pages.map((page) => ({ ...page, jobs: applyToRows(page.jobs) })),
      };
    }
    const page = previous as JobPage | undefined;
    return page?.jobs ? { ...page, jobs: applyToRows(page.jobs) } : previous;
  });

  queryClient.setQueryData<Record<string, unknown>>(['job', jobId], (previous) =>
    previous ? { ...previous, ...patch } : previous,
  );
}
