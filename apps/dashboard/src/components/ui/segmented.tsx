'use client';

import type { ReactNode } from 'react';
import clsx from 'clsx';

export interface Segment<T extends string> {
  id: T;
  label: ReactNode;
  /** A count beside the label: what is in that view. */
  count?: number | undefined;
  icon?: ReactNode;
  /** Draws the count as a warning — failures, reviews waiting. */
  alert?: boolean;
}

/**
 * The one tab control: a glass track holding pill segments, the chosen one
 * raised. Every tab row in the console was its own — underlines here, filled
 * chips there, a bordered box in the JSON viewer — and none read as the same
 * app as the glass around them. It scrolls sideways inside itself rather than
 * pushing the page wider on a phone.
 */
export function Segmented<T extends string>({
  label,
  segments,
  value,
  onChange,
  size = 'md',
  className,
}: {
  label: string;
  segments: readonly Segment<T>[];
  value: T;
  onChange: (id: T) => void;
  size?: 'sm' | 'md';
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className={clsx(
        'glass flex max-w-full shrink-0 items-center gap-0.5 overflow-x-auto rounded-full p-1 [scrollbar-width:none]',
        size === 'md' ? 'h-10' : 'h-9',
        className,
      )}
    >
      {segments.map((segment) => {
        const active = segment.id === value;
        return (
          <button
            key={segment.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(segment.id)}
            className={clsx(
              'flex shrink-0 items-center gap-1.5 rounded-full border font-semibold whitespace-nowrap transition-[background-color,border-color,color] duration-150 pointer-coarse:min-h-10',
              size === 'md' ? 'h-8 px-3.5 text-[13px]' : 'h-7 px-3 text-xs',
              active
                ? 'border-line-bright/70 bg-panel-raised text-text shadow-[0_1px_3px_rgb(0_0_0/0.25)]'
                : 'border-transparent text-text-dim hover:text-text',
            )}
          >
            {segment.icon}
            {segment.label}
            {segment.count !== undefined ? (
              <span
                className={clsx(
                  'tabular text-xs',
                  segment.alert && segment.count > 0 ? 'text-state-failed' : active ? 'text-signal' : 'text-text-faint',
                )}
              >
                {segment.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
