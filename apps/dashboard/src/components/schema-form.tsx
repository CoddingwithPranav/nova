'use client';

import { useMemo, useState } from 'react';
import { Loader2, Play } from 'lucide-react';
import {
  SchemaField,
  defaultFor,
  submittableValues,
  visibleFields,
  type JsonSchema,
} from './fields';

/**
 * Builds a run form from the tool's JSON Schema, which the API derives from the
 * tool's own Zod input schema. The form therefore cannot drift from what the
 * worker will accept — adding a field to a tool adds it here with no dashboard
 * change.
 *
 * The per-field rendering lives in `./fields`, shared with the workflow
 * editor's node inspector, so a control added once appears in both.
 *
 * A schema that is not an object of properties still falls back to a JSON
 * textarea rather than silently rendering a control that would drop data.
 */
export type FieldValues = Record<string, unknown>;

export function SchemaForm({
  schema,
  onSubmit,
  submitting,
  submitLabel = 'Run',
  initialValues,
  omit,
}: {
  schema: Record<string, unknown>;
  onSubmit: (values: FieldValues) => void;
  submitting?: boolean;
  submitLabel?: string;
  /** Starting values the caller already knows — the editor's prompt, say. */
  initialValues?: FieldValues;
  /** Fields the caller fills itself and the form does not show (the editor's extend supplies the frame). */
  omit?: readonly string[];
}) {
  const parsed = schema as JsonSchema;
  const fields = useMemo(() => Object.entries(parsed.properties ?? {}).filter(([name]) => !omit?.includes(name)), [parsed.properties, omit]);
  const required = useMemo(() => new Set(parsed.required ?? []), [parsed.required]);

  const [values, setValues] = useState<FieldValues>(() =>
    Object.fromEntries(
      Object.entries(parsed.properties ?? {}).map(([name, property]) => [
        name,
        initialValues && name in initialValues ? initialValues[name] : defaultFor(property, (parsed.required ?? []).includes(name)),
      ]),
    ),
  );
  const [rawJson, setRawJson] = useState('{}');
  const [jsonError, setJsonError] = useState<string | null>(null);

  const unsupported = parsed.type !== 'object' || fields.length === 0;

  if (unsupported) {
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          try {
            onSubmit(JSON.parse(rawJson) as FieldValues);
            setJsonError(null);
          } catch {
            setJsonError('That is not valid JSON.');
          }
        }}
        className="space-y-3"
      >
        <label className="block">
          <span className="text-[13px] font-semibold text-text">Input (JSON)</span>
          <textarea
            value={rawJson}
            onChange={(event) => setRawJson(event.target.value)}
            rows={6}
            spellCheck={false}
            className="mt-2 w-full rounded-2xl border border-line-bright/50 bg-panel-raised/60 px-4 py-3 font-code text-xs text-text focus:border-signal focus:outline-none"
          />
        </label>
        {jsonError ? <p className="text-xs text-state-failed">{jsonError}</p> : null}
        <SubmitButton submitting={submitting} label={submitLabel} />
      </form>
    );
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        // Not `values`: a field the current selection hides holds a value the
        // tool would refuse, and an untouched optional field holds nothing at
        // all. Both are the operator's intent, and neither should be sent.
        onSubmit(submittableValues(fields, values));
      }}
      className="space-y-5"
    >
      {visibleFields(fields, (field) => values[field]).map(([name, property]) => (
        <SchemaField
          key={name}
          name={name}
          property={property}
          hint={null}
          required={required.has(name)}
          value={values[name]}
          onChange={(next) => setValues((previous) => ({ ...previous, [name]: next }))}
          siblingValue={(field) => values[field]}
        />
      ))}
      <SubmitButton submitting={submitting} label={submitLabel} />
    </form>
  );
}

function SubmitButton({ submitting, label }: { submitting?: boolean; label: string }) {
  return (
    <button
      type="submit"
      disabled={submitting}
      className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-signal px-5 text-sm font-semibold text-ink shadow-[0_6px_20px_-8px_color-mix(in_oklab,var(--color-signal)_70%,transparent)] transition-[transform,opacity] hover:opacity-95 active:scale-[0.98] disabled:opacity-50"
    >
      {submitting ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Play className="size-4" aria-hidden />}
      {submitting ? 'Starting…' : label}
    </button>
  );
}
