import type { PrismaClient } from '@homelab/db';
import {
  nextStanding,
  readYoutubeChannelPage,
  standingOf,
  CHANNEL_LOST_BAN_PREFIX,
  youtubeChannelPageUrl,
  type ChannelPageReading,
} from '@homelab/shared';
import type { HttpClient } from '@homelab/tool-sdk';
import type { FailureNotifier } from './failure-notifier.js';

/**
 * Reads every YouTube channel's public page and records whether YouTube still
 * has it (`Credential.metadata.standing`), benching a terminated or vanished
 * channel so nothing more is admitted to post to it.
 *
 * Why it exists: eight channels were terminated on 2026-11-05 under "Spam,
 * deceptive practices and scams", Google signed their accounts out, and the
 * lab called each one "signed out — sign in again" — the post-level policy
 * guard never saw it, because the posts themselves still read LIVE.
 *
 * The public page needs no session and no gateway, so it runs here, through
 * the guarded client. A check gates on its last *attempt* (`checkedAt`); a
 * page it could not read changes nothing (`nextStanding`). A terminated
 * channel's bench reason starts with `CHANNEL_LOST_BAN_PREFIX`, which is how a
 * later reading of the channel back (an appeal accepted) knows the bench is
 * its own to clear; a bench the operator or the policy guard set is left.
 */
const CHANNEL_TYPES = ['youtube-studio', 'google-youtube'];
const EVERY_MS = 6 * 60 * 60 * 1000;
/** Channels read per tick, so a lab of many is a few requests a minute, never a burst. */
const PER_TICK = 4;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

export interface ChannelStandingDeps {
  prisma: PrismaClient;
  http: HttpClient;
  notifier: Pick<FailureNotifier, 'channelStanding'>;
  everyMs?: number;
}

export interface ChannelStandingWatch {
  /** Reads the channels that are due; returns how many changed standing. */
  tick(now?: Date): Promise<number>;
}

export function createChannelStandingWatch({ prisma, http, notifier, everyMs = EVERY_MS }: ChannelStandingDeps): ChannelStandingWatch {
  async function read(channelId: string): Promise<ChannelPageReading> {
    try {
      const response = await http.request(youtubeChannelPageUrl(channelId), {
        headers: { 'user-agent': USER_AGENT, 'accept-language': 'en-US,en;q=0.9', cookie: 'CONSENT=YES+1; SOCS=CAI' },
        timeoutMs: 30_000,
        maxResponseBytes: 8 * 1024 * 1024,
      });
      if (response.status !== 200 || !response.body) return { state: 'unknown', title: null, message: null };
      return readYoutubeChannelPage(response.body.toString('utf8'));
    } catch {
      return { state: 'unknown', title: null, message: null };
    }
  }

  return {
    async tick(now = new Date()) {
      const rows = await prisma.credential.findMany({
        where: { type: { in: CHANNEL_TYPES } },
        select: { id: true, name: true, metadata: true, bannedAt: true, banReason: true, banClearedAt: true },
      });
      const due = rows
        .map((row) => ({ row, channelId: channelIdOf(row.metadata), previous: standingOf(row.metadata) }))
        .filter((entry): entry is typeof entry & { channelId: string } => entry.channelId !== null)
        .filter(({ previous }) => !previous || now.getTime() - Date.parse(previous.checkedAt) >= everyMs)
        .sort((a, b) => (a.previous ? Date.parse(a.previous.checkedAt) : 0) - (b.previous ? Date.parse(b.previous.checkedAt) : 0))
        .slice(0, PER_TICK);

      let changed = 0;
      for (const { row, channelId, previous } of due) {
        const reading = await read(channelId);
        const next = nextStanding(previous, reading, now);
        const metadata = { ...((row.metadata as Record<string, unknown> | null) ?? {}), standing: next.standing };
        const benched = row.bannedAt !== null && row.banClearedAt === null;
        const lost = next.standing.state === 'terminated' || next.standing.state === 'gone';
        const ours = benched && (row.banReason ?? '').startsWith(CHANNEL_LOST_BAN_PREFIX);
        await prisma.credential.update({
          where: { id: row.id },
          data: {
            metadata,
            ...(lost && !benched
              ? {
                  bannedAt: now,
                  banReason: `${CHANNEL_LOST_BAN_PREFIX}: ${next.standing.message ?? next.standing.state}`.slice(0, 300),
                  banClearedAt: null,
                }
              : {}),
            ...(next.standing.state === 'live' && ours ? { banClearedAt: now } : {}),
          },
        });
        if (!next.changed) continue;
        // A first reading of a live channel is not news; every other change is.
        if (!previous && next.standing.state === 'live') continue;
        changed += 1;
        await notifier
          .channelStanding({
            credentialId: row.id,
            accountLabel: row.name,
            state: next.standing.state as 'live' | 'terminated' | 'gone',
            message: next.standing.message,
            url: youtubeChannelPageUrl(channelId),
          })
          .catch(() => undefined);
      }
      return changed;
    },
  };
}

function channelIdOf(metadata: unknown): string | null {
  const id = (metadata as { channelId?: unknown } | null)?.channelId;
  return typeof id === 'string' && /^UC[\w-]{22}$/.test(id) ? id : null;
}
