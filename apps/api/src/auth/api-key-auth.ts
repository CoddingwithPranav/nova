import { createHash } from 'node:crypto';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { AuthenticatedUser } from './auth.guard.js';

/**
 * `Authorization: Bearer <api key>` → the user it belongs to, or null.
 *
 * Lives apart from the guard because it has a second caller: the voice
 * WebSocket authenticates its upgrade rather than a request, and Nest's guards
 * never see an upgrade. A second copy of this would be a second place a revoked
 * key could still be honoured.
 */
export async function resolveApiKeyUser(
  prisma: PrismaService,
  authorization: string | undefined,
): Promise<AuthenticatedUser | null> {
  if (!authorization?.startsWith('Bearer ')) return null;

  const plaintext = authorization.slice('Bearer '.length).trim();
  if (!plaintext) return null;

  const keyHash = createHash('sha256').update(plaintext).digest('hex');
  const record = await prisma.client.apiKey.findUnique({
    where: { keyHash },
    include: { user: true },
  });

  // `record.user` is checked because a key can outlive its owner: the relation
  // is nullable, and a key whose user is gone answered every request with a 500
  // from `user.id` rather than the 401 it deserves.
  if (
    !record ||
    !record.user ||
    record.revokedAt ||
    (record.expiresAt && record.expiresAt < new Date())
  ) {
    return null;
  }

  // Fire-and-forget: last-used tracking must not slow the request path.
  void prisma.client.apiKey
    .update({ where: { id: record.id }, data: { lastUsedAt: new Date() } })
    .catch(() => undefined);

  return {
    id: record.user.id,
    email: record.user.email,
    name: record.user.name,
    via: 'api-key',
  };
}
