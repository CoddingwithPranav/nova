'use client';

import { useQuery } from '@tanstack/react-query';
import { readUiHint } from '@homelab/shared';
import { api } from '../../lib/api';
import { AssetField } from './asset-field';
import { AssetListField } from './asset-list-field';
import { CredentialSelect } from './credential-select';
import { MultiSelect } from './multi-select';
import { SearchableSelect, type SelectOption } from './searchable-select';
import { controlFor, labelFor, type FieldControlProps } from './types';

/**
 * One field, one control — the single place a JSON Schema property becomes an
 * input.
 *
 * Both consumers use it: the manual run form on `/tools/:id` and the node
 * inspector in the workflow editor. They used to carry two near-identical
 * copies of this inference, which meant a new control had to be added twice and
 * the two drifted. Now adding one reaches both at once, which is the same
 * property ADR 0008 protects one level up.
 */
export function SchemaField(props: FieldControlProps) {
  const { name, property, required, value, onChange, disabled, siblingValue } = props;
  const hint = readUiHint(property);
  const control = controlFor(property);
  const label = labelFor(name, hint);

  // A checkbox reads better with the label beside it than above it.
  if (control === 'checkbox') {
    return (
      <label className="flex cursor-pointer items-start gap-3 rounded-2xl border border-line-bright/40 bg-panel-raised/40 px-4 py-3 transition-colors hover:border-line-bright/70">
        <input
          type="checkbox"
          checked={Boolean(value)}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          className="mt-0.5 size-4 shrink-0 accent-[var(--color-signal)]"
        />
        <span className="min-w-0">
          <span className="text-[13px] font-semibold text-text">{label}</span>
          {property.description ? (
            <span className="mt-0.5 block text-xs leading-relaxed text-text-dim">{property.description}</span>
          ) : null}
        </span>
      </label>
    );
  }

  return (
    <label className="block">
      <span className="text-[13px] font-semibold text-text">
        {label}
        {required ? (
          <span className="text-signal" title="Required">
            {' '}
            *
          </span>
        ) : null}
      </span>
      <FieldControl
        property={property}
        value={value}
        onChange={onChange}
        required={required}
        disabled={disabled}
        control={control}
        {...(siblingValue ? { siblingValue } : {})}
      />
      <Hint property={property} />
    </label>
  );
}

/**
 * The control alone, with no label, description or wrapper.
 *
 * Exported because the node inspector renders its own label and a
 * literal/binding mode toggle above each field, and would otherwise show the
 * label twice. `SchemaField` is this plus the labelling the run form wants.
 */
