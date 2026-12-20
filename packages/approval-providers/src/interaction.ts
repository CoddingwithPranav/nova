import { REVIEWER_DECISIONS, type ReviewerDecision } from '@homelab/shared';

/**
 * What a Discord button carries, and how a click is bound to one approval.
 *
 * Discord gives a component 100 characters of `custom_id` and hands it back
 * verbatim on click. That is the entire channel between the message and the
 * handler, so the id has to identify the approval exactly — a button that said
 * only "approve" would approve whatever happened to be pending.
 *
 * **Replay is prevented by the database, not by this string.** The decision is
 * claimed with a compare-and-swap on `decision: 'PENDING'`, so a click on an
 * old message — a scrollback from last week, or the same button twice — finds
 * the row already decided and changes nothing. The id needs to be
 * *unambiguous*, not unguessable: it grants no authority on its own, and
 * anyone who can click it can already read the channel. Authorisation is a
 * separate check against the configured users and roles.
 */

const PREFIX = 'hl-approve';
const SEPARATOR = ':';

/** Discord's hard limit on a component id. */
export const CUSTOM_ID_MAX = 100;

export function encodeCustomId(approvalId: string, decision: ReviewerDecision): string {
  const id = [PREFIX, decision, approvalId].join(SEPARATOR);
  if (id.length > CUSTOM_ID_MAX) {
    // A cuid is 25 characters and the longest decision is 17, so this cannot
    // happen with real ids — it is here so that a future id format changing
    // fails loudly at the point of construction rather than silently
    // truncating into a button that resolves the wrong approval.
    throw new Error(`Discord custom id is ${id.length} characters, over the ${CUSTOM_ID_MAX} limit`);
  }
  return id;
}

export interface DecodedCustomId {
  approvalId: string;
  decision: ReviewerDecision;
}

/** Null for anything that is not one of our buttons, or is malformed. */
export function decodeCustomId(customId: string): DecodedCustomId | null {
  const parts = customId.split(SEPARATOR);
  if (parts.length !== 3) return null;

  const [prefix, decision, approvalId] = parts;
  if (prefix !== PREFIX) return null;
  if (!approvalId) return null;
  if (!(REVIEWER_DECISIONS as readonly string[]).includes(decision ?? '')) return null;

  return { approvalId, decision: decision as ReviewerDecision };
}

/**
 * Whether this reviewer may decide.
 *
 * Empty lists mean anyone who can see the channel, which is a legitimate setup
 * for a private server and a poor one anywhere else — so the caller states it
 * rather than this inferring it, and the message says which applies.
 *
 * A user id match wins on its own; otherwise any one of their roles must be
 * listed. Both lists being empty is the only way to allow everyone, so a
 * misconfigured node with a role that no longer exists refuses everybody
 * rather than admitting them.
 */
export function isAuthorised(
  reviewer: { userId: string; roleIds: readonly string[] },
  allowed: { userIds: readonly string[]; roleIds: readonly string[] },
): boolean {
  if (allowed.userIds.length === 0 && allowed.roleIds.length === 0) return true;
  if (allowed.userIds.includes(reviewer.userId)) return true;
  return reviewer.roleIds.some((role) => allowed.roleIds.includes(role));
}

/**
 * The role ids of whoever clicked, from either shape Discord hands back.
 *
 * discord.js resolves `interaction.member` to a `GuildMember` when the guild is
 * cached, whose roles are a collection — but when it is not, the member is the
 * **raw interaction payload**, where `roles` is a plain array of id strings.
 * Reading only `roles.cache` finds nothing in that case and the reviewer is
 * refused as unauthorised, which is indistinguishable from being genuinely off
 * the list.
 *
 * That is not a rare path. An uncached guild is what a worker sees for the
 * first click after a restart, and for any click that arrives before
 * `GUILD_CREATE` has been processed.
 *
 * Null member — a click in a DM — is no roles rather than an error: an empty
 * allow-list still permits it, and a populated one still refuses it, which is
 * the right answer both times.
 */
export function reviewerRoleIds(member: unknown): string[] {
  if (member === null || typeof member !== 'object') return [];
  const roles = (member as { roles?: unknown }).roles;

  // The raw payload: `roles` is the array itself.
  if (Array.isArray(roles)) return roles.filter((role): role is string => typeof role === 'string');

  // A resolved GuildMember: the ids are the keys of the cache collection.
  const cache = (roles as { cache?: { keys?: () => Iterable<unknown> } } | undefined)?.cache;
  if (cache && typeof cache.keys === 'function') return [...cache.keys()].map(String);

  return [];
}

/** Splits a comma-separated id list from the node's config. */
export function parseIdList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}
