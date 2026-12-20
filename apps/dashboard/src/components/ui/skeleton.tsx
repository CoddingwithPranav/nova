import clsx from 'clsx';

/**
 * A placeholder block sized like the thing it stands in for.
 *
 * Reuses `.pulse`, which is already disabled under `prefers-reduced-motion` —
 * a grid of independently throbbing rectangles is exactly what that setting
 * exists to switch off.
 */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={clsx('pulse rounded-2xl bg-panel-raised', className)} />;
}

/** The Files grid while its first page is loading. */
export function FileCardSkeleton() {
  return (
    <li className="panel overflow-hidden">
      <Skeleton className="h-36 w-full rounded-none" />
      <div className="space-y-2 border-t border-line px-3 py-2.5">
        <Skeleton className="h-3 w-3/4" />
        <Skeleton className="h-2.5 w-1/2" />
      </div>
    </li>
  );
}
