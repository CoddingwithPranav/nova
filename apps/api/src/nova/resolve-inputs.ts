import {
  UI_HINT_KEY,
  isPendingOAuthConnection,
  type CredentialDto,
  type NovaFieldOption,
  type NovaPendingField,
} from '@homelab/shared';

/**
 * Completes a tool's input from what the lab already knows, before Nova runs it.
 *
 * The model used to be the only thing filling a node's inputs, so every run
 * that needed an account turned into a question in prose — "which YouTube
 * channel?" when only one was connected — and a model that did not know an id
 * either asked or invented one. The dashboard's own form never asked: its
 * credential picker takes the sole account on its own. This is that rule on
 * the server, where Nova's calls actually pass:
 *
 * - **A credential field** — one account of the type is filled in; several
 *   become a choice for the operator, rendered as a selection rather than a
 *   question; none is an error naming where to connect one. An id the model
 *   wrote that is not an account of that type is treated as unset: models
 *   invent ids, and failing the run on one helps nobody.
 * - **A field with a schema `default`** is filled from it. Only an explicit
 *   default — never a `minimum` or any other seeding (the "a generated form
 *   must not seed an optional field" trap in CLAUDE.md).
 * - **A required closed set** (`enum`) left unset: one value is filled, two or
 *   more become a choice.
 *
 * Pure — the credentials are handed in — so the cases are testable without a
 * vault.
 */

export type InputShape = 'plain' | 'literal';

export interface ResolveResult {
  input: Record<string, unknown>;
  pending: NovaPendingField[];
  /** Reasons the call cannot go ahead however the operator answers. */
  errors: string[];
}

interface JsonSchema {
  type?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  default?: unknown;
  description?: string;
  title?: string;
  anyOf?: JsonSchema[];
  [UI_HINT_KEY]?: { control?: string; credentialType?: string; label?: string; options?: { value: unknown; label?: string }[] };
}

/**
 * @param shape `plain` for `run_tool`'s input; `literal` for a workflow node,
 *   whose values are `{kind:'literal', value}` and where a binding counts as set.
 * @param key   prefixes each pending field's key, so one gate can carry the
 *   fields of several nodes.
 */
export function resolveInputs(args: {
  toolId: string;
  toolName: string;
  schema: unknown;
  input: Record<string, unknown>;
  shape: InputShape;
  credentialsOfType: (type: string) => CredentialDto[];
  key?: string;
}): ResolveResult {
  const schema = (args.schema ?? {}) as JsonSchema;
  const properties = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const input = { ...args.input };
  const pending: NovaPendingField[] = [];
  const errors: string[] = [];

  const valueOf = (field: string): unknown => {
    const raw = input[field];
    if (args.shape === 'plain') return raw;
    if (raw && typeof raw === 'object' && (raw as { kind?: unknown }).kind === 'binding') return raw;
    return raw && typeof raw === 'object' && 'value' in raw ? (raw as { value: unknown }).value : undefined;
  };
  const isSet = (field: string): boolean => {
    const value = valueOf(field);
    return value !== undefined && value !== null && value !== '';
  };
  const set = (field: string, value: unknown) => {
    input[field] = args.shape === 'plain' ? value : { kind: 'literal', value };
  };

  for (const [field, raw] of Object.entries(properties)) {
    const property = unwrap(raw);
    const hint = property[UI_HINT_KEY];
    const label = hint?.label ?? property.title ?? field;
    const pendingKey = args.key ? `${args.key}.${field}` : field;

    if (hint?.control === 'credential' && hint.credentialType) {
      const accounts = args
        .credentialsOfType(hint.credentialType)
        .filter((credential) => !isPendingOAuthConnection(credential));
      const current = valueOf(field);
      // A binding on a credential is refused by the validator already; leave
      // it for that message rather than overwrite what the model wrote.
      if (current && typeof current === 'object') continue;
      if (typeof current === 'string' && accounts.some((account) => account.id === current)) continue;
      if (typeof current === 'string' && current.length > 0) delete input[field];

      if (accounts.length === 1) {
        set(field, accounts[0]!.id);
      } else if (accounts.length > 1 && required.has(field)) {
        // Only a required field is a question. An optional account field —
        // Antigravity's, Kaggle's — means the lab pools those accounts and
        // picks one at admission, so asking would be a card with no purpose.
        pending.push({
          key: pendingKey,
          field,
          label,
          toolName: args.toolName,
          ...(property.description ? { description: property.description } : {}),
          options: accounts.map(credentialOption),
        });
      } else if (required.has(field)) {
        errors.push(
          `${args.toolName} needs a ${hint.credentialType} account for "${label}", and none is connected. ` +
            'Tell the operator to connect one in Settings → Integrations.',
        );
      }
      continue;
    }

    if (isSet(field)) continue;

    if (property.default !== undefined) {
      set(field, property.default);
      continue;
    }

    if (!required.has(field)) continue;

    const closed = closedOptions(property);
    if (closed.length === 1) {
      set(field, closed[0]!.value);
    } else if (closed.length > 1) {
      pending.push({
        key: pendingKey,
        field,
        label,
        toolName: args.toolName,
        ...(property.description ? { description: property.description } : {}),
        options: closed,
      });
    }
  }

  return { input, pending, errors };
}

/** Writes the operator's answers back into the input they belong to. */
export function applyAnswers(
  input: Record<string, unknown>,
  fields: NovaPendingField[],
  answers: Record<string, string>,
  shape: InputShape,
): Record<string, unknown> {
  const next = { ...input };
  for (const field of fields) {
    const chosen = answers[field.key];
    if (chosen === undefined) continue;
    // The answer must be one of the offered values — the card cannot invent
    // one, and neither can anything posting to the route.
    const option = field.options.find((candidate) => candidate.value === chosen);
    if (!option) continue;
    const value = option.raw ?? option.value;
    next[field.field] = shape === 'plain' ? value : { kind: 'literal', value };
  }
  return next;
}

function credentialOption(credential: CredentialDto): NovaFieldOption {
  const { accountName, accountHandle } = credential.metadata;
  const account =
    accountName && accountHandle && accountName !== accountHandle
      ? `${accountName} · ${accountHandle}`
      : (accountHandle ?? accountName);
  const detail = [account, credential.category, credential.status === 'FAILED' ? 'last test failed' : null]
    .filter(Boolean)
    .join(' · ');
  return { value: credential.id, label: credential.name, ...(detail ? { detail } : {}) };
}

function closedOptions(property: JsonSchema): NovaFieldOption[] {
  const labels = new Map(
    (property[UI_HINT_KEY]?.options ?? []).map((option) => [String(option.value), option.label]),
  );
  return (property.enum ?? []).map((value) => ({
    value: String(value),
    label: labels.get(String(value)) ?? String(value),
    ...(typeof value === 'string' ? {} : { raw: value }),
  }));
}

/** Looks through `anyOf: [X, {type:'null'}]`, the shape an optional field can take. */
function unwrap(schema: JsonSchema): JsonSchema {
  if (schema.anyOf && !schema.enum) {
    const inner = schema.anyOf.find((part) => part.type !== 'null');
    if (inner) return { ...inner, ...omit(schema, 'anyOf') };
  }
  return schema;
}

function omit(schema: JsonSchema, key: keyof JsonSchema): JsonSchema {
  const copy = { ...schema };
  delete copy[key];
  return copy;
}
