import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CHANNEL_LOST_BAN_PREFIX } from '@homelab/shared';
import { createChannelStandingWatch } from './channel-standing.js';

const page = (name: string) =>
  readFileSync(new URL(`../../../packages/shared/fixtures/youtube-channel/${name}.html`, import.meta.url));

interface Row {
  id: string;
  name: string;
  type: string;
  metadata: Record<string, unknown> | null;
  bannedAt: Date | null;
  banReason: string | null;
  banClearedAt: Date | null;
}

function fakePrisma(rows: Row[]) {
  return {
    credential: {
      findMany: vi.fn(async () => rows.map((row) => ({ ...row }))),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        Object.assign(rows.find((row) => row.id === where.id)!, data);
      }),
    },
  };
}

const row = (id: string, channelId: string, extra: Partial<Row> = {}): Row => ({
  id,
  name: `YouTube · ${id}`,
  type: 'youtube-studio',
  metadata: { channelId, gatewayAccount: 'p1' },
  bannedAt: null,
  banReason: null,
  banClearedAt: null,
  ...extra,
});

const T = 'UCdemochannel04xxxxxxxxx';
const L = 'UCdemochannel01xxxxxxxxx';

function http(pages: Record<string, Buffer | Error>) {
  return {
    request: vi.fn(async (url: string) => {
      const found = pages[url.split('/').pop()!];
      if (found instanceof Error) throw found;
      return { status: 200, statusText: 'OK', headers: {}, url, redirects: [], durationMs: 1, body: found };
    }),
  };
}

describe('channel standing watch', () => {
  it('benches and alerts on a terminated channel, and records a live one quietly', async () => {
    const rows = [row('vista', T), row('crystal', L)];
    const notifier = { channelStanding: vi.fn(async () => undefined) };
    const watch = createChannelStandingWatch({
      prisma: fakePrisma(rows) as never,
      http: http({ [T]: page('terminated'), [L]: page('live') }),
      notifier,
    });
    const now = new Date('2026-11-06T00:00:00Z');
    expect(await watch.tick(now)).toBe(1);

    expect(rows[0]!.bannedAt).toEqual(now);
    expect(rows[0]!.banReason).toMatch(new RegExp(`^${CHANNEL_LOST_BAN_PREFIX}: This account has been terminated`));
    expect(rows[0]!.metadata).toMatchObject({ channelId: T, standing: { state: 'terminated' } });
    expect(rows[1]!.bannedAt).toBeNull();
    expect(rows[1]!.metadata).toMatchObject({ standing: { state: 'live' } });
    expect(notifier.channelStanding).toHaveBeenCalledTimes(1);
    expect(notifier.channelStanding).toHaveBeenCalledWith(expect.objectContaining({ credentialId: 'vista', state: 'terminated' }));
  });

  it('gates on the last attempt, and an unreadable page changes nothing', async () => {
    const rows = [row('vista', T)];
    const client = http({ [T]: new Error('socket hang up') });
    const notifier = { channelStanding: vi.fn(async () => undefined) };
    const watch = createChannelStandingWatch({ prisma: fakePrisma(rows) as never, http: client, notifier, everyMs: 60_000 });
    const now = new Date('2026-11-06T00:00:00Z');
    await watch.tick(now);
    expect(rows[0]!.metadata).toMatchObject({ standing: { state: 'unknown', checkedAt: now.toISOString() } });
    expect(rows[0]!.bannedAt).toBeNull();
    await watch.tick(new Date(now.getTime() + 30_000));
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(notifier.channelStanding).not.toHaveBeenCalled();
  });

  it('clears only its own bench when a channel comes back, and leaves the operator\'s alone', async () => {
    const terminated = { state: 'terminated', message: 'x', checkedAt: '2026-11-01T00:00:00.000Z', since: '2026-11-01T00:00:00.000Z' };
    const rows = [
      row('appealed', L, { metadata: { channelId: L, standing: terminated }, bannedAt: new Date(0), banReason: `${CHANNEL_LOST_BAN_PREFIX}: x` }),
      row('guarded', T.replace('n', 'm'), { bannedAt: new Date(0), banReason: '3 flagged posts in 14 days' }),
    ];
    const notifier = { channelStanding: vi.fn(async () => undefined) };
    const watch = createChannelStandingWatch({
      prisma: fakePrisma(rows) as never,
      http: http({ [L]: page('live'), [T.replace('n', 'm')]: page('live') }),
      notifier,
    });
    const now = new Date('2026-11-06T00:00:00Z');
    await watch.tick(now);
    expect(rows[0]!.banClearedAt).toEqual(now);
    expect(rows[1]!.banClearedAt).toBeNull();
    expect(notifier.channelStanding).toHaveBeenCalledWith(expect.objectContaining({ credentialId: 'appealed', state: 'live' }));
  });

  it('benches a channel YouTube says does not exist', async () => {
    const rows = [row('deleted', T)];
    const watch = createChannelStandingWatch({
      prisma: fakePrisma(rows) as never,
      http: http({ [T]: page('missing') }),
      notifier: { channelStanding: vi.fn(async () => undefined) },
    });
    await watch.tick(new Date('2026-11-06T00:00:00Z'));
    expect(rows[0]!.banReason).toBe(`${CHANNEL_LOST_BAN_PREFIX}: This channel does not exist.`);
  });
});
