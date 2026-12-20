'use client';

import clsx from 'clsx';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2, X } from 'lucide-react';
import type { BrainKind } from '@homelab/shared';
import { api } from '@/lib/api';

/**
 * What one neuron holds.
 *
 * Opened by clicking a neuron or holding a pointing finger on it. Its
 * connections are listed and each one travels along the synapse, so the
 * brain can be read by walking it. Only a memory can be forgotten: a doc or
 * tool neuron belongs to the reindex that wrote it (`forget` refuses those in
 * the statement itself).
 */

const KIND_LABELS: Record<BrainKind, string> = {
  fact: 'Memory',
  tool: 'Capability',
  doc: 'Knowledge',
};

const KIND_SWATCH: Record<BrainKind, string> = {
  fact: 'bg-signal',
  tool: 'bg-trace-gpu',
  doc: 'bg-trace-memory',
};

export function NeuronCard({
  id,
  onSelect,
  onClose,
}: {
  id: string;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const neuron = useQuery({
    queryKey: ['nova', 'neuron', id],
    queryFn: () => api.nova.neuron(id),
    staleTime: 60_000,
  });

  const forget = useMutation({
    mutationFn: () => api.nova.forget(id),
    onSuccess: () => {
      onClose();
      void queryClient.invalidateQueries({ queryKey: ['nova', 'brain'] });
      void queryClient.invalidateQueries({ queryKey: ['nova', 'facts'] });
    },
  });

  const data = neuron.data;

  return (
    <section
      aria-label="Neuron"
      className="absolute bottom-3 right-3 top-12 flex w-80 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-2xl border border-line-bright/50 bg-panel"
    >
      <header className="flex items-start gap-2 border-b border-line px-3 py-2">
        <div className="min-w-0 flex-1">
          {data ? (
            <p className="flex items-center gap-1.5 text-[11px] text-text-faint">
              <span className={clsx('size-2 rounded-full', KIND_SWATCH[data.kind])} aria-hidden />
              {KIND_LABELS[data.kind]} · {data.group}
              {data.parts > 1 ? ` · ${data.parts} passages` : ''}
            </p>
          ) : null}
          <h3 className="mt-0.5 font-display text-sm text-text">{data?.title ?? 'Reading…'}</h3>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 rounded-sm p-1 text-text-faint hover:text-text"
          title="Back to the whole brain"
        >
          <X size={14} aria-hidden />
          <span className="sr-only">Close</span>
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {neuron.isError ? (
          <p className="text-sm text-text-faint">This neuron could not be read.</p>
        ) : data ? (
          <>
            <p className="whitespace-pre-wrap text-xs leading-relaxed text-text-dim">{data.content}</p>
            <p className="mt-2 truncate text-[11px] text-text-faint" title={data.source}>
              {data.source} · {new Date(data.createdAt).toLocaleDateString()}
            </p>

            {data.neighbours.length > 0 ? (
              <>
                <h4 className="mt-3 text-[11px] uppercase tracking-wide text-text-faint">Connected to</h4>
                <ul className="mt-1 space-y-px">
                  {data.neighbours.map((other) => (
                    <li key={other.id}>
                      <button
                        type="button"
                        onClick={() => onSelect(other.id)}
                        className="flex w-full items-center gap-2 rounded-sm px-1.5 py-1 text-left text-xs text-text-dim hover:bg-ink hover:text-text"
                      >
                        <span className={clsx('size-1.5 shrink-0 rounded-full', KIND_SWATCH[other.kind])} aria-hidden />
                        <span className="truncate">{other.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </>
        ) : null}
      </div>

      {data?.kind === 'fact' ? (
        <footer className="border-t border-line px-3 py-2">
          <button
            type="button"
            disabled={forget.isPending}
            onClick={() => forget.mutate()}
            className="flex items-center gap-1.5 text-xs text-text-faint hover:text-state-failed disabled:opacity-50"
          >
            <Trash2 size={12} aria-hidden />
            Forget this memory
          </button>
        </footer>
      ) : null}
    </section>
  );
}
