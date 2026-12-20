import { z } from 'zod';
import { artifactKindSchema } from './artifact.js';
import type { NodeInputBinding } from './workflow.js';

/**
 * How a tool tells the dashboard which control to render for a field.
 *
 * The hint travels as an `x-ui` annotation on the field's JSON Schema, put
 * there by Zod's `.meta()` and preserved verbatim by `z.toJSONSchema`. That
 * keeps the property ADR 0008 is about: a field is described in exactly one
 * place — the tool's own schema — and adding one reaches the run form, the node
 * inspector and the validation at once.
 *
 * It is purely presentational. Nothing here changes what the worker accepts;
 * the Zod schema remains the only authority on that.
 */

export const UI_HINT_KEY = 'x-ui' as const;

export const UI_CONTROLS = [
  'text',
  'textarea',
  'number',
  'duration',
  'checkbox',
  'select',
  'searchable-select',
  /**
   * Several values from one list, stored as an array of strings.
   *
   * Distinct from `searchable-select` because the *value* is an array: a Flow
   * clip takes a cast of up to eight characters, and the alternative was a text
   * box in which an operator typed opaque 32-character ids by hand.
   */
  'multi-select',
  'credential',
  'file',
  /**
   * Several files, in an order the operator arranges.
   *
   * Distinct from `file` because the *value* is an array, and distinct from
   * `multi-select` because the members are artifact references rather than
   * strings from a list. Without it a multi-file input renders as a generic
   * array field: no asset library, no upload button, and no way to reorder —
   * which is what FFmpeg's `files` was, even though **order is load-bearing**
   * there (`replaceAudio` takes the video first and the audio second, and
   * swapping them produces a silent video rather than an error).
   */
  'file-list',
  'url',
  'datetime',
  'timezone',
  'code',
  'json',
] as const;
export type UiControl = (typeof UI_CONTROLS)[number];

export const uiHintSchema = z
  .object({
    control: z.enum(UI_CONTROLS).optional(),
    label: z.string().optional(),
    placeholder: z.string().optional(),
    /**
     * A named option set fetched from `GET /options/:source`.
     *
     * Async rather than inlined because the sets that need a searchable
     * control — timezones, countries, a provider's model list — are too large
     * to repeat in every tool manifest and change without a deploy.
     */
    optionsSource: z.string().optional(),
    /**
     * Extra parameters for `optionsSource`, as `param name → sibling field`.
     *
     * The renderer reads the named sibling out of the form it is currently
     * showing and sends its value along. That is what lets a model dropdown
     * depend on the credential picked two fields above it: the list is not a
     * property of the tool, it is a property of the account, and there is no
     * way to know it before someone chooses one.
     *
     * Values name *fields*, never literals — a literal would be a second place
     * the same constant is written, and it would drift from the schema.
     */
    optionsParams: z.record(z.string(), z.string()).optional(),
    /**
     * A small closed set, inline rather than fetched.
     *
     * Two uses: a set that is not a Zod enum, and a set that *is* one but has
     * more to say about each member than its name. The Kaggle model pickers
     * are the second — the enum still governs what is accepted, and `detail`
     * carries the VRAM, resolution and expected duration that decide whether a
     * model is a reasonable choice at all.
     */
    options: z
      .array(
        z.object({
          value: z.string(),
          label: z.string(),
          /** A short suffix shown beside the label, in monospace. */
          detail: z.string().optional(),
        }),
      )
      .optional(),
    /**
     * For `searchable-select`: the listed options are suggestions, not the
     * full set of valid values, so typing something that matches none of them
     * still commits what was typed rather than being stuck unselectable.
     *
     * For a field with a real closed set — a timezone, a credential — leaving
     * this off is correct: nothing outside the list is a legal value. It
     * exists for the opposite case, where the wire format accepts free text
     * and the options are only the ones worth surfacing as a starting point —
     * Flow's `model` is matched on a display-name prefix against whatever the
     * account's composer currently offers, which this dashboard has no route
     * to enumerate.
     */
    allowCustom: z.boolean().optional(),
    /** Which credential type the selector should offer. */
    credentialType: z.string().optional(),
    /**
     * For `file`: which artifact kinds the picker should offer.
     *
     * A filter on the library, not a validation rule — the schema still accepts
     * whatever reference it declares, because a binding from an upstream node
     * never passes through the picker. Omitted means every kind.
     */
    artifactKinds: z.array(artifactKindSchema).optional(),
    /** For `duration`: what the stored number counts. */
    unit: z.enum(['ms', 's', 'm', 'h']).optional(),
    /** Render only when a sibling field holds one of these values. */
    showWhen: z
      .object({ field: z.string(), equals: z.array(z.unknown()) })
      .optional(),
    /** Language for the `code` control, e.g. `json`, `html`. */
    language: z.string().optional(),
    /**
     * A field the platform fills in, not a person.
     *
     * The approval gate's `decision` is the case this exists for: it has to be
     * in the schema, because the orchestrator injects it and
     * `toolRegistry.validateInput` would otherwise strip it — and it must not
     * be in the form, because nothing an operator could type there would
     * survive. The same shape as `node.hidden` one level up.
     *
     * Presentational only. The Zod schema still governs what is accepted.
     */
    hidden: z.boolean().optional(),
  })
  .strict();
