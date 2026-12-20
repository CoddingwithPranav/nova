import { createRequire } from 'node:module';

/**
 * The gateway's own OpenAPI document, committed beside this package.
 *
 * The gateway is a separate server with its own contract, and
 * it has been rebuilt underneath this lab at least once — routes moved from
 * synchronous to job-based, a required field disappeared, two whole providers
 * were withdrawn. None of that failed loudly: FastAPI ignores a field it does
 * not know, so a node kept sending `download_quality` to a route that had
 * stopped reading it, and a withdrawn provider answered 404 only when somebody
 * ran the node.
 *
 * So the contract is checked here, at build time, against a copy of the
 * document the gateway publishes. Refreshing it is one command —
 * `pnpm gateway:contract` — and the tests that read it are what turn the next
 * rewrite into a failing build instead of a failed generation.
 */

export interface GatewaySchema {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  anyOf?: GatewaySchema[];
  items?: GatewaySchema;
  properties?: Record<string, GatewaySchema>;
  required?: string[];
  $ref?: string;
  additionalProperties?: boolean | GatewaySchema;
}

interface OpenApiDocument {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, GatewaySchema> };
}

interface Operation {
  requestBody?: { content: Record<string, { schema: GatewaySchema }> };
  responses: Record<string, { content?: Record<string, { schema: GatewaySchema }> }>;
}

// A JSON import needs an assertion under Node's ESM loader and a `resolveJsonModule`
// that would leak the whole document into every consumer's types. `createRequire`
// reads it once, as data, which is all it ever is.
const document = createRequire(import.meta.url)('../gateway/openapi.json') as OpenApiDocument;

export function gatewayDocument(): OpenApiDocument {
  return document;
}

/** Every path the gateway serves, so a route that vanished is a failing test. */
export function gatewayPaths(): string[] {
  return Object.keys(document.paths).sort();
}

function dereference(schema: GatewaySchema): GatewaySchema {
  if (!schema.$ref) return schema;
  const name = schema.$ref.split('/').pop() ?? '';
  const target = document.components.schemas[name];
  if (!target) throw new Error(`The gateway document has no schema "${name}".`);
  return dereference(target);
}

function operation(path: string, method: 'get' | 'post' | 'patch' | 'delete'): Operation {
  const item = document.paths[path];
  if (!item) throw new Error(`The gateway serves no ${path}. Routes: ${gatewayPaths().join(', ')}`);
  const found = item[method];
  if (!found) throw new Error(`The gateway serves no ${method.toUpperCase()} ${path}.`);
  return found;
}

/** The request body schema of one route, with `$ref`s resolved. */
export function requestSchema(path: string, method: 'post' | 'patch' = 'post'): GatewaySchema {
  const body = operation(path, method).requestBody;
  if (!body) throw new Error(`${method.toUpperCase()} ${path} takes no request body.`);
  const schema = body.content['application/json']?.schema;
  if (!schema) throw new Error(`${method.toUpperCase()} ${path} takes no JSON body.`);
  return dereference(schema);
}

/** The success response schema of one route, with `$ref`s resolved. */
export function responseSchema(path: string, method: 'get' | 'post' = 'post'): GatewaySchema {
  const responses = operation(path, method).responses;
  const success = responses['200'] ?? responses['202'];
  const schema = success?.content?.['application/json']?.schema;
  if (!schema) throw new Error(`${method.toUpperCase()} ${path} returns no JSON.`);
  return dereference(schema);
}

/**
 * The values a field accepts, whether the document states them inline or hides
 * them inside the `anyOf` FastAPI emits for an optional literal.
 *
 * `Literal[4, 6, 8, 10] | None` serialises as `anyOf: [{enum: […]}, {type: null}]`,
 * so reading `enum` alone finds nothing for exactly the fields most worth
 * checking.
 */
export function allowedValues(schema: GatewaySchema, field: string): unknown[] | null {
  const property = schema.properties?.[field];
  if (!property) return null;

  const values = (candidate: GatewaySchema): unknown[] | null => {
    const resolved = dereference(candidate);
    if (resolved.enum) return resolved.enum;
    if (resolved.const !== undefined) return [resolved.const];
    return null;
  };

  // The property itself, then each arm of the `anyOf` — either of which may be
  // a `$ref` to a named enum, which is how a Python `StrEnum` arrives.
  return (
    values(property) ??
    (property.anyOf ?? []).reduce<unknown[] | null>((found, arm) => found ?? values(arm), null)
  );
}

/**
 * Which of `sent`'s keys the route would silently discard.
 *
 * The check that matters most. Pydantic ignores an unknown field rather than
 * refusing it, so a node that keeps sending a parameter the gateway has dropped
 * goes on succeeding while doing something else entirely — which is exactly how
 * every Flow clip came back at the project's own sticky settings.
 */
export function unknownFields(schema: GatewaySchema, sent: Record<string, unknown>): string[] {
  const known = new Set(Object.keys(schema.properties ?? {}));
  return Object.keys(sent).filter((key) => !known.has(key));
}

/** Fields the route requires that `sent` does not carry. */
export function missingFields(schema: GatewaySchema, sent: Record<string, unknown>): string[] {
  return (schema.required ?? []).filter((key) => !(key in sent));
}
