'use client';

import { ChevronDown, ChevronUp, Plus, X } from 'lucide-react';
import type { ArtifactKind } from '@homelab/shared';
import { AssetField } from './asset-field';

/**
 * The `file-list` control: several files, in an order the operator arranges.
 *
 * Composed from `AssetField` rather than reimplementing it, so one row here is
 * exactly the single-file control — the same library, the same upload button
 * inside it, the same resolution of a filename that has since changed. What
 * this adds is only the list: add, remove, and move a row.
 *
 * **Reordering is a real control, not a convenience.** The array's order is
 * part of the value: FFmpeg's `replaceAudio` takes the video first and the
 * audio second, and swapping them produces a silent video rather than an
 * error. Before this existed a multi-file input rendered as a generic array
 * field, with no picker, no upload and no way to say which file came first.
 */
export function AssetListField({
  value,
  onChange,
  acceptedKinds,
  disabled,
}: {
  value: unknown;
  onChange: (value: unknown) => void;
  acceptedKinds?: ArtifactKind[];
  disabled?: boolean;
}) {
  // A field that has never been touched is `undefined`, not `[]`, and a bound
  // one may be anything at all until the run resolves it. Both render as empty
  // rather than throwing in a config panel.
  const items: unknown[] = Array.isArray(value) ? value : [];

  // An empty array is stored as `undefined`: the field is optional until it has
  // a member, and `[]` would be sent as a chosen value. Same rule as
  // `submittableValues` applies to the single-file control.
  const commit = (next: unknown[]) => onChange(next.length === 0 ? undefined : next);

  const move = (from: number, to: number) => {
    if (to < 0 || to >= items.length) return;
    const next = [...items];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    commit(next);
  };

  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      {items.map((item, index) => (
        // Index as key, deliberately: these rows have no identity of their own —
        // the same file may legitimately appear twice (a clip concatenated with
        // itself), so an artifact id is not unique here and position is the only
        // thing that distinguishes one row from another.
        <div key={index} className="flex items-start gap-1.5">
          <span className="mt-2.5 w-4 shrink-0 text-right text-[11px] text-text-faint">
            {index + 1}
          </span>

          <div className="min-w-0 flex-1">
            <AssetField
              value={item}
              onChange={(next) => {
                const updated = [...items];
                updated[index] = next;
                // Clearing a row removes it rather than leaving a hole: an
                // `undefined` in the middle of the array would reach the tool
                // as a file reference that is not one.
                commit(next === undefined ? updated.filter((_, at) => at !== index) : updated);
              }}
              {...(acceptedKinds ? { acceptedKinds } : {})}
              {...(disabled === undefined ? {} : { disabled })}
            />
          </div>

          <div className="mt-1.5 flex shrink-0 flex-col">
            <button
              type="button"
              disabled={disabled || index === 0}
              aria-label={`Move file ${index + 1} up`}
              onClick={() => move(index, index - 1)}
              className="grid size-6 shrink-0 place-items-center rounded-full text-text-faint transition-colors hover:bg-panel-raised/70 hover:text-text disabled:opacity-25"
            >
              <ChevronUp size={12} strokeWidth={1.75} />
            </button>
            <button
              type="button"
              disabled={disabled || index === items.length - 1}
              aria-label={`Move file ${index + 1} down`}
              onClick={() => move(index, index + 1)}
              className="grid size-6 shrink-0 place-items-center rounded-full text-text-faint transition-colors hover:bg-panel-raised/70 hover:text-text disabled:opacity-25"
            >
              <ChevronDown size={12} strokeWidth={1.75} />
            </button>
          </div>

          <button
            type="button"
            disabled={disabled}
            aria-label={`Remove file ${index + 1}`}
            onClick={() => commit(items.filter((_, at) => at !== index))}
            className="grid size-7 shrink-0 place-items-center rounded-full mt-2 shrink-0 text-text-faint transition-colors hover:bg-panel-raised/70 hover:text-text disabled:opacity-40"
          >
            <X size={13} strokeWidth={1.75} />
          </button>
        </div>
      ))}

      <button
        type="button"
        disabled={disabled}
        onClick={() => commit([...items, undefined])}
        className="flex w-full items-center justify-center gap-2 rounded-full border border-dashed border-line bg-ink px-3 py-2 text-[11px] text-text-dim transition-colors hover:border-signal hover:text-signal disabled:opacity-40"
      >
        <Plus size={13} strokeWidth={1.75} />
        {items.length === 0 ? 'Choose or upload files' : 'Add another file'}
      </button>
    </div>
  );
}
