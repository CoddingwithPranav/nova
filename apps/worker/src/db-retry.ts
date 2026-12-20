/**
 * A Postgres connection blip is not the tool's failure.
 *
 * `reportProgress` and the checkpoint writer call `prisma.job.update`
 * directly from inside a tool's `execute`, outside any retry the tool itself
 * might have. Under host load the Docker network's embedded DNS or Postgres
 * itself can refuse a connection for a few seconds — "Can't reach database
 * server at `postgres`", `EAI_AGAIN`, `ECONNREFUSED` — and that thrown error
 * propagates straight out of `execute` into `handleFailure`, which has no way
 * to tell it apart from the tool's own work failing. `errorCodeOf` calls it
 * `UNKNOWN`, and a non-idempotent tool (most generation tools) never retries
 * an `UNKNOWN`, so a five-second DNS hiccup permanently failed a Flow render
 * that was checkpointed and otherwise fine.
 *
 * Retrying the write itself, a few times over a few seconds, is the right
 * layer for this: the blip is almost always gone by the second attempt, and
 * it means a progress tick or a checkpoint save never gets to decide a whole
 * job's fate.
 */

const TRANSIENT_DB_PATTERN =
  /ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|ECONNRESET|Can't reach database server|Connection terminated|Server has closed the connection/i;

export function isTransientDbError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_DB_PATTERN.test(message);
}

export interface DbRetryOptions {
  attempts?: number;
  baseDelayMs?: number;
}

const DEFAULT_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 500;

/**
 * Retries `fn` while it keeps throwing a transient-looking Postgres
 * connection error, with a short exponential backoff. A non-transient error —
 * a real validation or constraint failure — is thrown on the first attempt,
 * unchanged.
 */
export async function withDbRetry<T>(fn: () => Promise<T>, options: DbRetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!isTransientDbError(error) || attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** (attempt - 1)));
    }
  }
  // Unreachable — the loop always returns or throws — but keeps the type
  // checker honest about `lastError` being assigned on every path that
  // reaches here.
  throw lastError;
}
