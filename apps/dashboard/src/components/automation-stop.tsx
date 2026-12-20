'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Play, Square } from 'lucide-react';
import { api } from '@/lib/api';
import { useConfirm } from './ui/confirm';
import { useToast } from './ui/toast';

/**
 * The emergency stop: on every page, in the gauge rail, next to Nova.
 *
 * Stopping is the one automation action that is never a question of taste —
 * it cancels real work in flight — so it always confirms first, unlike the
 * reversible, harmless `AutoApproveSwitch` beside it. Resuming only lets new
 * work through again; it never resurrects what stop cancelled.
 */
export function StopAllButton() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const settings = useQuery({ queryKey: ['lab-settings'], queryFn: () => api.settings.lab.get() });
  const on = settings.data?.automation.enabled ?? true;

  const stop = useMutation({
    mutationFn: () => api.automation.stop(),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['lab-settings'] });
      toast.success(`Stopped. Cancelled ${result.cancelledRuns} run(s) and ${result.cancelledJobs} job(s).`);
    },
    onError: () => toast.error('Could not stop automations.'),
  });

  const resume = useMutation({
    mutationFn: () => api.automation.resume(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['lab-settings'] });
      toast.success('Automations resumed.');
    },
    onError: () => toast.error('Could not resume automations.'),
  });

  if (!on) {
    return (
      <button
        type="button"
        disabled={resume.isPending}
        onClick={() => resume.mutate()}
        title="New work is paused. Click to let automations run again."
        className="flex h-9 items-center gap-1.5 whitespace-nowrap rounded-full border border-state-failed/30 bg-state-failed/12 px-4 text-[13px] font-semibold text-state-failed transition-colors hover:bg-state-failed/22 disabled:opacity-45 pointer-coarse:min-h-11"
      >
        <Play size={14} aria-hidden />
        Automations paused — Resume
      </button>
    );
  }

  const onClick = async () => {
    const confirmed = await confirm({
      title: 'Stop all automations?',
      body: 'Every run and job in flight right now will be cancelled, and no schedule or new job will start until you resume. This cannot be undone for what is cancelled.',
      confirmLabel: 'Stop everything',
      danger: true,
    });
    if (confirmed) stop.mutate();
  };

  return (
    <button
      type="button"
      disabled={!settings.data || stop.isPending}
      onClick={onClick}
      title="Cancel every run and job in flight, and stop new work from starting."
      className={clsx(
        'glass flex h-9 items-center gap-1.5 whitespace-nowrap rounded-full px-4 text-[13px] font-semibold text-text-dim transition-colors hover:border-state-failed/50 hover:bg-state-failed/12 hover:text-state-failed disabled:opacity-45 pointer-coarse:min-h-11',
      )}
    >
      <Square size={14} aria-hidden />
      Stop all automations
    </button>
  );
}
