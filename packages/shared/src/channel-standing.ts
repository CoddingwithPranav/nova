import { z } from 'zod';

/**
 * Whether a YouTube channel still exists, read off its public page.
 *
 * A terminated channel never said so anywhere the lab looked: Google signs
 * the owning account out, so every stats read and upload failed "signed out",
 * and eight channels went on reading as a sign-in problem for a day
 * (2026-11-05). The public page says it plainly and needs no session — the
 * page's own `ytInitialData` carries an ERROR alert ("This account has been
 * terminated for violating YouTube or Google's Terms of Service.") where a
 * live channel carries its `channelMetadataRenderer`.
 *
 * - `live` — the channel's metadata is on the page.
 * - `terminated` — YouTube removed it; the owner may not use or create any
 *   other channel (its circumvention rule), so a bench is the only answer.
 * - `gone` — "This channel does not exist.": deleted, or never was.
 * - `unknown` — a page this could not read (a consent wall, a redesign).
 *   Never a verdict: a check that learnt nothing changes nothing.
 */
export const CHANNEL_STANDINGS = ['live', 'terminated', 'gone', 'unknown'] as const;
export type ChannelStandingState = (typeof CHANNEL_STANDINGS)[number];

export interface ChannelPageReading {
  state: ChannelStandingState;
  /** The channel's own title, when live. */
  title: string | null;
  /** YouTube's words, when it showed an alert. */
  message: string | null;
}

/** What a credential's `metadata.standing` holds. */
export const channelStandingSchema = z.object({
  state: z.enum(CHANNEL_STANDINGS),
  message: z.string().nullable(),
  /** The last attempt, whatever it learnt — what the check gates on. */
  checkedAt: z.iso.datetime(),
  /** When `state` last changed to what it is now. */
  since: z.iso.datetime(),
});
export type ChannelStanding = z.infer<typeof channelStandingSchema>;

const INITIAL_DATA = /var ytInitialData = (\{.*?\});<\/script>/s;

export function readYoutubeChannelPage(html: string): ChannelPageReading {
  const match = INITIAL_DATA.exec(html);
  if (!match) return { state: 'unknown', title: null, message: null };
  let data: unknown;
  try {
    data = JSON.parse(match[1]!);
  } catch {
    return { state: 'unknown', title: null, message: null };
  }
  const root = data as { alerts?: unknown[]; metadata?: { channelMetadataRenderer?: { title?: unknown } } };
  const alerts = (root.alerts ?? []).map(alertText).filter((text): text is string => Boolean(text));
  const title = root.metadata?.channelMetadataRenderer?.title;
  if (typeof title === 'string' && title) return { state: 'live', title, message: alerts[0] ?? null };
  const message = alerts[0] ?? null;
  if (message && /terminated|suspended/i.test(message)) return { state: 'terminated', title: null, message };
  if (message && /does not exist|isn.t available|not available/i.test(message)) return { state: 'gone', title: null, message };
  return { state: 'unknown', title: null, message };
}

function alertText(alert: unknown): string | null {
  const renderer = (alert as { alertRenderer?: { text?: Text }; alertWithButtonRenderer?: { text?: Text } }) ?? {};
  const text = renderer.alertRenderer?.text ?? renderer.alertWithButtonRenderer?.text;
  if (!text) return null;
  return text.simpleText ?? text.runs?.map((run) => run.text ?? '').join('') ?? null;
}

interface Text {
  simpleText?: string;
  runs?: { text?: string }[];
}

/** The public page a standing is read from. */
export function youtubeChannelPageUrl(channelId: string): string {
  return `https://www.youtube.com/channel/${encodeURIComponent(channelId)}`;
}

/**
 * The next standing for a credential, from the last one and a new reading.
 * An `unknown` reading keeps the last verdict (and its `since`) and only
 * moves `checkedAt`; `changed` is true only for a real transition.
 */
export function nextStanding(
  previous: ChannelStanding | null,
  reading: ChannelPageReading,
  now: Date,
): { standing: ChannelStanding; changed: boolean } {
  const at = now.toISOString();
  if (reading.state === 'unknown' && previous) return { standing: { ...previous, checkedAt: at }, changed: false };
  const changed = previous?.state !== reading.state;
  return {
    standing: {
      state: reading.state,
      message: reading.message,
      checkedAt: at,
      since: changed || !previous ? at : previous.since,
    },
    changed: changed && reading.state !== 'unknown',
  };
}

/** `metadata.standing`, or null when absent or malformed. */
export function standingOf(metadata: unknown): ChannelStanding | null {
  const raw = (metadata as { standing?: unknown } | null | undefined)?.standing;
  const parsed = channelStandingSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The bench reason for a terminated or vanished channel — the prefix is how the sweep knows it set it. */
export const CHANNEL_LOST_BAN_PREFIX = 'Removed from YouTube';
