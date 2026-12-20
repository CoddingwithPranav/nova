'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';

export interface SelectOption {
  value: string;
  label: string;
  detail?: string;
}

/**
 * A combobox for option sets too long to scan.
 *
 * Deliberately hand-rolled rather than pulling in a headless-UI dependency: the
 * behaviour needed here is one filter, arrow keys, Enter and Escape, and the
 * repo has no component library to be consistent with — every control in the
 * dashboard is Tailwind on a bare element.
 */
export function SearchableSelect({
  options,
  value,
  onChange,
  placeholder = 'Search…',
  disabled,
  loading,
  emptyLabel = 'No matches',
  allowCustom = false,
}: {
  options: SelectOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  loading?: boolean;
  emptyLabel?: string;
  /**
   * The list is suggestions, not the full set of legal values — typing
   * something that matches none of them still commits what was typed, as the
   * top row, rather than leaving the field stuck on whatever it held before.
   */
  allowCustom?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return options;
    return options.filter(
      (option) =>
        option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle),
    );
  }, [options, query]);

  // Offered only when typed text matches no option exactly — otherwise
  // picking the real option and "using it as typed" would be the same row
  // twice.
  const trimmedQuery = query.trim();
  const customOption: SelectOption | null =
    allowCustom && trimmedQuery.length > 0 &&
    !options.some((option) => option.value.toLowerCase() === trimmedQuery.toLowerCase())
      ? { value: trimmedQuery, label: trimmedQuery, detail: 'use as typed' }
      : null;
  const rows = customOption ? [customOption, ...filtered] : filtered;

  const selected = options.find((option) => option.value === value);

  // Close on an outside click. Registered only while open, so a page of
  // twenty fields does not carry twenty idle document listeners.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  useEffect(() => {
    if (open) searchRef.current?.focus();
    else setQuery('');
  }, [open]);

  // Keep the highlighted row in view when arrowing through a long list.
  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  useEffect(() => setActive(0), [query]);

  const commit = (option: SelectOption) => {
    onChange(option.value);
    setOpen(false);
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((previous) => !previous)}
        className="mt-1.5 flex w-full items-center justify-between gap-2 rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-left text-sm text-text hover:border-line-bright focus:border-signal focus:outline-none disabled:opacity-50"
      >
        <span className={selected ? 'truncate' : 'truncate text-text-faint'}>
          {loading ? 'Loading…' : (selected?.label ?? value ?? 'Select…')}
        </span>
        <ChevronDown className="size-3.5 shrink-0 text-text-faint" />
      </button>

      {open ? (
        <div className="absolute z-30 mt-1 w-full overflow-hidden rounded-2xl border border-line-bright/50 bg-panel-raised shadow-lg">
          <div className="flex items-center gap-2 border-b border-line px-2.5">
            <Search className="size-3.5 shrink-0 text-text-faint" />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={placeholder}
              className="w-full bg-transparent py-2 text-sm text-text placeholder:text-text-faint focus:outline-none"
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setActive((index) => Math.min(index + 1, rows.length - 1));
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setActive((index) => Math.max(index - 1, 0));
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  const option = rows[active];
                  if (option) commit(option);
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setOpen(false);
                }
              }}
            />
          </div>

          <ul ref={listRef} className="max-h-64 overflow-y-auto py-1">
            {rows.length === 0 ? (
              <li className="px-3 py-2 text-xs text-text-faint">{emptyLabel}</li>
            ) : (
              rows.map((option, index) => (
                <li key={option.value}>
                  <button
                    type="button"
                    // pointerdown, not click: the outside-click handler fires
                    // on pointerdown and would otherwise close the list before
                    // the click landed.
                    onPointerDown={(event) => {
                      event.preventDefault();
                      commit(option);
                    }}
                    onMouseEnter={() => setActive(index)}
                    className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm ${
                      index === active ? 'bg-panel text-text' : 'text-text-dim'
                    }`}
                  >
                    <span className="truncate">{option.label}</span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {option.detail ? (
                        <span className="text-[10px] text-text-faint">
                          {option.detail}
                        </span>
                      ) : null}
                      {option.value === value ? <Check className="size-3.5 text-signal" /> : null}
                    </span>
                  </button>
                </li>
              ))
            )}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
