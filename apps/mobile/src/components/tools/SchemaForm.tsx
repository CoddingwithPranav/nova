import { controlFor, labelFor, readUiHint, splitFields, visibleFields, type ArtifactKind } from '@homelab/shared';
import { useEffect, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { Chip, Icon, Input, Slider, Text, Toggle } from '@/components/primitives';
import { useCredentials, useOptionSet } from '@/hooks/api/tools';
import {
  DURATION_SCALE,
  coerceEnum,
  fromFraction,
  fromLocalText,
  inlineChoices,
  parseNumber,
  sliderRange,
  toFraction,
  toLocalText,
  type Choice,
  type FieldSchema,
} from '@/lib/tools/form';
import { useTheme } from '@/theme';

import { FileField, FileListField } from './FileField';
import { SelectSheet } from './SelectSheet';

export type FieldValues = Record<string, unknown>;

export interface ObjectSchema {
  type?: string;
  properties?: Record<string, FieldSchema>;
  required?: string[];
}

/**
 * A tool's run form, generated from its manifest's input schema — the phone's
 * `schema-form.tsx`. Which control a field gets (`controlFor`), which fields
 * show (`visibleFields`) and what is sent (`submittableValues`, in the screen)
 * are the shared rules, so a field behaves the same on both. Required fields
 * come first; the optional ones wait behind "More options" (`splitFields`).
 */
export function SchemaForm({
  schema,
  values,
  errors,
  onChange,
}: {
  schema: ObjectSchema;
  values: FieldValues;
  errors: Record<string, string>;
  onChange: (field: string, value: unknown) => void;
}) {
  const theme = useTheme();
  const [more, setMore] = useState(false);
  const properties = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const shown = visibleFields(Object.entries(properties), (field) => values[field]);
  const shownNames = new Set(shown.map(([name]) => name));
  const split = splitFields(schema);
  let main = split.main.filter((name) => shownNames.has(name));
  let rest = split.more.filter((name) => shownNames.has(name));
  // A tool with nothing required shows what it has — "More options" over an
  // empty form reads as a form with nothing in it.
  if (!main.length) {
    main = rest;
    rest = [];
  }
  // An optional field with an error must be reachable.
  const open = more || rest.some((name) => errors[name]);
  const setCount = rest.filter((name) => values[name] !== undefined && values[name] !== '').length;

  const field = (name: string) => (
    <Field
      key={name}
      name={name}
      property={properties[name] ?? {}}
      required={required.has(name)}
      value={values[name]}
      error={errors[name]}
      onChange={(value) => onChange(name, value)}
      sibling={(other) => values[other]}
    />
  );

  return (
    <View style={{ gap: theme.spacing.lg }}>
      {main.map(field)}
      {rest.length ? (
        <MoreToggle open={open} count={rest.length} set={setCount} onPress={() => setMore(!open)} />
      ) : null}
      {open ? rest.map(field) : null}
    </View>
  );
}

function MoreToggle({ open, count, set, onPress }: { open: boolean; count: number; set: number; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel="More options"
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[styles.more, { padding: theme.spacing.md, borderRadius: theme.radius.md, borderColor: c.line, backgroundColor: pressed ? c.panelRaised : c.panel }]}
    >
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        <Icon name="options-outline" size={18} color={c.textDim} />
        <Text variant="bodyStrong" style={styles.flex}>
          More options
        </Text>
        <Text variant="caption" color="faint">
          {set ? `${set} set · ` : ''}
          {count}
        </Text>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={18} color={c.textFaint} />
      </View>
    </Pressable>
  );
}

interface FieldProps {
  name: string;
  property: FieldSchema;
  required: boolean;
  value: unknown;
  error?: string | undefined;
  onChange: (value: unknown) => void;
  sibling: (field: string) => unknown;
}

