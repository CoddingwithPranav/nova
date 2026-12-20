'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * Ticking rows in a list, with the behaviour people expect from one.
 *
 * Click to toggle, shift-click to extend a range from the last row touched,
 * a header checkbox for all-or-none, Escape to clear and Delete to act. This
 * was written twice — on the Files page and on the Automation page — before
 * Jobs, Runs and Logs needed it as well; five copies of a keyboard handler is
 * five places for the two to drift apart.
 *
 * The hook owns selection and nothing else. What "delete" means is the page's
 * business, passed in as `onDelete`.
 */
export interface RowSelection {
  selected: ReadonlySet<string>;
  count: number;
  allSelected: boolean;
  isSelected: (id: string) => boolean;
  /** Toggles one row; extends from the last one when shift is held. */
  toggle: (id: string, shiftKey?: boolean) => void;
  toggleAll: () => void;
  clear: () => void;
  /** The ticked ids, in the order the list shows them. */
  ids: string[];
}

export function useRowSelection<T extends { id: string }>(rows: readonly T[]): RowSelection {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const lastClicked = useRef<string | null>(null);

  // A row that has been deleted, or filtered out, must not stay counted — the
  // toolbar would offer to delete nine things when six are on screen, and the
  // request would 404 on the rest.
  const visible = useMemo(() => new Set(rows.map((row) => row.id)), [rows]);
  useEffect(() => {
    setSelected((previous) => {
      const next = new Set([...previous].filter((id) => visible.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [visible]);

  const toggle = useCallback(
    (id: string, shiftKey = false) => {
      setSelected((previous) => {
        const next = new Set(previous);
        const anchor = lastClicked.current;
        // Range selection matters more than it looks: the case it exists for
        // is a screenful of failed jobs from one bad afternoon, and ticking
        // forty boxes individually is the chore the feature removes.
        if (shiftKey && anchor) {
          const from = rows.findIndex((row) => row.id === anchor);
          const to = rows.findIndex((row) => row.id === id);
          if (from !== -1 && to !== -1) {
            for (let index = Math.min(from, to); index <= Math.max(from, to); index += 1) {
              next.add(rows[index]!.id);
            }
            return next;
          }
        }
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      lastClicked.current = id;
    },
    [rows],
  );

  const allSelected = rows.length > 0 && selected.size === rows.length;

  const toggleAll = useCallback(() => {
    setSelected((previous) =>
      previous.size === rows.length ? new Set() : new Set(rows.map((row) => row.id)),
    );
  }, [rows]);

  const clear = useCallback(() => setSelected(new Set()), []);

  // Ordered by the list, not by when each was clicked, so a confirmation
  // dialog lists them the way the screen does.
  const ids = useMemo(
    () => rows.filter((row) => selected.has(row.id)).map((row) => row.id),
    [rows, selected],
  );

  return {
    selected,
    count: selected.size,
    allSelected,
    isSelected: (id: string) => selected.has(id),
    toggle,
    toggleAll,
    clear,
    ids,
  };
}

/**
 * Escape to clear, Delete to act on the selection.
 *
 * A separate hook rather than part of `useRowSelection`, and deliberately: a
 * page's delete handler reads the selection, so folding the handler into the
 * hook that produces it makes the two mutually dependent — TypeScript cannot
 * infer either, and the runtime cycle is real, not just a typing artefact.
 */
export function useSelectionKeys(
  count: number,
  handlers: { onClear: () => void; onDelete: () => void | Promise<void> },
): void {
  const { onClear, onDelete } = handlers;
  useEffect(() => {
    if (count === 0) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      // Never hijack a key someone is typing into a field — Backspace in a
      // search box must delete a character, not forty jobs.
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (target?.isContentEditable) return;
      if (event.key === 'Escape') onClear();
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        void onDelete();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [count, onClear, onDelete]);
}
