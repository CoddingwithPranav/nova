'use client';

import clsx from 'clsx';
import { GitFork, X } from 'lucide-react';
import type { ToolChoice } from '@homelab/shared';
import { Button } from '@/components/ui/button';

/**
 * Several tools would do. Which one?
 *
 * The sibling of `ConfirmCard`, and deliberately the same species: the turn is
 * blocked while it is on screen, it declines itself after ten minutes, and it
 * is released by the same teardown. Only the answer differs — a tool id instead
 * of a yes.
 *
 * **Picking is also authorising.** The tool chosen here runs without a second
 * card, which is why each row names what it costs: asking "which one?" and then
 * "are you sure?" for one action is what would make a chooser worse than no
 * chooser at all.
 *
 * Everything shown comes off the manifest rather than from the model, so a row
 * cannot claim a tool is free, healthy, or real because the model believed it
 * was.
 */
export function ChooseCard({
  purpose,
  options,
  onChoose,
}: {
  purpose: string;
  options: ToolChoice[];
  onChoose: (toolId: string | null) => void;
}) {
  return (
    <div className="mx-auto w-full max-w-3xl rounded-md border border-signal-dim bg-signal/5 px-4 py-3">
      <div className="mb-2 flex items-start gap-2">
        <GitFork className="mt-0.5 h-4 w-4 shrink-0 text-signal" aria-hidden />
        <p className="min-w-0 text-sm text-text">
          {purpose ? `More than one tool can do that: ${purpose}` : 'More than one tool can do that.'}
        </p>
      </div>

      <ul className="space-y-1">
        {options.map((option, index) => (
          <li key={option.toolId}>
            {/* The whole row is the button. A row with a button in the corner
                makes the operator aim at the corner. */}
            <button
              type="button"
              autoFocus={index === 0}
              onClick={() => onChoose(option.toolId)}
              className="flex w-full items-baseline gap-2 rounded-xl border border-line-bright/50 bg-panel px-2.5 py-2 text-left hover:border-signal focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-signal"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-text">{option.name}</span>
                <span className="mt-0.5 block truncate text-[11px] text-text-dim">
                  {option.description}
                </span>
                <span className="tabular mt-0.5 block truncate text-[11px] text-text-faint">
                  {option.toolId} · {option.cost}
                </span>
              </span>

              {option.health && option.health !== 'HEALTHY' ? (
                <span
                  className={clsx(
                    'shrink-0 rounded-sm border px-1.5 py-0.5 text-[10px]',
                    option.health === 'UNAVAILABLE'
                      ? 'border-state-failed text-state-failed'
                      : 'border-state-cancelled text-state-cancelled',
                  )}
                  title="Its last health check said so"
                >
                  {option.health.toLowerCase()}
                </span>
              ) : null}
            </button>
          </li>
        ))}
      </ul>

      <div className="mt-2 flex items-center justify-end">
        {/* Not a cancel. It tells Nova none of these is right, so she asks what
            would be — which is a different and more useful answer than silence. */}
        <Button variant="ghost" size="sm" icon={<X className="h-3 w-3" />} onClick={() => onChoose(null)}>
          None of these
        </Button>
      </div>
    </div>
  );
}
