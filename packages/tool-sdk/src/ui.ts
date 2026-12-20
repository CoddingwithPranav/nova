import { z } from 'zod';
import { UI_HINT_KEY, type ArtifactKind, type UiHint } from '@homelab/shared';

/**
 * Sugar for attaching a UI hint to a field, so no tool hand-writes the
 * annotation key.
 *
 * **Merges with a hint the schema already carries**, rather than replacing it.
 * The helpers below return schemas that are already annotated, so wrapping one
 * to add a `showWhen` is an ordinary thing to write — and a replacing `ui`
 * silently dropped the inner `control`, turning a file picker back into the
 * generic array field it was there to fix. The outer call still wins key by
 * key, which is what makes it a refinement.
 *
 * **Never set `meta({ id })` in a helper here.** An id makes `z.toJSONSchema`
 * hoist the schema into `$defs` and emit a `$ref` at every use site, and
 * nothing downstream dereferences a `$ref`: not the dashboard's form renderer,
 * not `hasOutputPath`, not the binding picker. A shared instance carrying an id
 * would silently blank the config panel of every tool using it. There is a
 * regression test for exactly this in `manifest.test.ts`.
 */
export function ui<T extends z.ZodType>(schema: T, hint: UiHint): T {
  const existing = innerHint(schema);
  return schema.meta({ [UI_HINT_KEY]: existing ? { ...existing, ...hint } : hint }) as unknown as T;
}

/**
 * The hint already on a schema, looking through the wrappers a tool adds.
 *
 * `.meta()` reads the outermost schema only, and `fileReferenceList({…})
 * .optional()` is a `ZodOptional` whose own meta is empty — so a naive read
 * finds nothing on exactly the shape a tool actually writes. `z.toJSONSchema`
 * hoists the inner annotation for a plain wrapper, which is why an unwrapped
 * `.optional()` keeps its control; it is only the outer `ui` call, replacing
 * the annotation at the wrapper level, that loses it.
 */
function innerHint(schema: z.ZodType): UiHint | undefined {
  let current: unknown = schema;

  // Bounded rather than `while (true)`: a cycle here would hang the process
  // that builds every manifest, and no legitimate field is nested this deep.
  for (let depth = 0; depth < 8; depth += 1) {
    const meta = (current as z.ZodType).meta?.() as Record<string, unknown> | undefined;
    const found = meta?.[UI_HINT_KEY];
    if (found) return found as UiHint;

    const inner = (current as { def?: { innerType?: unknown } }).def?.innerType;
    if (!inner) return undefined;
    current = inner;
  }
  return undefined;
}

/**
 * An input field holding a reference to a stored credential.
 *
 * The value in the graph is a `Credential` row id, never a secret. The tool
 * exchanges it for the plaintext at execute time via `ctx.credentials.get`, so
 * the secret exists only in the worker's memory, only while it is in use, and
 * never in the saved workflow, the Job row, an export or an API response.
 *
 * Declared on the field rather than in a list on the `ToolDefinition`: a list
 * would be a second place the field is described, and it would drift from the
 * schema the first time someone renamed the field. Same argument as ADR 0008,
 * one level down.
 *
 * A factory, not a shared constant, for the `$ref` reason above.
 */
export function credential(
  credentialType: string,
  options?: { label?: string; optional?: false },
): z.ZodString;
export function credential(
  credentialType: string,
  options: { label?: string; optional: true },
): z.ZodOptional<z.ZodString>;
export function credential(
  credentialType: string,
  options: { label?: string; optional?: boolean } = {},
): z.ZodString | z.ZodOptional<z.ZodString> {
  // Overloaded rather than returning a union, so a required credential infers
  // as `string` and not `string | undefined`. Without the overloads every tool
  // would have to handle an absent value that the schema already guarantees
  // cannot occur — a null check for a case that does not exist.
  const base = ui(z.string().min(1), {
    control: 'credential',
    credentialType,
    ...(options.label ? { label: options.label } : {}),
  });
  return options.optional ? base.optional() : base;
}

