'use client';

import { useEffect, useMemo, useRef } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import type { JobDto, NovaMessageDto } from '@homelab/shared';
import { api } from '@/lib/api';
import { useLive } from '../live-provider';
import type { LiveCall } from './use-nova';

/**
 * Something Nova started: a job, or a whole run.
 *
 * Read from two places, because the results shelf has to outlive the turn. The
 * live turn's calls carry the ref as it happens; after a reload they are gone
 * and only the stored tool messages remain — whose content is the very JSON
 * `run_tool` answered the model with, id included.
 */
export interface StartedRef {
  key: string;
  jobId?: string;
  runId?: string;
}

const STARTERS = new Set(['run_tool', 'run_workflow', 'retry_run']);

/** The shelf's key for a ref — the one the steps list selects by. */
export function refKey(ref: { jobId?: string | undefined; runId?: string | undefined } | undefined): string | null {
  return ref?.runId ? `run:${ref.runId}` : ref?.jobId ? `job:${ref.jobId}` : null;
}

/** Every job and run the conversation started, newest first, deduplicated. */
export function startedRefs(messages: NovaMessageDto[], calls: LiveCall[]): StartedRef[] {
  const seen = new Set<string>();
  const out: StartedRef[] = [];
  const push = (ref: { jobId?: string; runId?: string }) => {
    const key = refKey(ref);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ key, ...ref });
  };

  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const ref = calls[index]?.ref;
    if (ref) push(ref);
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== 'tool' || !message.name || !STARTERS.has(message.name) || !message.content) continue;
    try {
      const parsed = JSON.parse(message.content) as { jobId?: unknown; runId?: unknown };
      push({
        ...(typeof parsed.jobId === 'string' ? { jobId: parsed.jobId } : {}),
        ...(typeof parsed.runId === 'string' ? { runId: parsed.runId } : {}),
      });
    } catch {
      // Not every stored result is JSON — a refusal is prose. Nothing started.
    }
  }
  return out;
}

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

/**
 * The job rows behind a set of ids.
 *
 * No polling: the app-wide job stream is already open, and it invalidates
 * exactly the job it mentions. A refetch interval on top of a live stream is
 * the same data twice, and it would keep the tab busy for a job that finished
 * hours ago.
 *
 * `onSettled` fires when a job this page watched finish goes terminal — that is
 * when the server's follow-up turn is about to write Nova's report, and the
 * page has to go and read it.
 */
export function useJobs(
  jobIds: string[],
  onSettled?: (job: JobDto) => void,
): Map<string, JobDto> {
  const queryClient = useQueryClient();
  const { lastEvent } = useLive();

  const jobs = useQueries({
    queries: jobIds.map((id) => ({
      queryKey: ['nova', 'job', id],
      queryFn: () => api.jobs.get(id),
      staleTime: 30_000,
    })),
  });

  useEffect(() => {
    if (!lastEvent) return;
    const id = 'jobId' in lastEvent && typeof lastEvent.jobId === 'string' ? lastEvent.jobId : null;
    if (id && jobIds.includes(id)) {
      void queryClient.invalidateQueries({ queryKey: ['nova', 'job', id] });
    }
  }, [lastEvent, jobIds, queryClient]);

  const byId = useMemo(() => {
    const map = new Map<string, JobDto>();
    jobIds.forEach((id, index) => {
      const data = jobs[index]?.data;
      if (data) map.set(id, data);
    });
    return map;
    // `jobs` is a fresh array every render; when each row last changed is
    // what matters, and a fixed-length key keeps the deps array one size.
  }, [jobIds, jobs.map((job) => job.dataUpdatedAt).join(',')]);

  // Only a transition seen on this page counts: a job that was already
  // finished when the conversation loaded has nothing new to report.
  const last = useRef(new Map<string, string>());
  useEffect(() => {
    for (const [id, job] of byId) {
      const before = last.current.get(id);
      if (before && !TERMINAL.has(before) && TERMINAL.has(job.status)) onSettled?.(job);
      last.current.set(id, job.status);
    }
  }, [byId, onSettled]);

  return byId;
}
