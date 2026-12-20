import { controlFor, humanize, initialValueFor, labelFor, type UiHint } from '@homelab/shared';

/**
 * The JSON Schema shapes the dashboard renders controls for.
 *
 * This is the schema the API derived from the tool's own Zod input schema, so
 * a control here can never accept something the worker would reject.
 */
export interface JsonSchemaProperty {
  type?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
  [annotation: string]: unknown;
}

export interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export interface FieldControlProps {
  name: string;
  property: JsonSchemaProperty;
  hint: UiHint | null;
  required: boolean;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled?: boolean;
  /**
   * Reads another field of the same form.
   *
   * Needed by a dropdown whose contents depend on a sibling — a model list
   * scoped to the credential picked above it. The control asks for the fields
   * its `optionsParams` hint names and nothing else, so this stays a lookup
   * rather than handing every control the whole form.
   */
  siblingValue?: (field: string) => unknown;
}

/**
 * The value a field starts at when the schema declares no default.
 *
 * An optional field starts unset — see `initialValueFor`. Seeding one with the
 * schema's minimum is what made a Kaggle video run submit a guidance scale,
 * frame count and step count nobody had typed.
 */
export function defaultFor(property: JsonSchemaProperty, required: boolean): unknown {
  return initialValueFor(property, required);
}

export { controlFor, humanize, labelFor };