export type UiHint = z.infer<typeof uiHintSchema>;

/**
 * Reads a field's hint, or null when it has none or the hint is malformed.
 *
 * A typo in one tool's hint must not blank the whole form — the same reason an
 * unknown icon name falls back to a generic glyph rather than breaking the
 * canvas. The renderer's existing inference is the fallback.
 */
export function readUiHint(property: unknown): UiHint | null {
  if (property === null || typeof property !== 'object') return null;
  const raw = (property as Record<string, unknown>)[UI_HINT_KEY];
  if (raw === undefined) return null;

  const parsed = uiHintSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Every credential-typed field in a tool's input JSON Schema, by field name. */
export function credentialFieldsOf(
  inputSchema: unknown,
): Array<{ field: string; credentialType: string; required: boolean }> {
  if (inputSchema === null || typeof inputSchema !== 'object') return [];
  const schema = inputSchema as Record<string, unknown>;

  const properties = schema['properties'];
  if (properties === null || typeof properties !== 'object') return [];

  const required = new Set(
    Array.isArray(schema['required'])
      ? (schema['required'] as unknown[]).filter((n): n is string => typeof n === 'string')
      : [],
  );

  const found: Array<{ field: string; credentialType: string; required: boolean }> = [];
  for (const [field, property] of Object.entries(properties as Record<string, unknown>)) {
    const hint = readUiHint(property);
    if (hint?.control === 'credential' && hint.credentialType) {
      found.push({ field, credentialType: hint.credentialType, required: required.has(field) });
    }
  }
  return found;
}

/**
 * Whether a field's `showWhen` condition is currently met.
 *
 * Operation-shaped tools — YouTube Research, GitHub, FFmpeg — have one
 * `operation` field and then a different handful of fields per operation.
 * Without this every one of them renders twenty controls, nineteen of which do
 * nothing, and the operator has to know which is which. The condition is
 * declared on the field in the tool's own schema, so this stays the one place
 * a field is described (ADR 0008).
 *
 * It lives here rather than in the renderer because it interprets the hint
 * this file defines, and because a rule about which fields an operator sees is
 * worth a test — which the dashboard has nowhere to put.
 *
 * **Hidden is not absent.** This governs presentation only. The Zod schema
 * remains the sole authority on what the worker accepts, and a hidden field
 * keeps whatever value it already held. Hiding a control must never be able to
 * turn a valid config into an invalid one.
 *
 * **It fails open.** An unreadable hint, a condition naming a field that does
 * not exist, or a sibling whose value is not knowable until the workflow runs
 * all render the field. Showing a control that turns out to be irrelevant
 * costs a moment of confusion; hiding one the operator needed costs them a
 * setting they cannot reach at all.
 */
export function isFieldVisible(
  property: unknown,
  valueOf: (field: string) => unknown,
): boolean {
  const hint = readUiHint(property);
  if (hint?.hidden) return false;

  const condition = hint?.showWhen;
  if (!condition) return true;

  const current = valueOf(condition.field);
  if (current === undefined) return true;

  // `Object.is`, so a numeric enum matches its number and a `<select>` handing
  // back "2" does not silently satisfy a condition written for 2. The renderer
  // coerces enum values back to their schema type before they reach here.
  return condition.equals.some((candidate) => Object.is(candidate, current));
}

/** The entries of a JSON Schema's `properties` whose conditions are met. */
export function visibleFields<T>(
  fields: Array<[string, T]>,
  valueOf: (field: string) => unknown,
): Array<[string, T]> {
  return fields.filter(([, property]) => isFieldVisible(property, valueOf));
}

/**
 * The value a field starts at in a generated form.
 *
 * A schema `default` wins: someone chose it. Otherwise only a *required* field
 * is seeded, because it has to be sent anyway and an empty control that must
 * be filled is worse than a sensible starting point.
 *
 * An optional field starts unset, and this is the part that matters. Seeding
 * one with the schema's minimum makes "not touched" indistinguishable from
 * "chose the smallest legal value" — which is precisely what a capability gate
 * asks about. `kaggle.video` submitted `guidanceScale: 0`, `frames: 9`,
 * `steps: 1` and `fps: 4` on a form where nothing had been typed, and every
 * run failed on a field the operator had never seen, for models that hide it.
 *
 * It lives here rather than in the renderer for the same reason
 * `isFieldVisible` does: it is a rule worth a test, and the dashboard has
 * nowhere to put one.
 */
export function initialValueFor(property: unknown, required: boolean): unknown {
  const schema = (property ?? {}) as { type?: string; default?: unknown; enum?: unknown[] };
  if (schema.default !== undefined) return schema.default;
  if (!required) return undefined;

  if (schema.type === 'boolean') return false;
  if (schema.type === 'number' || schema.type === 'integer') {
    return (property as { minimum?: number }).minimum ?? 0;
  }
  if (schema.enum?.length) return schema.enum[0];
  return '';
}

/**
 * The values a generated form should actually send.
 *
 * Two things are removed: anything still unset, and anything whose field the
 * current configuration hides. The second is the load-bearing one. A hidden
 * field is hidden because the chosen model does not accept it, and the Kaggle
 * nodes refuse a parameter they cannot honour rather than dropping it quietly
 * — so a guidance scale typed for SDXL and left behind when the model changed
 * to Turbo would fail every subsequent run, with no visible control to clear.
 *
 * This does not contradict "hidden is not absent" above: what a field *holds*
 * is still untouched, and switching the model back shows the control again.
 * This governs one submission.
 */
export function submittableValues(
  fields: Array<[string, unknown]>,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const visible = visibleFields(fields, (field) => values[field]);

  return Object.fromEntries(
    visible
      .map(([name]) => [name, values[name]] as const)
      .filter(([, value]) => value !== undefined),
  );
}

/**
 * Which brand mark a node wears.
 *
 * Most tools front exactly one vendor and declare it once, on themselves —
 * `node.brand`. A few choose at configuration time: `apiwrapper.image` runs on
 * Gemini, Flow, ChatGPT, Copilot or Qwen depending on one enum, and a node
 * showing a Gemini mark while set to ChatGPT would be actively misleading. Such
 * a tool names that field with `node.brandField`, and the gateway's own wire
 * values are already the brand vocabulary, so no translation table exists to
 * fall out of step.
 *
 * The field's value only counts when it is a literal. A bound one is not known
 * until the run reaches this node, so the declared brand stands rather than the
 * canvas inventing an answer — the same rule bindings follow everywhere else.
 *
 * Lives here, beside `isFieldVisible` and `initialValueFor`, because it is a
 * pure rule about presentation and the dashboard has nowhere to put a test.
 */
export function resolveNodeBrand(
  node: { brand: string | null; brandField: string | null },
  inputs: Record<string, NodeInputBinding> = {},
): string | null {
  if (!node.brandField) return node.brand;

  const configured = inputs[node.brandField];
  if (configured?.kind === 'literal' && typeof configured.value === 'string' && configured.value) {
    return configured.value;
  }

  return node.brand;
}

/**
 * How many enum options before a plain dropdown stops being usable.
 *
 * Below this a dropdown is faster than typing; above it, scanning an unfiltered
 * list is worse than searching one.
 */
const SEARCHABLE_THRESHOLD = 12;

/**
 * Which control a field gets.
 *
 * The tool's own `x-ui` hint wins. Everything else is inferred from the JSON
 * Schema, so a tool written without a hint still renders sensibly — the hint
 * is an override, never a requirement. Shared by the dashboard's form and the
 * phone's, so a field is the same control on both.
 */
export function controlFor(property: unknown): UiControl {
  const hint = readUiHint(property);
  if (hint?.control) return hint.control;

  const schema = (property ?? {}) as {
    type?: string;
    enum?: unknown[];
    maxLength?: number;
    format?: string;
    title?: unknown;
  };
  if (schema.type === 'boolean') return 'checkbox';

  if (schema.enum) {
    return schema.enum.length > SEARCHABLE_THRESHOLD ? 'searchable-select' : 'select';
  }

  if (schema.type === 'number' || schema.type === 'integer') return 'number';

  // A field the tool declared as long is a field people will write prose in.
  if ((schema.maxLength ?? 0) > 200) return 'textarea';

  if (schema.format === 'uri' || /url$/i.test(String(schema.title ?? ''))) return 'url';

  return 'text';
}

/** `maxRedirects` → `Max Redirects`. A label nobody has to write by hand. */
export function humanize(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/^./, (character) => character.toUpperCase());
}

/** A field's label: the hint's, or its name made readable. */
export function labelFor(name: string, hint: UiHint | null): string {
  return hint?.label ?? humanize(name);
}
