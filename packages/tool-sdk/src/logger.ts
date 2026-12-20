export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** Fallback used by tests and by tools invoked outside a worker. */
export const consoleLogger: Logger = {
  debug: (m, meta) => console.debug(m, redact(meta) ?? ''),
  info: (m, meta) => console.info(m, redact(meta) ?? ''),
  warn: (m, meta) => console.warn(m, redact(meta) ?? ''),
  error: (m, meta) => console.error(m, redact(meta) ?? ''),
};

/**
 * Field names whose values are never printed. Matched case-insensitively as a
 * substring, so `openaiApiKey`, `AUTH_TOKEN` and `db_password` are all caught.
 */
const SECRET_KEY_PATTERN =
  /(pass(word|phrase)?|secret|token|api[-_]?key|credential|authorization|auth|cookie|session|private[-_]?key|bearer|signature)/i;

/** Values that look like a credential regardless of what they are called. */
const SECRET_VALUE_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI-style
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
];

export const REDACTED = '[redacted]';

const MAX_DEPTH = 6;

/**
 * Strips anything that looks like a credential out of log metadata.
 *
 * Tool inputs reach the log trail, and a tool's input schema is written by
 * whoever added the tool — so the safe assumption is that a secret *will*
 * eventually be passed as an ordinary field. Redaction at the sink is the only
 * place that assumption can be enforced once for every tool (§39).
 */
export function redact<T>(value: T, depth = 0): T {
  if (depth > MAX_DEPTH) return REDACTED as T;

  if (typeof value === 'string') return redactString(value) as T;
  if (value === null || typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.map((entry) => redact(entry, depth + 1)) as T;
  }

  const source = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    output[key] = SECRET_KEY_PATTERN.test(key) ? REDACTED : redact(entry, depth + 1);
  }
  return output as T;
}

function redactString(value: string): string {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value)) ? REDACTED : value;
}
