import { describe, expect, it } from 'vitest';
import {
  CUSTOM_ID_MAX,
  decodeCustomId,
  encodeCustomId,
  isAuthorised,
  parseIdList,
  reviewerRoleIds,
} from './interaction.js';

describe('custom ids', () => {
  it('round-trips every decision', () => {
    for (const decision of ['APPROVED', 'REJECTED', 'REGENERATE', 'CHANGES_REQUESTED'] as const) {
      expect(decodeCustomId(encodeCustomId('cmtd9abc0001', decision))).toEqual({
        approvalId: 'cmtd9abc0001',
        decision,
      });
    }
  });

  it('binds the click to one approval, never to whatever is pending', () => {
    const id = encodeCustomId('approval-1', 'APPROVED');
    expect(decodeCustomId(id)?.approvalId).toBe('approval-1');
    expect(decodeCustomId(encodeCustomId('approval-2', 'APPROVED'))?.approvalId).toBe('approval-2');
  });

  it('fits inside Discord’s limit for a real id', () => {
    // A cuid is 25 characters; the longest decision is CHANGES_REQUESTED.
    expect(encodeCustomId('cmtd9u282000aw5m6z0c9m4gv', 'CHANGES_REQUESTED').length)
      .toBeLessThanOrEqual(CUSTOM_ID_MAX);
  });

  it('throws rather than truncating into a different approval', () => {
    expect(() => encodeCustomId('x'.repeat(120), 'APPROVED')).toThrow(/over the 100/);
  });

  it('ignores anything that is not one of our buttons', () => {
    expect(decodeCustomId('some-other-bot:approve:1')).toBeNull();
    expect(decodeCustomId('hl-approve:APPROVED')).toBeNull();
    expect(decodeCustomId('hl-approve:NOT_A_DECISION:1')).toBeNull();
    expect(decodeCustomId('hl-approve:APPROVED:')).toBeNull();
    expect(decodeCustomId('')).toBeNull();
  });
});

describe('authorisation', () => {
  const anyone = { userIds: [], roleIds: [] };

  it('allows anyone only when neither list is set', () => {
    expect(isAuthorised({ userId: 'u1', roleIds: [] }, anyone)).toBe(true);
  });

  it('allows a listed user', () => {
    expect(isAuthorised({ userId: 'u1', roleIds: [] }, { userIds: ['u1'], roleIds: [] })).toBe(true);
  });

  it('refuses an unlisted one', () => {
    expect(isAuthorised({ userId: 'u2', roleIds: [] }, { userIds: ['u1'], roleIds: [] })).toBe(
      false,
    );
  });

  it('allows any one matching role', () => {
    expect(
      isAuthorised({ userId: 'u9', roleIds: ['r2', 'r3'] }, { userIds: [], roleIds: ['r3'] }),
    ).toBe(true);
  });

  it('refuses when a role list is configured and none match', () => {
    // The important direction: a role that has been deleted must lock the gate
    // rather than open it.
    expect(isAuthorised({ userId: 'u9', roleIds: ['r1'] }, { userIds: [], roleIds: ['gone'] })).toBe(
      false,
    );
  });

  it('lets a listed user through even without a listed role', () => {
    expect(
      isAuthorised({ userId: 'u1', roleIds: [] }, { userIds: ['u1'], roleIds: ['r3'] }),
    ).toBe(true);
  });
});

describe('parseIdList', () => {
  it('reads a comma-separated list, tolerating spacing', () => {
    expect(parseIdList(' 123, 456 ,789 ')).toEqual(['123', '456', '789']);
  });

  it('treats empty and absent as no restriction', () => {
    expect(parseIdList('')).toEqual([]);
    expect(parseIdList(undefined)).toEqual([]);
    expect(parseIdList(' , , ')).toEqual([]);
  });
});

describe('reviewerRoleIds', () => {
  it('reads the raw interaction payload, where roles is an array of ids', () => {
    // The shape discord.js hands back when the guild is not cached — which is
    // every click before GUILD_CREATE has been processed, including the first
    // one after a worker restart. Reading only `roles.cache` found nothing
    // here and refused the reviewer as unauthorised.
    expect(reviewerRoleIds({ roles: ['r1', 'r2'] })).toEqual(['r1', 'r2']);
  });

  it('reads a resolved GuildMember, whose roles are a collection', () => {
    expect(reviewerRoleIds({ roles: { cache: new Map([['r1', {}], ['r2', {}]]) } })).toEqual([
      'r1',
      'r2',
    ]);
  });

  it('is no roles for a click with no member, rather than a failure', () => {
    // A DM. An empty allow-list still permits it and a populated one still
    // refuses it, which is the right answer both times.
    expect(reviewerRoleIds(null)).toEqual([]);
    expect(reviewerRoleIds(undefined)).toEqual([]);
    expect(reviewerRoleIds({})).toEqual([]);
  });

  it('ignores anything in the array that is not an id', () => {
    expect(reviewerRoleIds({ roles: ['r1', 42, null] })).toEqual(['r1']);
  });
});
