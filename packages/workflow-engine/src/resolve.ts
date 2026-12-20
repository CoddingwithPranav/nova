import { normalizePath } from './json-tree.js';
import type { WorkflowNode } from '@homelab/shared';

/**
 * Turning a node's declared inputs into the payload the tool actually receives.
 *
 * Bindings are read, never evaluated: a binding names an upstream node and a
 * path, and resolution is a lookup. There is no expression language and
 * therefore nothing to sandbox — see ADR 0007.
 */

export class BindingResolutionError extends Error {
  constructor(
    readonly nodeId: string,
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'BindingResolutionError';
  }
}

export type NodeOutputs = Readonly<Record<string, unknown>>;

/**
 * Builds the input object for one node.
 *
 * Fields the node does not set are omitted rather than sent as undefined, so
 * the tool's own Zod defaults still apply — the single place a default is
 * declared stays the tool's schema.
 */
export function resolveNodeInput(
  node: WorkflowNode,
  outputsByNodeId: NodeOutputs,
): Record<string, unknown> {
  const input: Record<string, unknown> = {};

  for (const [field, binding] of Object.entries(node.inputs)) {
    if (binding.kind === 'literal') {
      if (binding.value !== undefined && binding.value !== '') input[field] = binding.value;
      continue;
    }

    if (binding.kind === 'list') {
      // Order is the order the operator arranged, and it is load-bearing:
      // FFmpeg's `replaceAudio` takes the video first and the audio second,
      // and swapping them produces a silent video rather than an error.
      input[field] = binding.items.map((item) =>
        item.kind === 'literal' ? item.value : readOne(node.id, field, item, outputsByNodeId),
      );
      continue;
    }

    input[field] = readOne(node.id, field, binding, outputsByNodeId);
  }

  return input;
}

/** Reads a dot path out of an arbitrary JSON value. Array indices are supported. */
/** One binding, resolved against the node that produced it. */
function readOne(
  nodeId: string,
  field: string,
  binding: { fromNode: string; path: string },
  outputsByNodeId: NodeOutputs,
): unknown {
  if (!(binding.fromNode in outputsByNodeId)) {
    throw new BindingResolutionError(
      nodeId,
      field,
      `"${field}" reads from node "${binding.fromNode}", which produced no output`,
    );
  }

  const value = readPath(outputsByNodeId[binding.fromNode], binding.path);
  if (value === undefined) {
    throw new BindingResolutionError(
      nodeId,
      field,
      `"${binding.fromNode}.${binding.path}" was not present in that node's output`,
    );
  }
  return value;
}

export function readPath(source: unknown, path: string): unknown {
  const segments = normalizePath(path).split('.').filter(Boolean);
  return walk(source, segments);
}

function walk(source: unknown, segments: readonly string[]): unknown {
  let current = source;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (current === null || current === undefined) return undefined;

    if (segment === '*') {
      // A wildcard fans out: the remainder of the path is read against every
      // element and the results collected. Explicit and opt-in, because
      // `files.*.url` returning a list where `files.0.url` returns a string is
      // a difference the node downstream has to be built for.
      if (!Array.isArray(current)) return undefined;
      const rest = segments.slice(index + 1);
      return current.map((entry) => walk(entry, rest)).filter((entry) => entry !== undefined);
    }

    if (Array.isArray(current)) {
      const position = Number(segment);
      if (!Number.isInteger(position)) return undefined;
      current = current[position];
      continue;
    }

    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }

  return current;
}

/**
 * Every dot path a value exposes, for the binding picker in the node
 * inspector. Derived from a JSON Schema so the choices are the tool's declared
 * contract rather than whatever one past run happened to return.
 */
export function outputPaths(schema: Record<string, unknown>, prefix = '', depth = 0): string[] {
  // Deeper than it used to be. Four levels stopped short of the shapes that
  // actually occur — a file reference inside an array inside a result object
  // is already at four — and the schema is a bounded document, not user data.
  if (depth > 8) return [];

  // An array contributes `[0]` and everything beneath it. Without this the
  // picker offered `files` and stopped, and `files.0.url` — the download URL,
  // which is the single most common thing a downstream node wants — could not
  // be selected at all. A real run's output is richer still; this is the
  // fallback for a node that has not run yet.
  const items = schema['items'];
  if (typeof items === 'object' && items !== null) {
    const first = prefix ? `${prefix}.0` : '0';
    const nested = outputPaths(items as Record<string, unknown>, first, depth + 1);
    return [first, ...nested.filter((entry) => entry !== first)];
  }

  const properties = schema['properties'];
  if (typeof properties !== 'object' || properties === null) {
    return prefix ? [prefix] : [];
  }

  const paths: string[] = [];
  for (const [key, raw] of Object.entries(properties as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const child = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const nested = outputPaths(child, path, depth + 1);
    // A leaf contributes itself; an object contributes its leaves *and* itself,
    // because binding a whole object to an object-typed input is legitimate.
    paths.push(path, ...nested.filter((entry) => entry !== path));
  }

  return paths;
}