export function FieldControl({
  property,
  value,
  onChange,
  required,
  disabled,
  siblingValue,
  control = controlFor(property),
}: Omit<FieldControlProps, 'name' | 'hint'> & {
  name?: string;
  hint?: never;
  control?: string;
}) {
  const hint = readUiHint(property);
  const text = value === null || value === undefined ? '' : String(value);

  switch (control) {
    case 'file':
      return (
        <AssetField
          value={value}
          onChange={onChange}
          {...(hint?.artifactKinds ? { acceptedKinds: hint.artifactKinds } : {})}
          {...(disabled === undefined ? {} : { disabled })}
        />
      );

    case 'file-list':
      return (
        <AssetListField
          value={value}
          onChange={onChange}
          {...(hint?.artifactKinds ? { acceptedKinds: hint.artifactKinds } : {})}
          {...(disabled === undefined ? {} : { disabled })}
        />
      );

    case 'credential':
      return (
        <CredentialSelect
          credentialType={hint?.credentialType ?? ''}
          value={text}
          onChange={onChange}
          disabled={disabled}
        />
      );

    case 'multi-select':
      return (
        <AsyncMultiSelect
          property={property}
          value={value}
          onChange={onChange}
          disabled={disabled}
          {...(siblingValue ? { siblingValue } : {})}
        />
      );

    case 'searchable-select':
      return (
        <AsyncSearchableSelect
          property={property}
          value={text}
          onChange={onChange}
          disabled={disabled}
          {...(siblingValue ? { siblingValue } : {})}
        />
      );

    case 'select': {
      // The tool's own `options` win when it gave any: an enum member is a
      // wire value (`flow`, `22`), and the label a person should read is
      // frequently not it. Falling back to the raw enum keeps every select
      // written before this rendering exactly as it did.
      const choices =
        hint?.options?.map((option) => ({ value: option.value, label: option.label })) ??
        (property.enum ?? []).map((option) => ({
          value: String(option),
          label: String(option),
        }));

      return (
        <select
          value={text}
          disabled={disabled}
          onChange={(event) => onChange(coerceEnum(property.enum, event.target.value))}
          className={INPUT_CLASS}
        >
          {choices.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      );
    }

    case 'textarea':
    case 'code':
    case 'json':
      return (
        <textarea
          value={text}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          required={required}
          rows={control === 'textarea' ? 3 : 6}
          spellCheck={control === 'textarea'}
          className={`${INPUT_CLASS} ${control === 'textarea' ? '' : 'text-xs'}`}
        />
      );

    case 'duration':
      return (
        <DurationInput
          value={value}
          unit={hint?.unit ?? 'ms'}
          disabled={disabled}
          onChange={onChange}
        />
      );

    case 'number':
      return (
        <input
          type="number"
          value={text}
          disabled={disabled}
          onChange={(event) => onChange(toNumber(event.target.value))}
          required={required}
          min={property.minimum}
          max={property.maximum}
          step={property.type === 'integer' ? 1 : 'any'}
          className={INPUT_CLASS}
        />
      );

    case 'datetime':
      return (
        <input
          type="datetime-local"
          value={toDateTimeLocal(text)}
          disabled={disabled}
          onChange={(event) =>
            // Stored as an ISO instant. The control speaks local wall-clock, so
            // the conversion has to happen here or the value means two things.
            onChange(event.target.value ? new Date(event.target.value).toISOString() : '')
          }
          className={INPUT_CLASS}
        />
      );

    case 'url':
      return (
        <input
          type="url"
          value={text}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          required={required}
          placeholder={hint?.placeholder ?? 'https://…'}
          className={INPUT_CLASS}
        />
      );

    default:
      return (
        <input
          type="text"
          value={text}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          required={required}
          placeholder={hint?.placeholder}
          className={INPUT_CLASS}
        />
      );
  }
}

/**
 * A searchable select whose options come from `GET /options/:source`, from
 * inline options on the hint, or from the field's own enum.
 *
 * Fetched rather than inlined into the manifest because the sets worth
 * searching — 400+ timezones, every country — are shared by several tools and
 * change with the runtime's ICU data rather than with a deploy.
 */
function AsyncSearchableSelect({
  property,
  value,
  onChange,
  disabled,
  siblingValue,
}: {
  property: FieldControlProps['property'];
  value: string;
  onChange: (value: unknown) => void;
  disabled?: boolean;
  siblingValue?: (field: string) => unknown;
}) {
  const hint = readUiHint(property);
  const { options, notice, isLoading, fetched } = useOptionSet(property, siblingValue);

  return (
    <div className="space-y-1">
      <SearchableSelect
        options={options}
        value={value}
        onChange={(next) => onChange(coerceEnum(property.enum, next))}
        disabled={disabled}
        loading={fetched && isLoading}
        placeholder={hint?.placeholder ?? 'Search…'}
        allowCustom={hint?.allowCustom ?? false}
      />
      {/* Why the list is not what it should be — a provider that would not
          answer, a credential not chosen yet. Said plainly rather than left
          as a short dropdown the operator has to be suspicious of. */}
      {notice ? <p className="text-[11px] text-text-faint">{notice}</p> : null}
    </div>
  );
}

/**
 * The same fetched list, for a field whose value is an array.
 *
 * `maxItems` comes off the schema rather than being passed in, so the tool's
 * own `.max(8)` is what the control enforces and there is still exactly one
 * place the limit is written.
 */
function AsyncMultiSelect({
  property,
  value,
  onChange,
  disabled,
  siblingValue,
}: {
  property: FieldControlProps['property'];
  value: unknown;
  onChange: (value: unknown) => void;
  disabled?: boolean;
  siblingValue?: (field: string) => unknown;
}) {
  const { options, notice, isLoading, fetched } = useOptionSet(property, siblingValue);
  const chosen = Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : [];
  const max = typeof property['maxItems'] === 'number' ? property['maxItems'] : undefined;

  return (
    <div className="space-y-1">
      <MultiSelect
        options={options}
        value={chosen}
        // An empty array is `undefined`, not `[]`: the field is optional, and
        // sending an empty cast would be a choice the operator did not make.
        onChange={(next) => onChange(next.length === 0 ? undefined : next)}
        disabled={disabled}
        loading={fetched && isLoading}
        {...(max === undefined ? {} : { max })}
      />
      {notice ? <p className="text-[11px] text-text-faint">{notice}</p> : null}
    </div>
  );
}

/**
 * A field's options, from `GET /options/:source`, from inline options on the
 * hint, or from the field's own enum.
 *
 * Fetched rather than inlined into the manifest because the sets worth
 * searching — 400+ timezones, every country, an account's model roster — are
 * shared by several tools and change with the runtime's ICU data or with the
 * account rather than with a deploy.
 *
 * Shared by the single- and multi-value controls so the parameter handling,
 * the cache policy and the notice are written once.
 */
function useOptionSet(
  property: FieldControlProps['property'],
  siblingValue?: (field: string) => unknown,
): { options: SelectOption[]; notice?: string; isLoading: boolean; fetched: boolean } {
  const hint = readUiHint(property);
  const source = hint?.optionsSource;

  // `optionsParams` maps a parameter name to a *sibling field*, so the values
  // are read from the form as it currently stands. That is what lets a model
  // dropdown follow the credential chosen above it: change the credential and
  // the key changes, so the list is refetched for the new account rather than
  // showing the previous one's.
  //
  // Not memoised: TanStack compares a query key structurally, so rebuilding an
  // equal object each render changes nothing, and `siblingValue` is a fresh
  // closure on every render anyway — a `useMemo` over it would recompute every
  // time while looking as though it did not.
  const params: Record<string, string | undefined> = {};
  for (const [param, field] of Object.entries(hint?.optionsParams ?? {})) {
    const sibling = siblingValue?.(field);
    params[param] = sibling === undefined || sibling === null ? undefined : String(sibling);
  }

  const { data, isLoading } = useQuery({
    queryKey: ['options', source, params],
    queryFn: () => api.options.get(source!, params),
    enabled: Boolean(source),
    // Five minutes for every set, static or not.
    //
    // A static set could be held forever — it is derived from ICU data that
    // cannot change while the process lives — but the client cannot tell the
    // two apart, and holding a *dynamic* set forever would pin a stale model
    // list for the whole session. Refetching a static set costs nothing: the
    // server sends it with `max-age=3600`, so the request is answered from the
    // browser's own cache, while a dynamic one is sent `no-store` and really
    // is re-read.
    staleTime: 5 * 60_000,
  });

  const inline: SelectOption[] =
    hint?.options ??
    // An array field's members are described by `items`, not by the field
    // itself, so an enum of choices lives one level down.
    ((property.enum ?? (property['items'] as { enum?: unknown[] } | undefined)?.enum ?? []).map(
      (option) => ({ value: String(option), label: String(option) }),
    ) as SelectOption[]);

  return {
    options: source ? (data?.options ?? []) : inline,
    ...(data?.notice ? { notice: data.notice } : {}),
    isLoading,
    fetched: Boolean(source),
  };
}

/** A number of milliseconds, entered in whichever unit reads naturally. */
function DurationInput({
  value,
  unit,
  onChange,
  disabled,
}: {
  value: unknown;
  unit: 's' | 'ms' | 'm' | 'h';
  onChange: (value: unknown) => void;
  disabled?: boolean;
}) {
  const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit];
  const numeric = typeof value === 'number' ? value : Number(value);
  const shown = Number.isFinite(numeric) ? numeric / scale : '';

  return (
    <span className="mt-2 flex items-stretch">
      <input
        type="number"
        min={0}
        step="any"
        value={shown}
        disabled={disabled}
        onChange={(event) => {
          const entered = Number(event.target.value);
          // The stored value stays in the tool's own unit; only the display is
          // scaled, so the schema's min/max still mean what they say.
          onChange(Number.isFinite(entered) ? entered * scale : '');
        }}
        className="w-full rounded-l-xl border border-line-bright/50 bg-panel-raised/60 px-4 py-2.5 text-sm text-text transition-colors hover:border-line-bright focus:border-signal focus:bg-panel-raised focus:outline-none"
      />
      <span className="flex items-center rounded-r-xl border border-l-0 border-line-bright/50 bg-panel px-3 text-xs text-text-dim">
        {unit}
      </span>
    </span>
  );
}

