/**
 * Where the sandboxer is, read at use rather than at import — the API must
 * boot, and every other page work, on a lab that never started it.
 */
export function sandboxerBase(): string | null {
  return (process.env['SANDBOXER_URL'] ?? '').trim().replace(/\/+$/, '') || null;
}

export function sandboxerToken(): string {
  return (process.env['INTERNAL_API_TOKEN'] ?? '').trim();
}
