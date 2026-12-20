'use client';

import type { ResizablePanel } from './use-resizable-panel';

/**
 * The grab strip between a panel and the canvas.
 *
 * Four pixels wide but with a larger invisible hit area, because a 4px target
 * is a fair-weather target — the visible line is the affordance, the padding
 * is what makes it usable. It highlights on hover, focus and drag, so keyboard
 * users can see where they are.
 */
export function ResizeHandle({
  panel,
  direction,
  className = '',
}: {
  panel: ResizablePanel;
  direction: 'horizontal' | 'vertical';
  className?: string;
}) {
  const vertical = direction === 'horizontal';

  return (
    <div
      {...panel.handleProps}
      className={[
        // A gutter between glass panels: clear until a pointer finds it, then
        // a short grip in the middle, the signal while dragging.
        'group relative flex shrink-0 touch-none items-center justify-center focus-visible:outline-none',
        vertical ? 'w-2 cursor-col-resize' : 'h-2 cursor-row-resize',
        className,
      ].join(' ')}
    >
      <span
        aria-hidden
        className={[
          'block rounded-full transition-colors',
          vertical ? 'h-10 w-1' : 'h-1 w-10',
          panel.dragging ? 'bg-signal' : 'bg-transparent group-hover:bg-line-bright group-focus-visible:bg-signal',
        ].join(' ')}
      />
      {/* Widens the hit area to a comfortable 9px without moving the layout. */}
      <span
        aria-hidden
        className={
          vertical
            ? 'absolute inset-y-0 -left-1 -right-1 block'
            : 'absolute inset-x-0 -top-1 -bottom-1 block'
        }
      />
    </div>
  );
}
