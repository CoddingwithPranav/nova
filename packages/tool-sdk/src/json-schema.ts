import { z } from 'zod';

/**
 * Converts a tool's Zod schema to JSON Schema for the API response. The
 * dashboard builds its run form from this, so the form cannot drift from what
 * the worker will actually accept.
 */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
}
