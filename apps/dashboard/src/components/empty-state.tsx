import type { ReactNode } from 'react';
import clsx from 'clsx';

/**
 * The "nothing here" panel. Promoted out of the dashboard home page, which had
 * the only copy, so an empty list reads the same wherever it appears.
 */
export function EmptyState({
  message,
  action,
  icon,
  className,
}: {
  message: string;
  action?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div className={clsx('px-4 py-8 text-center', className)}>
      {icon ? <div className="mb-3 flex justify-center text-text-faint">{icon}</div> : null}
      <p className="text-sm text-text-dim">{message}</p>
      {action ? <div className="mt-2 text-xs">{action}</div> : null}
    </div>
  );
}
