'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ShieldCheck, ShieldOff } from 'lucide-react';
import { api } from '@/lib/api';

/**
 * Whether Nova asks before a call that spends — or just goes ahead.
 *
 * A lab setting, so the voice socket, a typed turn and every browser follow
 * the same switch. Lit in the accent when on, because it takes a safety gate
 * away and must never be on without anyone noticing. Choices between accounts
 * or options are still asked: they are questions, not approvals.
 */
export function AutoApproveSwitch({ compact = false }: { compact?: boolean } = {}) {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['lab-settings'], queryFn: () => api.settings.lab.get() });
  const on = settings.data?.nova.autoApprove ?? false;

  const toggle = useMutation({
    mutationFn: (next: boolean) => api.settings.lab.update({ nova: { autoApprove: next } }),
    onSuccess: (next) => queryClient.setQueryData(['lab-settings'], next),
  });

  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={!settings.data || toggle.isPending}
      onClick={() => toggle.mutate(!on)}
      title={
        on
          ? 'Nova runs tools without asking first. Click to be asked again.'
          : 'Nova asks before anything that spends quota or publishes. Click to let her go ahead on her own.'
      }
      className={clsx(
        compact ? 'grid size-8 shrink-0 place-items-center rounded-full transition-colors disabled:opacity-50' : 'flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-50',
        on ? 'bg-signal/15 text-signal hover:bg-signal/25' : 'text-text-dim hover:bg-panel-raised/70 hover:text-text',
      )}
    >
      {on ? <ShieldOff size={14} aria-hidden /> : <ShieldCheck size={14} aria-hidden />}
      {compact ? <span className="sr-only">{on ? 'Auto-approve on' : 'Asks first'}</span> : on ? 'Auto-approve on' : 'Asks first'}
    </button>
  );
}
