'use client';

import { createElement, useState, type ReactNode } from 'react';
import { IDEAS_STORYBOARD_TOOL_ID, isTerminalStatus, type ContentIdea, type Storyboard } from '@homelab/shared';
import { api } from '@/lib/api';
import { MakeItDialog } from './make-it-dialog';

/**
 * The idea's storyboard, planned now if nobody has (docs/ideas-studio.md):
 * an `ideas.storyboard` Job the API then files on the idea from the job's
 * own output. Shared by *Make a video* and the editor's *Use in this video*.
 */
export async function ensureStoryboard(idea: ContentIdea, onStatus: (text: string) => void): Promise<Storyboard> {
  if (idea.storyboard) return idea.storyboard;
  onStatus('Planning the scenes…');
  let job = await api.jobs.create(IDEAS_STORYBOARD_TOOL_ID, {
    title: idea.title,
    ...(idea.hook ? { hook: idea.hook } : {}),
    ...(idea.story || idea.videoPrompt ? { story: [idea.story, idea.videoPrompt].filter(Boolean).join('\n\n') } : {}),
    shots: 5,
    totalSeconds: 30,
    aspect: '9:16',
  });
  while (!isTerminalStatus(job.status)) {
    await new Promise((r) => setTimeout(r, 2000));
    job = await api.jobs.get(job.id);
    onStatus(job.status === 'QUEUED' ? (job.blockedReason ?? 'Waiting for Antigravity…') : (job.progressMessage ?? 'Planning the scenes…'));
  }
  if (job.status !== 'COMPLETED') throw new Error(job.error ?? 'The scenes could not be planned');
  const saved = await api.ideas.saveStoryboard(idea.id, { jobId: job.id });
  if (!saved.storyboard) throw new Error('The storyboard could not be read');
  return saved.storyboard;
}

/**
 * "Make a video": opens *Make it in the editor* (`MakeItDialog`), which plans
 * the scenes if needed and builds an editable project whose every scene,
 * voice line and music bed is generated as its own clip. Every idea row, the
 * detail panel and the editor's Script tab use it, so all behave the same.
 * Render `dialog` wherever the hook is used.
 */
export function useMakeVideo(idea: ContentIdea): { making: string | null; make: (fresh?: boolean) => Promise<void>; dialog: ReactNode } {
  const [open, setOpen] = useState<{ fresh: boolean } | null>(null);
  const make = async (fresh = false) => setOpen({ fresh });
  const dialog = open ? createElement(MakeItDialog, { idea, open: true, fresh: open.fresh, onClose: () => setOpen(null) }) : null;
  return { making: null, make, dialog };
}
