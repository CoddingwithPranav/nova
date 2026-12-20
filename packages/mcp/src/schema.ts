/**
 * An MCP tool's `inputSchema`, made into something a function declaration
 * accepts.
 *
 * MCP servers are generated from Pydantic, Zod and hand-written JSON, so
 * their schemas carry `$schema`, `$id`, local `$ref`s into `$defs`, and
 * `anyOf: [X, {type: null}]` for an optional field. The transport's own
 * `toGeminiSchema` strips much of what Gemini rejects, but it cannot follow a
 * `$ref` — a reference it drops leaves a parameter with no shape, and the
 * model fills it with whatever it likes. So references are inlined here,
 * depth-bounded because a schema may be recursive, and the rest is left to
 * the transport.
 */
const MAX_DEPTH = 8;
const DROPPED = new Set(['$schema', '$id', '$defs', 'definitions', '$comment']);

type Json = Record<string, unknown>;

export function cleanSchema(schema: unknown): Json {
  const root = isObject(schema) ? schema : {};
  const defs = { ...(asObject(root['definitions']) ?? {}), ...(asObject(root['$defs']) ?? {}) };
  const cleaned = asObject(walk(root, defs, 0)) ?? {};

  // A function's parameters are always an object, even for a tool that takes
  // nothing — and a server that omits `type` means one.
  return {
    ...cleaned,
    type: 'object',
    properties: asObject(cleaned['properties']) ?? {},
  };
}

function walk(node: unknown, defs: Json, depth: number): unknown {
  if (Array.isArray(node)) return node.map((item) => walk(item, defs, depth));
  if (!isObject(node)) return node;

  const ref = node['$ref'];
  if (typeof ref === 'string') {
    const target = resolveRef(ref, defs);
    // Past the depth, or a reference outside this document: an open object
    // is the honest description of "something the model cannot see into".
    if (!target || depth >= MAX_DEPTH) {
      return { type: 'object', description: describe(node) };
    }
    const { $ref: _ref, ...siblings } = node;
    return walk({ ...target, ...siblings }, defs, depth + 1);
  }

  // `anyOf: [X, {type: 'null'}]` is how an optional field is spelled by most
  // generators. Optionality is already `required`'s business, so the null arm
  // only confuses a declaration format with no null type.
  for (const key of ['anyOf', 'oneOf'] as const) {
    const arms = node[key];
    if (Array.isArray(arms)) {
      const real = arms.filter((arm) => !(isObject(arm) && arm['type'] === 'null'));
      if (real.length === 1 && real.length < arms.length) {
        const { [key]: _arms, ...rest } = node;
        return walk({ ...(real[0] as Json), ...rest }, defs, depth);
      }
    }
  }

  const out: Json = {};
  for (const [key, value] of Object.entries(node)) {
    if (DROPPED.has(key)) continue;
    // `type: ['string', 'null']` is the other spelling of the same thing.
    if (key === 'type' && Array.isArray(value)) {
      const types = value.filter((type) => type !== 'null');
      out[key] = types.length === 1 ? types[0] : types;
      continue;
    }
    out[key] = walk(value, defs, depth);
  }
  return out;
}

function resolveRef(ref: string, defs: Json): Json | null {
  const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
  if (!match) return null;
  const name = decodeURIComponent(match[1]!.replace(/~1/g, '/').replace(/~0/g, '~'));
  return asObject(defs[name]);
}

function describe(node: Json): string {
  return typeof node['description'] === 'string' ? node['description'] : 'An object.';
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): Json | null {
  return isObject(value) ? value : null;
}