function Hint({ property }: { property: FieldControlProps['property'] }) {
  const range =
    property.minimum !== undefined && property.maximum !== undefined
      ? ` (${property.minimum}–${property.maximum})`
      : '';
  if (!property.description) return null;
  return (
    <span className="mt-1.5 block text-xs leading-relaxed text-text-dim">
      {property.description}
      {range}
    </span>
  );
}

/** The phone's input, on the web: a raised fill, a hairline, a soft ring of the accent on focus. */
const INPUT_CLASS =
  'mt-2 w-full rounded-xl border border-line-bright/50 bg-panel-raised/60 px-3.5 py-2.5 text-sm text-text placeholder:text-text-faint transition-[border-color,background-color,box-shadow] hover:border-line-bright focus:border-signal focus:bg-panel-raised focus:shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-signal)_18%,transparent)] focus:outline-none disabled:opacity-50';

/**
 * A `<select>` and a text input both hand back strings. An enum of numbers has
 * to be given its number back, or the tool's own schema rejects what its own
 * dropdown offered.
 */
function coerceEnum(options: unknown[] | undefined, raw: string): unknown {
  const match = options?.find((option) => String(option) === raw);
  return match === undefined ? raw : match;
}

function toNumber(raw: string): number | string {
  if (raw.trim() === '') return '';
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : raw;
}

/** An ISO instant as the `datetime-local` control wants it: local, no zone. */
function toDateTimeLocal(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}
