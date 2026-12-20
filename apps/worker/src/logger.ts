import type { Logger } from '@homelab/tool-sdk';
import { redact } from '@homelab/tool-sdk';

/**
 * Values that must never appear in a log line, whatever field they arrive
 * under. Populated as a job resolves credentials.
 *
 * `redact` already strips credential-*shaped* fields and values, which catches
 * the common cases. This catches the rest: a secret this process is known to
 * have handed to a tool cannot be printed even if the tool logs it under an
 * innocent name and it looks like nothing in particular.
 */
export type SecretRegistry = Pick<Set<string>, 'add' | 'has'> & { values(): IterableIterator<string> };

export const REDACTED = '[redacted]';

/** Structured single-line JSON logs — greppable in `docker compose logs`. */
export function createLogger(
  scope: string,
  meta: Record<string, unknown> = {},
  secrets?: SecretRegistry,
): Logger {
  const emit = (level: string, message: string, extra?: Record<string, unknown>) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      scope,
      message: scrub(message, secrets),
      ...meta,
      ...(extra ? (scrub(redact(extra), secrets) as Record<string, unknown>) : {}),
    });
    if (level === 'error' || level === 'warn') console.error(line);
    else console.log(line);
  };

  return {
    debug: (message, extra) => emit('debug', message, extra),
    info: (message, extra) => emit('info', message, extra),
    warn: (message, extra) => emit('warn', message, extra),
    error: (message, extra) => emit('error', message, extra),
  };
}

/**
 * Replaces every known secret wherever it appears, including inside a longer
 * string — a tool that logs `Authorization: Bearer sk-…` is the case that
 * matters, and field-name redaction alone does not catch it.
 */
export function scrub<T>(value: T, secrets?: SecretRegistry): T {
  if (!secrets) return value;

  const replaceIn = (text: string): string => {
    let out = text;
    for (const secret of secrets.values()) {
      // Short values are skipped: a two-character "password" would rewrite
      // half the line into noise, and is not a secret worth protecting.
      if (secret.length < 6) continue;
      if (out.includes(secret)) out = out.split(secret).join(REDACTED);
    }
    return out;
  };

  const walk = (input: unknown, depth: number): unknown => {
    if (depth > 6) return input;
    if (typeof input === 'string') return replaceIn(input);
    if (input === null || typeof input !== 'object') return input;
    if (Array.isArray(input)) return input.map((entry) => walk(entry, depth + 1));

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(input as Record<string, unknown>)) {
      out[key] = walk(entry, depth + 1);
    }
    return out;
  };

  return walk(value, 0) as T;
}
