'use client';

import type { ButtonHTMLAttributes, ReactNode } from 'react';
import clsx from 'clsx';

/**
 * The phone's button (apps/mobile/src/components/primitives/Button.tsx) on
 * the web: a pill. `primary` is the signal, filled, with its glow — the one
 * action a view exists for; `default` is glass with a hairline (the phone's
 * `secondary`); `danger` destroys bytes; `ghost` is bare. Smaller than the
 * phone's 50 px on a mouse, the phone's 44 px floor on a finger.
 */
export function Button({
  variant = 'default',
  size = 'md',
  icon,
  children,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'default' | 'primary' | 'danger' | 'ghost';
  size?: 'sm' | 'md';
  icon?: ReactNode;
}) {
  return (
    <button
      type="button"
      {...props}
      className={clsx(
        // The phone's pill (primitives/Button.tsx). A finger needs 44 px; a mouse does not.
        'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full font-semibold',
        'transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.97] pointer-coarse:min-h-11',
        'disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100',
        size === 'sm' ? 'h-8 px-3 text-xs' : 'h-9 px-4 text-[13px]',
        variant === 'default' && 'glass text-text hover:border-signal/60',
        variant === 'primary' &&
          'bg-signal text-ink shadow-[0_4px_14px_-4px_color-mix(in_oklab,var(--color-signal)_60%,transparent)] hover:bg-signal/90 active:bg-signal-dim active:text-text',
        variant === 'danger' && 'bg-state-failed text-ink hover:bg-state-failed/90',
        variant === 'ghost' && 'text-text-dim hover:bg-panel/70 hover:text-text',
        className,
      )}
    >
      {icon}
      {children}
    </button>
  );
}
