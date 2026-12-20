import { readUiHint } from '@homelab/shared';

/**
 * The phone form's pure rules — what the dashboard's `schema-field.tsx` does
 * inline, kept here so they are tested. Which control a field gets, which
 * fields show and what is sent are `@homelab/shared`'s (`controlFor`,
 * `isFieldVisible`, `submittableValues`), the same functions the web form runs.
 */

export interface FieldSchema {
  type?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  multipleOf?: number;
  maxItems?: number;
  items?: { enum?: unknown[] };
  [annotation: string]: unknown;
}

export interface Choice {
  value: string;
  label: string;
  detail?: string;
}

/** A field's inline choices: the hint's labelled options, else its enum (or its items' enum). */
export function inlineChoices(property: FieldSchema): Choice[] {
  const hint = readUiHint(property);
  if (hint?.options?.length) return hint.options;
  const values = property.enum ?? property.items?.enum ?? [];
  return values.map((value) => ({ value: String(value), label: String(value) }));
}

/**
 * A dropdown hands back a string; an enum of numbers needs its number back or
 * the tool's own schema rejects what its own dropdown offered.
 */
export function coerceEnum(options: unknown[] | undefined, raw: string): unknown {
  const match = options?.find((option) => String(option) === raw);
  return match === undefined ? raw : match;
}

/** Typed text as a number; empty is unset, anything unparsable is kept as typed for the API to refuse. */
export function parseNumber(raw: string): number | string | undefined {
  if (raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : raw;
}

/**
 * A slider's range, when a slider suits the field: bounded on both sides and
 * not so wide that a thumb's width skips values that matter. Otherwise null
 * and the field is a number box.
 */
export function sliderRange(property: FieldSchema): { min: number; max: number; step: number } | null {
  const { minimum: min, maximum: max } = property;
  if (min === undefined || max === undefined || max <= min) return null;
  const integer = property.type === 'integer';
  const step = property.multipleOf ?? (integer ? 1 : (max - min) / 100);
  if ((max - min) / step > 200) return null;
  return { min, max, step };
}

/** A 0–1 slider position as a field value, snapped to the field's step. */
export function fromFraction(fraction: number, range: { min: number; max: number; step: number }): number {
  const raw = range.min + fraction * (range.max - range.min);
  const snapped = Math.round((raw - range.min) / range.step) * range.step + range.min;
  const clamped = Math.min(range.max, Math.max(range.min, snapped));
  // Floating steps (0.1) accumulate error; keep what a person would type.
  return Number(clamped.toFixed(6));
}

export function toFraction(value: unknown, range: { min: number; max: number }): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, (n - range.min) / (range.max - range.min)));
}

export const DURATION_SCALE = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const;

/** An ISO instant as `YYYY-MM-DD HH:mm` in the phone's zone — what the field shows. */
export function toLocalText(iso: unknown): string {
  if (typeof iso !== 'string' || !iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `YYYY-MM-DD HH:mm` (local) back to an ISO instant; null when it does not parse. */
export function fromLocalText(text: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi] = match.map(Number) as [number, number, number, number, number, number];
  const date = new Date(y, mo - 1, d, h, mi);
  if (date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return date.toISOString();
}

/** What a file field stores — the same shape the dashboard's asset picker writes. */
export interface FileValue {
  type: 'file';
  artifactId: string;
  filename: string;
  mimeType: string;
  size: number;
  previewable?: boolean;
}

export function fileValue(artifact: { id: string; filename: string; mimeType: string; bytes: number }): FileValue {
  return { type: 'file', artifactId: artifact.id, filename: artifact.filename, mimeType: artifact.mimeType, size: artifact.bytes };
}

/**
 * The artifact id a stored file value names — the three reference shapes
 * saved graphs already use (a bare id, `{artifactId}`, `{id}`), as
 * `artifactIdOf` in `tool-sdk` reads them.
 */
export function artifactIdOf(value: unknown): string | null {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record['artifactId'] === 'string') return record['artifactId'];
    if (typeof record['id'] === 'string') return record['id'];
  }
  return null;
}

/** Moves one entry of a list — the file list's up/down. */
export function move<T>(items: readonly T[], from: number, to: number): T[] {
  if (to < 0 || to >= items.length || from === to) return [...items];
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item as T);
  return next;
}

/**
 * The API's 400 for a bad input, per field. Zod's `treeifyError` shape
 * (`issues.properties[field].errors`) and a flat `fieldErrors` both occur.
 */
export function fieldErrorsOf(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!body || typeof body !== 'object') return out;
  const record = body as Record<string, unknown>;
  const issues = (record['issues'] ?? record['errors']) as Record<string, unknown> | undefined;
  const properties = issues?.['properties'] as Record<string, { errors?: string[] }> | undefined;
  for (const [field, entry] of Object.entries(properties ?? {})) {
    if (entry?.errors?.[0]) out[field] = entry.errors[0];
  }
  const flat = (issues?.['fieldErrors'] ?? record['fieldErrors']) as Record<string, string[]> | undefined;
  for (const [field, messages] of Object.entries(flat ?? {})) {
    if (!out[field] && messages?.[0]) out[field] = messages[0];
  }
  return out;
}
