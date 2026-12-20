/**
 * Turning a node's real output into something a person can click through.
 *
 * The binding picker used to be built from a tool's *declared* JSON Schema,
 * which has two problems that matter in practice. It stops at a fixed depth,
 * and it cannot describe an array's contents — so an output shaped like
 * `{ files: [{ url, metadata: { mimeType } }] }` offered `files` and nothing
 * below it. The download URL was unreachable without hand-typing a path into a
 * `<select>` that does not accept typing.
 *
 * A real sample from a real run does not have that problem: the array has a
 * known length, every key is present, and the depth is whatever it is. This
 * module summarises one into a tree, and produces the canonical paths that
 * `readPath` already knows how to resolve.
 *
 * Pure, like everything else in this package — no database, no queue, and no
 * knowledge of any particular tool.
 */

export type JsonKind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

export interface JsonNode {
  /** Canonical dot path from the root. Empty at the root itself. */
  path: string;
  /** The last segment, for display. An array index shows as `[0]`. */
  key: string;
  kind: JsonKind;
  /** A short rendering of the value. Never the whole thing. */
  preview: string;
  children?: JsonNode[];
  /** Total children, which may exceed `children.length` when truncated. */
  childCount?: number;
  /** True when children were dropped to keep the sample small. */
  truncated?: boolean;
  /**
   * True when this object looks like an artifact reference.
   *
   * Lets the picker mark the branch that holds a file, which is the single
   * most common thing a downstream node is reaching for.
   */
  fileRef?: boolean;
}

export interface SummarizeLimits {
  /** How deep to descend. */
  maxDepth: number;
  /** How many array elements to keep. */
  maxArrayItems: number;
  /** How many object keys to keep. */
  maxObjectKeys: number;
  /** Longest string kept in a preview. */
  maxStringLength: number;
}

export const DEFAULT_LIMITS: SummarizeLimits = {
  // Deep enough for the shapes that actually occur — the brief's example nests
  // six levels before reaching a URL — without inviting an unbounded walk.
  maxDepth: 12,
  maxArrayItems: 20,
  maxObjectKeys: 60,
  maxStringLength: 200,
};

/**
 * Summarises a value into a tree of selectable paths.
 *
 * Bounded in every direction, because the result is stored and sent to a
 * browser. What is dropped is always *marked* dropped: a silently shortened
 * array would let someone pick `[19]` believing it was the last one.
 */
export function summarizeValue(value: unknown, limits: SummarizeLimits = DEFAULT_LIMITS): JsonNode {
  return describe(value, '', 'root', 0, limits);
}

function describe(
  value: unknown,
  path: string,
  key: string,
  depth: number,
  limits: SummarizeLimits,
): JsonNode {
  const kind = kindOf(value);

  if (kind === 'array') {
    const items = value as unknown[];
    const node: JsonNode = {
      path,
      key,
      kind,
      preview: `${items.length} item${items.length === 1 ? '' : 's'}`,
      childCount: items.length,
    };
    if (depth >= limits.maxDepth) {
      node.truncated = true;
      return node;
    }
    const kept = items.slice(0, limits.maxArrayItems);
    node.children = kept.map((entry, index) =>
      describe(entry, joinIndex(path, index), `[${index}]`, depth + 1, limits),
    );
    if (kept.length < items.length) node.truncated = true;
    return node;
  }

  if (kind === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.entries(record);
    const node: JsonNode = {
      path,
      key,
      kind,
      preview: `${entries.length} field${entries.length === 1 ? '' : 's'}`,
      childCount: entries.length,
    };
    if (looksLikeFileReference(record)) node.fileRef = true;
    if (depth >= limits.maxDepth) {
      node.truncated = true;
      return node;
    }
    const kept = entries.slice(0, limits.maxObjectKeys);
    node.children = kept.map(([name, entry]) =>
      describe(entry, joinKey(path, name), name, depth + 1, limits),
    );
    if (kept.length < entries.length) node.truncated = true;
    return node;
  }

  return { path, key, kind, preview: previewOf(value, limits.maxStringLength) };
}

function kindOf(value: unknown): JsonKind {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return 'object';
  }
}