/**
 * An input field holding a reference to a stored file.
 *
 * The three accepted shapes are the ones already in the wild across six tools
 * (`ffmpeg`, `thumbnail`, `stt`, `ai-gateway`, `youtube.publish`, the browser
 * capture nodes), collected here so they stop being copy-pasted and so the
 * dashboard has one thing to render:
 *
 *   - a bare artifact id, which is what typing into the old text box produced;
 *   - `{ artifactId, … }`, which is what every tool's own file output looks like;
 *   - `{ id, … }`, which is what an `ArtifactDto` looks like.
 *
 * Widening is deliberate: a graph saved before this existed keeps validating,
 * and a binding from an upstream node's `file` output still lands unchanged.
 *
 * The bytes never enter the graph or the Job row. The reference is resolved
 * with `ctx.readArtifact` at execute time, which is what lets a run happen on a
 * machine that has never seen the file.
 *
 * A factory, not a shared constant, for the `$ref` reason above.
 */
/**
 * The reference union with no control hint, for a field the picker cannot fill.
 *
 * An *array* of files is the case: the picker chooses one file, and the array
 * field's own "From several" mode is how several are assembled. Hinting the
 * items would put a `file` control on something the renderer never reads.
 */
export function fileReferenceSchema(): z.ZodType {
  return z.union([
    z.string().min(1),
    z.object({ artifactId: z.string().min(1) }).loose(),
    z.object({ id: z.string().min(1) }).loose(),
  ]);
}

export function fileReference(options: {
  /** Which artifact kinds the picker offers. Omitted means every kind. */
  kinds?: ArtifactKind[];
  label?: string;
  describe?: string;
}): z.ZodType {
  const base = fileReferenceSchema();
  const described = options.describe ? base.describe(options.describe) : base;
  return ui(described, {
    control: 'file',
    ...(options.kinds ? { artifactKinds: options.kinds } : {}),
    ...(options.label ? { label: options.label } : {}),
  });
}

/**
 * Several files, ordered, each chosen from the artifact library or uploaded.
 *
 * The array counterpart of `fileReference`. Without it a multi-file input is a
 * generic array field — `tools/media`'s `files` declared a bare
 * `z.array(fileReferenceSchema())` and so rendered with no library, no upload
 * button and no way to reorder, even though the asset picker had all of that
 * for a single file.
 *
 * **Order is part of the value**, which is why this is a list an operator
 * arranges rather than a multi-select: FFmpeg's `replaceAudio` takes the video
 * first and the audio second, and swapping them produces a silent video rather
 * than an error.
 *
 * A factory, not a shared constant, for the `$ref` reason above.
 */
export function fileReferenceList(options: {
  /** Which artifact kinds the picker offers. Omitted means every kind. */
  kinds?: ArtifactKind[];
  label?: string;
  describe?: string;
  min?: number;
  max?: number;
  // `ZodType<unknown[]>`, not the bare `ZodType` that `fileReference` returns:
  // a tool iterates this value, and erasing the array-ness would make every
  // call site cast before it could read a length.
}): z.ZodType<unknown[]> {
  let base = z.array(fileReferenceSchema());
  if (options.min !== undefined) base = base.min(options.min);
  if (options.max !== undefined) base = base.max(options.max);

  const described = options.describe ? base.describe(options.describe) : base;
  return ui(described, {
    control: 'file-list',
    ...(options.kinds ? { artifactKinds: options.kinds } : {}),
    ...(options.label ? { label: options.label } : {}),
  });
}

/**
 * The artifact id inside a file reference, or null when there is not one.
 *
 * Null rather than a throw: what a tool should say about an unusable reference
 * differs — which field, and what to bind it to — and that message belongs at
 * the call site, not here.
 */
export function artifactIdOf(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value;
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const id = record['artifactId'] ?? record['id'];
  return typeof id === 'string' && id.trim() !== '' ? id : null;
}

/** Every artifact id in a value that may be one reference or a list of them. */
export function artifactIdsOf(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  return items.map(artifactIdOf).filter((id): id is string => id !== null);
}
