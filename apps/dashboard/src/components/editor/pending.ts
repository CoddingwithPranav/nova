'use client';

import { useEffect, useRef } from 'react';
import { useQueries } from '@tanstack/react-query';
import { isTerminalStatus, type ArtifactDto, type CaptionItem, type JobDto, type MediaItem, type PendingItem } from '@homelab/shared';
import { addItem, captionsFromWords, ensureTrack, failPending, findItem, resolvePending, updateItem, wordsFromSegments } from '@homelab/timeline';
import { api } from '@/lib/api';
import type { EditorApi } from './use-editor';
import { probeOf } from './media';

/**
 * What a pending item's `plan` may carry (docs/editor.md):
 * - `expect`: the kind of file the last job should produce;
 * - `next`: a second job to start when this one finishes, with the first
 *   job's file filled into `field` — Extend is a last frame, then a clip.
 */
export interface PendingPlan {
  expect: MediaItem['mediaKind'];
  /** What the clip is made from — kept on it as `origin`, so it can be regenerated. */
  prompt?: string;
  camera?: string;
  voice?: string;
  toolId?: string;
  input?: Record<string, unknown>;
  scene?: number;
  next?: { toolId: string; input: Record<string, unknown>; field: string; fromKind: MediaItem['mediaKind'] };
}

/** A plan's recipe as the resolved clip's `origin`, when it has one. */
function originOf(plan: Record<string, unknown>): { origin?: MediaItem['origin'] } {
  if (typeof plan['prompt'] !== 'string' || !plan['prompt']) return {};
  const text = (key: string) => (typeof plan[key] === 'string' && plan[key] ? { [key]: plan[key] as string } : {});
  return {
    origin: {
      prompt: (plan['prompt'] as string).slice(0, 4000),
      ...text('camera'),
      ...text('voice'),
      ...text('toolId'),
      ...(plan['input'] && typeof plan['input'] === 'object' ? { input: plan['input'] as Record<string, unknown> } : {}),
      ...(typeof plan['scene'] === 'number' ? { scene: plan['scene'] } : {}),
    },
  };
}

const KIND: Record<MediaItem['mediaKind'], ArtifactDto['kind']> = { video: 'VIDEO', audio: 'AUDIO', image: 'IMAGE' };

/** The job's file of `kind` — never a `*_thumbnail`/poster when a real one exists (pickAsset's rule). */
export function pickArtifact(job: JobDto, kind: MediaItem['mediaKind']): ArtifactDto | null {
  const matching = (job.artifacts ?? []).filter((a) => a.kind === KIND[kind]);
  return matching.find((a) => !/thumbnail|poster/i.test(a.filename)) ?? matching[0] ?? null;
}

/**
 * Watches every pending item's current job and lands its result: the next
 * step started, or the file placed as media, or the failure shown on the
 * item. The jobs are ordinary Jobs, so closing the tab loses nothing — the
 * item keeps its job ids and this picks them up on the next open.
 */