function previewOf(value: unknown, maxLength: number): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'string') return String(value);
  // A data: URI or a base64 blob is worth *naming* but never worth carrying:
  // it is exactly the payload this whole design keeps out of workflow JSON.
  if (looksBinary(value)) return `${describeBinary(value)} (${value.length} chars)`;
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

const DATA_URI = /^data:([^;,]+)?[;,]/;

/**
 * A `data:` URI is named rather than carried.
 *
 * Only this case. Guessing at base64 by character shape was tried and removed:
 * an encoded blob and a long run of prose are not reliably distinguishable —
 * a pangram uses the whole alphabet, and repeated text satisfies the base64
 * character set — so the guess mislabelled ordinary text as binary and hid a
 * value someone might legitimately bind to. Size is already handled by
 * truncating every string preview, which is the property that actually
 * matters here; a `data:` URI just deserves a better label than its first 200
 * characters.
 */
function looksBinary(value: string): boolean {
  return DATA_URI.test(value);
}

function describeBinary(value: string): string {
  const match = DATA_URI.exec(value);
  return match?.[1] ? `[${match[1]} data]` : '[binary data]';
}

/**
 * Whether an object is one of this repo's artifact references.
 *
 * Matched structurally rather than by a `type` discriminator alone, because
 * tools have historically returned both `{ type: 'file', artifactId }` and a
 * bare `{ artifactId, filename }`.
 */
function looksLikeFileReference(record: Record<string, unknown>): boolean {
  return typeof record['artifactId'] === 'string' && typeof record['filename'] === 'string';
}

function joinKey(prefix: string, key: string): string {
  return prefix ? `${prefix}.${key}` : key;
}

function joinIndex(prefix: string, index: number): string {
  return prefix ? `${prefix}.${index}` : String(index);
}

/**
 * Every selectable path in a summarised tree, in display order.
 *
 * Both leaves and containers: binding a whole object to an object-typed input
 * is legitimate, and so is binding an array.
 */
export function pathsOf(node: JsonNode): string[] {
  const paths: string[] = [];
  const walk = (current: JsonNode): void => {
    if (current.path) paths.push(current.path);
    for (const child of current.children ?? []) walk(child);
  };
  walk(node);
  return paths;
}

/**
 * A stable hash of a value's *shape* — its keys and their kinds, not its data.
 *
 * Used to notice that an upstream node started returning something different,
 * so a saved mapping can be flagged rather than silently resolving to
 * undefined at the next run. Values are excluded deliberately: a prompt
 * changing between runs is not a structural change and must not raise a
 * warning every time.
 */
export function fingerprint(value: unknown): string {
  return hash(shapeOf(value, 0));
}

function shapeOf(value: unknown, depth: number): string {
  if (depth > DEFAULT_LIMITS.maxDepth) return '…';
  const kind = kindOf(value);

  if (kind === 'array') {
    // Only the first element's shape. An array is homogeneous in practice, and
    // hashing every element would make the fingerprint change with the length
    // — which is data, not structure.
    const items = value as unknown[];
    return items.length === 0 ? '[]' : `[${shapeOf(items[0], depth + 1)}]`;
  }

  if (kind === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${key}:${shapeOf(record[key], depth + 1)}`);
    return `{${entries.join(',')}}`;
  }

  return kind;
}

/** FNV-1a. Short, stable across processes, and not used for anything secret. */
function hash(input: string): string {
  let value = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    value ^= input.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, '0');
}

/**
 * Accepts the path syntaxes people actually write, and emits the canonical one.
 *
 * `files[0].url` is what someone types, having seen it in a JSON viewer;
 * `files.0.url` is what `readPath` walks. Both are accepted so a hand-edited
 * graph is not silently broken, and one form is stored.
 */
export function normalizePath(path: string): string {
  return path
    .replace(/\[(\d+)\]/g, '.$1')
    .replace(/\[\*\]/g, '.*')
    .replace(/^\$\.?/, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.|\.$/g, '');
}

/** Renders a canonical path the way the inspector shows it. */
export function describePath(path: string): string {
  return normalizePath(path)
    .split('.')
    .map((segment) => (/^\d+$/.test(segment) ? `[${segment}]` : segment))
    .join(' → ');
}

/** True when the path selects across an array rather than one element. */
export function isWildcardPath(path: string): boolean {
  return normalizePath(path).split('.').includes('*');
}
