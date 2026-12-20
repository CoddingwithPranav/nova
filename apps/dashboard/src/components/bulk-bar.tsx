'use client';

import { Trash2, X } from 'lucide-react';
import { Button } from './ui/button';

/**
 * The strip that appears once rows are ticked.
 *
 * Deliberately part of the filter bar rather than a floating overlay: it must
 * not cover the rows it is about to delete, which is exactly what the operator
 * is checking when they read it.
 */
export function BulkBar({
  count,
  noun,
  onClear,
  onDelete,
  pending = false,
  children,
}: {
  count: number;
  /** Singular; pluralised with an `s` for the label. */
  noun: string;
  onClear: () => void;
  onDelete: () => void;
  pending?: boolean;
  /** Anything else that belongs beside the count — a purge button, usually. */
  children?: React.ReactNode;
}) {
  if (count === 0) return <>{children}</>;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-[11px] text-signal">
        {count} selected
      </span>
      <Button variant="ghost" size="sm" icon={<X size={12} />} onClick={onClear}>
        Clear
      </Button>
      <Button
        variant="danger"
        size="sm"
        icon={<Trash2 size={12} />}
        onClick={onDelete}
        disabled={pending}
      >
        {pending ? 'Deleting…' : `Delete ${count} ${noun}${count === 1 ? '' : 's'}`}
      </Button>
      {children}
    </div>
  );
}

/** The header checkbox: all, none, or a dash for a partial selection. */
export function SelectAllBox({
  allSelected,
  someSelected,
  onToggle,
  label,
}: {
  allSelected: boolean;
  someSelected: boolean;
  onToggle: () => void;
  label: string;
}) {
  return (
    <input
      type="checkbox"
      checked={allSelected}
      // The indeterminate state is a DOM property, not an attribute, so React
      // cannot set it through JSX — it has to be assigned on the node.
      ref={(node) => {
        if (node) node.indeterminate = someSelected && !allSelected;
      }}
      onChange={onToggle}
      aria-label={label}
      className="size-3.5 cursor-pointer accent-signal"
    />
  );
}