function Field(props: FieldProps) {
  const { name, property, required, value, error, onChange } = props;
  const theme = useTheme();
  const hint = readUiHint(property);
  const control = controlFor(property);
  const label = labelFor(name, hint);
  const range = property.minimum !== undefined && property.maximum !== undefined ? ` (${property.minimum}–${property.maximum})` : '';

  if (control === 'checkbox') {
    return (
      <View style={{ gap: 4 }}>
        <Toggle label={label} {...(property.description ? { detail: property.description } : {})} value={Boolean(value)} onChange={onChange} />
        {error ? (
          <Text variant="caption" color="failed">
            {error}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <View style={{ gap: 6 }}>
      <Text variant="micro" color="dim">
        {label.toUpperCase()}
        {required ? <Text variant="micro" color="failed"> *</Text> : null}
      </Text>
      <Control {...props} control={control} />
      {property.description ? (
        <Text variant="caption" color="faint">
          {property.description}
          {range}
        </Text>
      ) : null}
      {error ? (
        <Text variant="caption" color="failed">
          {error}
        </Text>
      ) : null}
      <View style={{ height: theme.spacing.xs }} />
    </View>
  );
}

const MONO = Platform.select({ android: 'monospace', default: 'Menlo' });

function Control({ property, value, error, onChange, sibling, control }: FieldProps & { control: string }) {
  const hint = readUiHint(property);
  const text = value === null || value === undefined ? '' : typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const invalid = error ? error : null;

  switch (control) {
    case 'file':
      return <FileField value={value} {...(hint?.artifactKinds ? { kinds: hint.artifactKinds as ArtifactKind[] } : {})} onChange={onChange} />;
    case 'file-list':
      return (
        <FileListField
          value={value}
          {...(hint?.artifactKinds ? { kinds: hint.artifactKinds as ArtifactKind[] } : {})}
          {...(typeof property.maxItems === 'number' ? { max: property.maxItems } : {})}
          onChange={onChange}
        />
      );
    case 'credential':
      return <CredentialControl type={hint?.credentialType ?? ''} value={text} onChange={onChange} />;
    case 'select':
      return <SelectControl property={property} value={text} onChange={onChange} />;
    case 'searchable-select':
    case 'multi-select':
      return <OptionControl property={property} value={value} multiple={control === 'multi-select'} onChange={onChange} sibling={sibling} />;
    case 'timezone':
      return hint?.optionsSource ? (
        <OptionControl property={property} value={value} onChange={onChange} sibling={sibling} />
      ) : (
        <Input value={text} onChangeText={onChange} placeholder={hint?.placeholder ?? 'Asia/Kolkata'} autoCapitalize="none" autoCorrect={false} error={invalid} />
      );
    case 'textarea':
    case 'code':
    case 'json':
      return (
        <Input
          value={text}
          onChangeText={onChange}
          multiline
          textAlignVertical="top"
          placeholder={hint?.placeholder}
          autoCapitalize={control === 'textarea' ? 'sentences' : 'none'}
          autoCorrect={control === 'textarea'}
          error={invalid}
          style={[{ minHeight: control === 'textarea' ? 110 : 150, paddingTop: 10 }, control === 'textarea' ? null : { fontFamily: MONO, fontSize: 13 }]}
        />
      );
    case 'number':
      return <NumberControl property={property} value={value} error={invalid} onChange={onChange} />;
    case 'duration':
      return <DurationControl unit={hint?.unit ?? 'ms'} value={value} error={invalid} onChange={onChange} />;
    case 'datetime':
      return <DateTimeControl value={value} onChange={onChange} />;
    case 'url':
      return <Input value={text} onChangeText={onChange} keyboardType="url" autoCapitalize="none" autoCorrect={false} placeholder={hint?.placeholder ?? 'https://…'} error={invalid} />;
    default:
      return <Input value={text} onChangeText={onChange} placeholder={hint?.placeholder} error={invalid} />;
  }
}

/** A small closed set is chips; a longer one opens a sheet. */
function SelectControl({ property, value, onChange }: { property: FieldSchema; value: string; onChange: (value: unknown) => void }) {
  const theme = useTheme();
  const choices = inlineChoices(property);
  const short = choices.length <= 6 && choices.every((choice) => choice.label.length <= 22);
  const [open, setOpen] = useState(false);
  if (short) {
    return (
      <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
        {choices.map((choice) => (
          <Chip key={choice.value} label={choice.label} selected={value === choice.value} onPress={() => onChange(coerceEnum(property.enum, choice.value))} />
        ))}
      </View>
    );
  }
  return (
    <>
      <PickerButton label={choices.find((choice) => choice.value === value)?.label ?? value} placeholder="Choose…" onPress={() => setOpen(true)} />
      <SelectSheet
        visible={open}
        title="Choose"
        choices={choices}
        value={value || undefined}
        onChoose={(next) => onChange(typeof next === 'string' ? coerceEnum(property.enum, next) : undefined)}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** A searchable select or a multi-select — its options fetched when the hint names a set. */
function OptionControl({
  property,
  value,
  multiple,
  onChange,
  sibling,
}: {
  property: FieldSchema;
  value: unknown;
  multiple?: boolean;
  onChange: (value: unknown) => void;
  sibling: (field: string) => unknown;
}) {
  const hint = readUiHint(property);
  const [open, setOpen] = useState(false);
  const params: Record<string, string | undefined> = {};
  for (const [param, field] of Object.entries(hint?.optionsParams ?? {})) {
    const other = sibling(field);
    params[param] = other === undefined || other === null ? undefined : String(other);
  }
  const set = useOptionSet(hint?.optionsSource, params);
  const choices: Choice[] = hint?.optionsSource ? (set.data?.options ?? []) : inlineChoices(property);
  const chosen = multiple ? (Array.isArray(value) ? value.map(String) : []) : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const labelOf = (v: string) => choices.find((choice) => choice.value === v)?.label ?? v;
  const summary = Array.isArray(chosen) ? chosen.map(labelOf).join(', ') : chosen ? labelOf(chosen) : '';
  return (
    <>
      <PickerButton label={summary} placeholder={hint?.placeholder ?? (multiple ? 'Choose any…' : 'Choose…')} onPress={() => setOpen(true)} />
      <SelectSheet
        visible={open}
        title={multiple ? 'Choose any' : 'Choose one'}
        choices={choices}
        value={Array.isArray(chosen) ? chosen : chosen || undefined}
        {...(multiple ? { multiple: true } : {})}
        {...(typeof property.maxItems === 'number' ? { max: property.maxItems } : {})}
        {...(hint?.allowCustom ? { allowCustom: true } : {})}
        loading={set.isLoading}
        {...(set.data?.notice ? { notice: set.data.notice } : {})}
        onChoose={(next) => onChange(Array.isArray(next) || next === undefined ? next : coerceEnum(property.enum, next))}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** An account from the vault. A sole account is chosen for you, as Nova does. */
function CredentialControl({ type, value, onChange }: { type: string; value: string; onChange: (value: unknown) => void }) {
  const theme = useTheme();
  const accounts = useCredentials(type || undefined);
  const list = accounts.data ?? [];
  const [open, setOpen] = useState(false);
  const sole = list.length === 1 ? list[0]!.id : null;
  useEffect(() => {
    if (!value && sole) onChange(sole);
  }, [value, sole, onChange]);

  if (accounts.isLoading) return <Text color="faint">Loading accounts…</Text>;
  if (!list.length) {
    return (
      <Text variant="caption" color="failed">
        No {type} account is connected. Add one in the lab’s Settings → Integrations.
      </Text>
    );
  }
  const choices = list.map((account) => ({ value: account.id, label: account.name, detail: account.status === 'FAILED' ? 'Last test failed' : (account.category ?? undefined) }));
  return (
    <>
      <PickerButton
        label={list.find((account) => account.id === value)?.name ?? ''}
        placeholder="Choose an account…"
        icon="key-outline"
        onPress={() => setOpen(true)}
      />
      <SelectSheet visible={open} title="Account" choices={choices} value={value || undefined} onChoose={(next) => onChange(next)} onClose={() => setOpen(false)} />
      <View style={{ height: theme.spacing.xs }} />
    </>
  );
}

function NumberControl({ property, value, error, onChange }: { property: FieldSchema; value: unknown; error: string | null; onChange: (value: unknown) => void }) {
  const theme = useTheme();
  const range = sliderRange(property);
  const [live, setLive] = useState<number | null>(null);
  const shown = value === undefined || value === null ? '' : String(value);
  if (!range) {
    return <Input value={shown} onChangeText={(raw) => onChange(parseNumber(raw))} keyboardType="numeric" error={error} placeholder={property.default !== undefined ? String(property.default) : undefined} />;
  }
  const current = live ?? (typeof value === 'number' ? value : null);
  return (
    <View style={[styles.row, { gap: theme.spacing.md }]}>
      <View style={styles.flex}>
        <Slider
          value={toFraction(value ?? property.default ?? range.min, range)}
          onChange={(fraction) => setLive(fromFraction(fraction, range))}
          onCommit={(fraction) => {
            setLive(null);
            onChange(fromFraction(fraction, range));
          }}
          accessibilityLabel="Value"
        />
      </View>
      <Text variant="bodyStrong" tabularNums style={{ minWidth: 48, textAlign: 'right' }}>
        {current ?? (property.default !== undefined ? String(property.default) : '—')}
      </Text>
    </View>
  );
}

function DurationControl({ unit, value, error, onChange }: { unit: keyof typeof DURATION_SCALE; value: unknown; error: string | null; onChange: (value: unknown) => void }) {
  const theme = useTheme();
  const scale = DURATION_SCALE[unit];
  const numeric = typeof value === 'number' ? value : Number.NaN;
  const [text, setText] = useState(Number.isFinite(numeric) ? String(numeric / scale) : '');
  return (
    <View style={[styles.row, { gap: theme.spacing.sm }]}>
      <Input
        value={text}
        onChangeText={(raw) => {
          setText(raw);
          const parsed = parseNumber(raw);
          onChange(typeof parsed === 'number' ? parsed * scale : parsed);
        }}
        keyboardType="numeric"
        error={error}
        containerStyle={styles.flex}
      />
      <Text variant="caption" color="dim">
        {{ ms: 'milliseconds', s: 'seconds', m: 'minutes', h: 'hours' }[unit]}
      </Text>
    </View>
  );
}

/** Typed as `YYYY-MM-DD HH:mm` in the phone's zone, with the common picks one tap away. */
function DateTimeControl({ value, onChange }: { value: unknown; onChange: (value: unknown) => void }) {
  const theme = useTheme();
  const [text, setText] = useState(toLocalText(value));
  const [bad, setBad] = useState(false);
  const set = (date: Date) => {
    const iso = date.toISOString();
    setText(toLocalText(iso));
    setBad(false);
    onChange(iso);
  };
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Input
        value={text}
        onChangeText={(raw) => {
          setText(raw);
          if (!raw.trim()) {
            setBad(false);
            onChange(undefined);
            return;
          }
          const iso = fromLocalText(raw);
          setBad(!iso);
          if (iso) onChange(iso);
        }}
        placeholder="2026-09-28 18:30"
        autoCapitalize="none"
        error={bad ? 'Write it as YYYY-MM-DD HH:mm' : null}
      />
      <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
        <Chip label="Now" onPress={() => set(new Date())} />
        <Chip label="In 1 hour" onPress={() => set(new Date(Date.now() + 3_600_000))} />
        <Chip label="Tomorrow 9:00" onPress={() => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); set(d); }} />
      </View>
    </View>
  );
}

function PickerButton({ label, placeholder, icon = 'chevron-down', onPress }: { label: string; placeholder: string; icon?: 'chevron-down' | 'key-outline'; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label || placeholder}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[styles.picker, { borderRadius: theme.radius.md, paddingHorizontal: theme.spacing.md, borderColor: c.line, backgroundColor: pressed ? c.panelRaised : c.panel }]}
    >
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        <Text color={label ? 'text' : 'faint'} numberOfLines={1} style={styles.flex}>
          {label || placeholder}
        </Text>
        <Icon name={icon} size={18} color={c.textFaint} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  flex: { flex: 1 },
  more: { borderWidth: 1 },
  picker: { minHeight: 50, justifyContent: 'center', borderWidth: 1 },
});