export function usePendingJobs(editor: EditorApi, onError: (message: string) => void): void {
  const pending = editor.timeline.items.filter((i): i is PendingItem => i.type === 'pending' && !i.error && i.jobIds.length > 0);
  const watched = pending.map((p) => ({ itemId: p.id, jobId: p.jobIds[p.jobIds.length - 1]! }));
  const jobs = useQueries({
    queries: watched.map((w) => ({
      queryKey: ['jobs', w.jobId],
      queryFn: () => api.jobs.get(w.jobId),
      refetchInterval: (query: { state: { data?: JobDto } }) => (query.state.data && isTerminalStatus(query.state.data.status) ? false : 2500),
    })),
  });
  const handled = useRef(new Set<string>());
  const apply = editor.apply;
  const timelineRef = useRef(editor.timeline);
  timelineRef.current = editor.timeline;

  const signature = jobs.map((j) => `${j.data?.id}:${j.data?.status}`).join('|');
  useEffect(() => {
    jobs.forEach((query, index) => {
      const job = query.data;
      const watch = watched[index];
      // Keyed by finish time too, so a retried job lands again when it finishes again.
      const key = `${job?.id}:${job?.finishedAt}`;
      if (!job || !watch || !isTerminalStatus(job.status) || handled.current.has(key)) return;
      handled.current.add(key);
      void land(watch.itemId, job);
    });

    async function land(itemId: string, job: JobDto): Promise<void> {
      const item = findItem(timelineRef.current, itemId);
      if (!item || item.type !== 'pending') return;
      const plan = item.plan as unknown as PendingPlan;
      if (job.status !== 'COMPLETED') {
        apply((t) => failPending(t, itemId, job.error ?? `The job was ${job.status.toLowerCase()}`));
        return;
      }
      if (plan.next) {
        const from = pickArtifact(job, plan.next.fromKind);
        if (!from) {
          apply((t) => failPending(t, itemId, `The first step made no ${plan.next!.fromKind}`));
          return;
        }
        try {
          const next = await api.jobs.create(plan.next.toolId, { ...plan.next.input, [plan.next.field]: { artifactId: from.id } });
          const { next: _done, ...rest } = plan;
          apply((t) => updateItem(t, itemId, { jobIds: [...item.jobIds, next.id], plan: rest } as Partial<PendingItem>));
        } catch (error) {
          apply((t) => failPending(t, itemId, (error as Error).message));
        }
        return;
      }
      const artifact = pickArtifact(job, plan.expect);
      if (!artifact) {
        apply((t) => failPending(t, itemId, `The job finished but made no ${plan.expect}`));
        return;
      }
      const probe = plan.expect === 'image' ? null : await probeOf(artifact.id).catch(() => null);
      const fps = timelineRef.current.fps;
      const sourceDurationInFrames = probe?.durationSeconds ? Math.max(1, Math.round(probe.durationSeconds * fps)) : undefined;
      const fit = item.plan['fit'] === 'slot' ? ('slot' as const) : undefined;
      const volume = typeof item.plan['volume'] === 'number' ? (item.plan['volume'] as number) : undefined;
      const caption = typeof item.plan['caption'] === 'string' ? (item.plan['caption'] as CaptionItem['preset']) : null;
      apply((t) => {
        let next = resolvePending(t, itemId, { assetId: artifact.id, mediaKind: plan.expect, ...(sourceDurationInFrames ? { sourceDurationInFrames } : {}), label: artifact.filename, ...originOf(item.plan), ...(fit ? { fit } : {}), ...(volume !== undefined ? { volume } : {}) });
        // A voice line whose words are known captions itself as it lands:
        // the words spread over the clip's real length, no transcription job.
        const landed = findItem(next, itemId);
        if (caption && landed && landed.type === 'media' && typeof item.plan['prompt'] === 'string') {
          const fps = next.fps;
          const words = wordsFromSegments([{ start: landed.from / fps, end: (landed.from + landed.durationInFrames) / fps, text: item.plan['prompt'] as string }]);
          const ensured = ensureTrack(next, 'caption');
          next = ensured.timeline;
          for (const c of captionsFromWords(words, { fps, trackId: ensured.trackId, maxWords: 3, preset: caption })) next = addItem(next, c);
        }
        return next;
      });
      // A generated file belongs to a job the retention rules may sweep; the
      // editor keeps what it holds (the API does too, on the next autosave).
      void api.artifacts.keep([artifact.id]).catch(() => onError('Could not keep the generated file'));
    }
    // `signature` captures every change that matters in `jobs`.
  }, [signature]);
}

/**
 * "Try again" on a failed pending item. Usually the job's own retry — but an
 * Extend whose frame step failed is re-queued with `lastFrame`: its old input
 * seeked to a timestamp past the picture's end, and retrying the same input
 * fails the same way ("ffmpeg produced no output file").
 */
export async function retryPending(editor: EditorApi, item: PendingItem, invalidate: (jobId: string) => Promise<void>): Promise<void> {
  const last = item.jobIds[item.jobIds.length - 1];
  const plan = item.plan as unknown as PendingPlan;
  if (!last) return;
  const job = await api.jobs.get(last);
  const input = (job.input ?? {}) as Record<string, unknown>;
  if (item.kind === 'extend' && plan.next && job.toolId === 'ffmpeg' && input['operation'] === 'extractFrame') {
    const { atSeconds: _at, ...rest } = input;
    const fresh = await api.jobs.create('ffmpeg', { ...rest, operation: 'lastFrame' });
    editor.apply((t) => updateItem(t, item.id, { jobIds: [...item.jobIds.slice(0, -1), fresh.id], error: undefined } as Partial<PendingItem>));
    return;
  }
  await api.jobs.retry(last);
  await invalidate(last);
  editor.apply((t) => updateItem(t, item.id, { error: undefined } as Partial<PendingItem>));
}
