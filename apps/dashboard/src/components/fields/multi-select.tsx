'use client';

import { useMemo, useState } from 'react';
import { Check, Search, X } from 'lucide-react';

import type { SelectOption } from './searchable-select';

/**
 * Several values from one list.
 *
 * Always open rather than a dropdown, unlike `SearchableSelect`: the sets this
 * serves are small — a Flow project has a handful of saved characters and a
 * clip takes at most eight — and picking three things out of a menu that closes
 * after each one is three times the work. The search box appears only once the
 * list is long enough to need it.
 *
 * The value is an array of option *values*, in the order they were chosen, so a
 * cast reads the way the operator built it.
 */
export function MultiSelect({
  options,
  value,
  onChange,
  disabled,
  loading,
  max,
  emptyLabel = 'Nothing to choose from',
}: {
  options: SelectOption[];
  value: string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
  loading?: boolean;
  /** The schema's `maxItems`, enforced here so the limit is visible, not a validation error. */
  max?: number;
  emptyLabel?: string;
}) {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return options;
    return options.filter(
      (option) =>
        option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle),
    );
  }, [options, query]);

  const chosen = new Set(value);
  const atLimit = max !== undefined && value.length >= max;

  const toggle = (option: SelectOption) => {
    if (chosen.has(option.value)) {
      onChange(value.filter((each) => each !== option.value));
    } else if (!atLimit) {
      onChange([...value, option.value]);
    }
  };

  /**
   * A value the list does not offer.
   *
   * A saved graph can name a character that has since been deleted from Flow,
   * and an imported one can name characters from another account entirely.
   * Showing them as removable chips is the only way an operator can see what
   * the node will actually send — dropping them silently would make a run fail
   * against a config that looks correct.
   */
  const unknown = value.filter((each) => !options.some((option) => option.value === each));

  return (
    <div className="mt-1.5 space-y-1.5">
      {unknown.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {unknown.map((each) => (
            <span
              key={each}
              className="flex items-center gap-1 rounded-lg border border-state-failed/40 bg-ink px-1.5 py-0.5 text-[10px] text-text-dim"
              title="This list does not offer this value — it may have been deleted, or belong to another account."
            >
              {each}
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChange(value.filter((kept) => kept !== each))}
                aria-label={`Remove ${each}`}
              >
                <X className="size-3 text-text-faint hover:text-text" />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {options.length > 8 ? (
        <div className="flex items-center gap-2 rounded-2xl border border-line-bright/50 bg-ink px-2.5">
          <Search className="size-3.5 shrink-0 text-text-faint" />
          <input
            value={query}
            disabled={disabled}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search…"
            className="w-full bg-transparent py-1.5 text-sm text-text placeholder:text-text-faint focus:outline-none"
          />
        </div>
      ) : null}

      <ul className="max-h-56 divide-y divide-line overflow-y-auto rounded-2xl border border-line-bright/50 bg-ink">
        {loading ? (
          <li className="px-3 py-2 text-xs text-text-faint">Loading…</li>
        ) : filtered.length === 0 ? (
          <li className="px-3 py-2 text-xs text-text-faint">{emptyLabel}</li>
        ) : (
          filtered.map((option) => {
            const selected = chosen.has(option.value);
            return (
              <li key={option.value}>
                <button
                  type="button"
                  disabled={disabled || (atLimit && !selected)}
                  onClick={() => toggle(option)}
                  title={atLimit && !selected ? `At most ${max} can be chosen` : undefined}
                  className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm disabled:opacity-40 ${
                    selected ? 'bg-panel text-text' : 'text-text-dim hover:bg-panel/60'
                  }`}
                >
                  <span className="truncate">{option.label}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {option.detail ? (
                      <span className="text-[10px] text-text-faint">{option.detail}</span>
                    ) : null}
                    {selected ? <Check className="size-3.5 text-signal" /> : null}
                  </span>
                </button>
              </li>
            );
          })
        )}
      </ul>

      {max !== undefined ? (
        <p className="text-[11px] text-text-faint">
          {value.length} of {max} chosen
        </p>
      ) : null}
    </div>
  );
}
