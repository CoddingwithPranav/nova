'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import clsx from 'clsx';
import { X } from 'lucide-react';

/**
 * A dialog on the native `<dialog>` element.
 *
 * `showModal()` gives focus trapping, inertness of the page behind, and Escape
 * handling from the platform rather than from a dependency — which is the whole
 * reason this file is twenty lines instead of a component library.
 */
export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  size = 'md',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** `screen` fills the whole viewport, edge to edge — the gateway's remote browser. */
  size?: 'sm' | 'md' | 'lg' | 'full' | 'screen';
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    // Escape fires `cancel`; route it through the same close path as everything
    // else so the caller's state cannot drift from the element's.
    const onCancel = (event: Event) => {
      event.preventDefault();
      onClose();
    };
    dialog.addEventListener('cancel', onCancel);
    return () => dialog.removeEventListener('cancel', onCancel);
  }, [onClose]);

  return (
    <dialog
      ref={ref}
      aria-label={title}
      onClick={(event) => {
        // Clicking the backdrop lands on the dialog itself, never on a child.
        if (event.target === ref.current) onClose();
      }}
      className={clsx(
        'panel bg-panel p-0 text-text backdrop:bg-ink/80',
        size === 'screen' ? 'm-0 flex h-dvh max-h-none w-screen max-w-none flex-col rounded-none' : 'm-auto w-[calc(100vw-1.5rem)]',
        size === 'sm' && 'sm:max-w-md',
        size === 'md' && 'sm:max-w-2xl',
        size === 'lg' && 'sm:max-w-5xl',
        size === 'full' && 'sm:max-w-[min(96vw,80rem)]',
      )}
    >
      <header className="flex items-start justify-between gap-4 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="truncate font-display text-sm font-bold tracking-tight text-text">
            {title}
          </h2>
          {subtitle ? <div className="eyebrow mt-1 truncate">{subtitle}</div> : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="grid size-7 shrink-0 place-items-center rounded-full -mr-1 shrink-0 text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-text"
        >
          <X size={15} strokeWidth={1.75} />
        </button>
      </header>

      <div className={size === 'screen' ? 'min-h-0 flex-1 overflow-hidden' : 'max-h-[calc(100vh-12rem)] overflow-auto'}>{children}</div>

      {footer ? (
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
          {footer}
        </footer>
      ) : null}
    </dialog>
  );
}
