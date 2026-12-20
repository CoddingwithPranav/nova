'use client';

import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { PurgePreview, PurgeResult } from '@homelab/shared';
import { Modal } from './ui/modal';
import { Button } from './ui/button';

/**
 * "Delete everything matching this filter."
 *
 * The dangerous sibling of a selection delete: nobody has looked at the rows.
 * So it is a two-step. The dialog asks the server how many match before it
 * offers the button, and the button stays disabled until the word `delete` is
 * typed — a real count and a deliberate keystroke, rather than a number the UI
 * guessed from the page it happens to be showing.
 */
export function PurgeDialog<F>({
  open,
  onClose,
  title,
  noun,
  filter,
  describeFilter,
  preview,
  purge,
  onDone,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Singular; pluralised with an `s`. */
  noun: string;
  filter: F;
  /** How the filter reads in a sentence, e.g. "failed jobs older than 7 days". */
  describeFilter: string;
  preview: (filter: F) => Promise<PurgePreview>;
  purge: (filter: F) => Promise<PurgeResult>;
  onDone: (result: PurgeResult) => void;
  /** Controls that narrow the filter — how old, say — drawn above the sentence they change. */
  children?: React.ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const [matched, setMatched] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Counted afresh every time the dialog opens or the filter changes. A stale
  // count is worse than none: it is the number the operator is deciding on.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setMatched(null);
    setTyped('');
    setError(null);
    preview(filter)
      .then((result) => { if (!cancelled) setMatched(result.matched); })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : 'Could not count them.');
      });
    return () => { cancelled = true; };
  }, [open, filter, preview]);

  const run = useMutation({
    mutationFn: () => purge(filter),
    onSuccess: (result) => { onDone(result); onClose(); },
    onError: (cause: unknown) =>
      setError(cause instanceof Error ? cause.message : 'The purge failed.'),
  });

  const nothingMatches = matched === 0;
  const armed = typed.trim().toLowerCase() === 'delete' && (matched ?? 0) > 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="danger"
            disabled={!armed || run.isPending}
            onClick={() => run.mutate()}
          >
            {run.isPending ? 'Deleting…' : `Delete ${matched ?? 0}`}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-xs text-text-dim">
        {children}
        <p>
          This removes <span className="text-text">{describeFilter}</span>.
        </p>

        {matched === null && !error ? (
          <p className="text-[11px] text-text-faint">Counting…</p>
        ) : null}

        {matched !== null ? (
          nothingMatches ? (
            <p className="text-[11px] text-text-faint">Nothing matches that filter.</p>
          ) : (
            <p className="text-[11px] text-state-failed">
              {matched} {noun}{matched === 1 ? '' : 's'} will be deleted. This cannot be undone.
            </p>
          )
        ) : null}

        {!nothingMatches && matched !== null ? (
          <label className="block space-y-1">
            <span className="text-[11px] text-text-faint">Type “delete” to confirm</span>
            <input
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              className="w-full rounded-xl border border-line-bright/50 bg-ink px-2.5 py-1.5 text-xs text-text focus:border-signal focus:outline-none"
            />
          </label>
        ) : null}

        {error ? <p className="text-[11px] text-state-failed">{error}</p> : null}
      </div>
    </Modal>
  );
}
