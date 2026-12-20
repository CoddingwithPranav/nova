import { shareUrl, signShare } from '@homelab/storage';

/**
 * A signed, expiring link to an artifact that needs no session.
 *
 * One mint for the two things that hand a file to the outside — a tool's
 * `ctx.shareArtifact` (Instagram fetching a Reel) and the approval card's
 * Watch link — so the two cannot disagree about how a link is signed or when
 * it counts as reachable.
 *
 * Both halves of the address are read once, at boot. `API_PUBLIC_URL` is the
 * lab's real address, not where the API listens (`docs/deployment.md`): on a
 * laptop it is usually unset, and then there is no link to make — a link
 * nothing outside can open is worse than none.
 */
const BASE = process.env['API_PUBLIC_URL']?.trim() || undefined;
const SECRET = process.env['INTERNAL_API_TOKEN']?.trim() || process.env['HOMELAB_API_KEY']?.trim() || undefined;

export const SHARE_DEFAULT_TTL_MS = 15 * 60_000;

/** Whether this worker can mint a link at all. */
export function canShare(): boolean {
  return Boolean(BASE && SECRET);
}

/**
 * The link, or null when the lab has no public address. Does not check the
 * artifact exists or is READY — the caller has the row and decides that.
 */
export function mintShareLink(artifactId: string, expiresAt: Date | number): string | null {
  if (!BASE || !SECRET) return null;
  const exp = typeof expiresAt === 'number' ? expiresAt : expiresAt.getTime();
  return shareUrl({ apiPublicUrl: BASE, id: artifactId, exp, sig: signShare({ id: artifactId, exp }, SECRET) });
}
