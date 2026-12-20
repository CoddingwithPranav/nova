'use client';

import { useState } from 'react';
import clsx from 'clsx';
import { Check } from 'lucide-react';
import type { NovaPendingField } from '@homelab/shared';
import { Button } from '@/components/ui/button';

/**
 * A choice only the operator can make, as a selection rather than a question.
 *
 * Nova used to ask "which channel?" in prose and wait for a typed answer that
 * she then had to match against ids she did not have. The lab now fills
 * everything it can decide on its own — a sole account, a default — and what
 * is left arrives here: every open value for the call on one card, each with
 * its real options, the first one already picked. One press of Continue is
 * the common case.
 *
 * The options come from the server (the vault, the tool's schema), so a card
 * cannot offer an account that does not exist.
 */
export function FieldsCard({
  purpose,
  fields,
  onAnswer,
}: {
  purpose: string;
  fields: NovaPendingField[];
  onAnswer: (values: Record<string, string> | null) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((field) => [field.key, field.options[0]?.value ?? ''])),
  );
  // One field with a handful of options is a question of its own: picking is
  // answering, so there is no separate Continue to press.
  const single = fields.length === 1;
  const tools = new Set(fields.map((field) => field.toolName).filter(Boolean));

  return (
    <section className="rounded-2xl border border-line-bright/50 bg-panel px-4 py-3" aria-label="Choose">
      <p className="text-sm text-text">{fields.length === 1 && !fields[0]!.toolName ? fields[0]!.label : purpose}</p>

      <div className="mt-3 space-y-4">
        {fields.map((field) => (
          <fieldset key={field.key}>
            {fields.length > 1 || field.toolName ? (
              <legend className="mb-1.5 text-xs text-text-dim">
                {field.label}
                {tools.size > 1 ? <span className="text-text-faint"> for {field.toolName}</span> : null}
              </legend>
            ) : null}
            <div role="radiogroup" aria-label={field.label} className="grid gap-1.5 sm:grid-cols-2">
              {field.options.map((option) => {
                const on = values[field.key] === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    data-gesture-item
                    onClick={() => {
                      const next = { ...values, [field.key]: option.value };
                      setValues(next);
                      if (single) onAnswer(next);
                    }}
                    className={clsx(
                      'flex items-start gap-2 rounded-md border px-3 py-2 text-left transition-colors',
                      'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-signal',
                      on && !single
                        ? 'border-signal bg-signal/10'
                        : 'border-line bg-panel-raised hover:border-line-bright',
                    )}
                  >
                    {!single ? (
                      <span
                        className={clsx(
                          'mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border',
                          on ? 'border-signal bg-signal text-ink' : 'border-line-bright',
                        )}
                        aria-hidden
                      >
                        {on ? <Check size={9} strokeWidth={3} /> : null}
                      </span>
                    ) : null}
                    <span className="min-w-0">
                      <span className="block truncate text-sm text-text">{option.label}</span>
                      {option.detail ? (
                        <span className="block truncate text-xs text-text-faint">{option.detail}</span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>

      <div className="mt-3 flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => onAnswer(null)}>
          Cancel
        </Button>
        {!single ? (
          <Button variant="primary" size="sm" onClick={() => onAnswer(values)} autoFocus>
            Continue
          </Button>
        ) : null}
      </div>
    </section>
  );
}
