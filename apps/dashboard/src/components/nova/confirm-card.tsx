'use client';

import { Check, X, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { PendingConfirm } from './use-nova';

/**
 * The authority gate, as the operator sees it.
 *
 * The turn is blocked while this is on screen — the loop is holding its
 * Antigravity account and awaiting an answer — so it says what will be spent
 * before it asks. An unanswered gate declines itself after ten minutes, which
 * is the safe direction: nothing has been spent yet.
 */
export function ConfirmCard({
  pending,
  onAnswer,
}: {
  pending: PendingConfirm;
  onAnswer: (approved: boolean) => void;
}) {
  return (
    <div className="mx-auto w-full max-w-3xl rounded-md border border-signal-dim bg-signal/5 px-4 py-3">
      <div className="mb-2 flex items-start gap-2">
        <Zap className="mt-0.5 h-4 w-4 shrink-0 text-signal" />
        <div className="min-w-0">
          <p className="text-sm text-text">{pending.summary}</p>
          <p className="mt-1 text-[11px] text-text-dim">{pending.cost}</p>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" icon={<X className="h-3 w-3" />} onClick={() => onAnswer(false)}>
          No
        </Button>
        <Button
          variant="primary"
          size="sm"
          icon={<Check className="h-3 w-3" />}
          onClick={() => onAnswer(true)}
          autoFocus
        >
          Go ahead
        </Button>
      </div>
    </div>
  );
}
