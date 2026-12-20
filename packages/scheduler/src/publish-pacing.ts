import {
  DEFAULT_LAB_SETTINGS,
  effectivePacing,
  publishingOrder,
  type PlatformSettings,
  type PublishingSettings,
  type SocialPlatform,
} from '@homelab/shared';

const DAY_MS = 24 * 60 * 60_000;

/**
 * How often one social account may post, across every run.
 *
 * A node's `startDelayMinutes` spaces the publishers of *one* run. It cannot
 * see a second run approved a minute later, and five approvals in a row were
 * five posts to the same account in the same minute — the burst pattern that
 * got a Meta app restricted on 2026-09-13. So the pacing is decided here, at
 * admission, where every run's publishers are seen together (ADR 0026).
 *
 * Pure: the history comes from the caller, which reads it from the database.
 */
export interface PublishPacing {
  /** Minimum time between two posts on one account. 0 disables the gap. */
  minGapMs: number;
  /** Most posts one account may make inside `windowMs`. 0 disables the cap. */
  maxPerWindow: number;
  windowMs: number;
}

/** The default pacing — every account without an override — from Settings → Publishing. */
export function pacingFrom(settings: Pick<PublishingSettings, 'minGapMinutes' | 'maxPerDay'>): PublishPacing {
  return {
    minGapMs: settings.minGapMinutes * 60_000,
    maxPerWindow: settings.maxPerDay,
    windowMs: DAY_MS,
  };
}

export const DEFAULT_PUBLISH_PACING: PublishPacing = pacingFrom(DEFAULT_LAB_SETTINGS.publishing);

/**
 * The pacing for every account: the defaults, and the accounts the operator
 * set on their own. The window is the same for all — a rolling day — so one
 * history read serves every account.
 */
export interface PublishPacingPolicy {
  fallback: PublishPacing;
  accounts: ReadonlyMap<string, PublishPacing>;
  /** Minimum time between any two posts in the lab, whatever the account. 0 disables it. */
  labGapMs: number;
  /** The order one run's publishers post in — every platform, first to last. */
  order: readonly SocialPlatform[];
  /** Which platforms and channels are switched on. An absent entry is on. */
  switches: PlatformSettings;
}

export function pacingPolicyFrom(
  settings: Omit<PublishingSettings, 'order'> & { order?: readonly SocialPlatform[] },
  /** Defaults to everything on, so a caller that does not pace by switch is unchanged. */
  switches: PlatformSettings = { enabled: {}, accounts: {} },
): PublishPacingPolicy {
  const accounts = new Map<string, PublishPacing>();
  const full: PublishingSettings = { ...settings, order: publishingOrder(settings.order ?? []) };
  for (const account of Object.keys(settings.accounts)) {
    accounts.set(account, pacingFrom(effectivePacing(full, account)));
  }
  return { fallback: pacingFrom(settings), accounts, labGapMs: settings.labGapMinutes * 60_000, order: full.order, switches };
}

/** The earliest moment anything in the lab may post, given the newest post anywhere; null when it may post now. */
export function nextLabSlot(lastAnywhere: Date | null, now: Date, policy: PublishPacingPolicy): Date | null {
  if (!lastAnywhere || policy.labGapMs <= 0) return null;
  const earliest = lastAnywhere.getTime() + policy.labGapMs;
  return earliest > now.getTime() ? new Date(earliest) : null;
}

export const DEFAULT_PUBLISH_POLICY: PublishPacingPolicy = pacingPolicyFrom(DEFAULT_LAB_SETTINGS.publishing);

/** The limits one account posts under. */
export function pacingFor(policy: PublishPacingPolicy, account: string): PublishPacing {
  return policy.accounts.get(account) ?? policy.fallback;
}

/**
 * The earliest moment the account may post again, or null when it may post now.
 *
 * `history` is when the account's recent posts went out (or started going
 * out — an upload still in flight counts). The later of the two limits wins:
 * the gap after the newest post, and the moment the oldest post in a full
 * window ages out of it.
 */
export function nextPublishSlot(history: readonly Date[], now: Date, pacing: PublishPacing): Date | null {
  const gap = nextGapSlot(history, now, pacing);
  const cap = capResetsAt(history, now, pacing);
  if (!gap) return cap;
  if (!cap) return gap;
  return gap > cap ? gap : cap;
}

/** When the per-account gap after the newest post has passed; null when it already has. */
export function nextGapSlot(history: readonly Date[], now: Date, pacing: PublishPacing): Date | null {
  const recent = inWindow(history, now, pacing);
  if (recent.length === 0 || pacing.minGapMs <= 0) return null;
  const earliest = recent[recent.length - 1]! + pacing.minGapMs;
  return earliest > now.getTime() ? new Date(earliest) : null;
}

/**
 * When an account at its daily cap has room again — the moment the post that
 * must age out does — or null when it is under the cap.
 *
 * Separate from the gap because the two are handled differently: a gap is
 * minutes and is waited out, while a full day is skipped for this run and
 * said so (ADR 0026, amended 2026-09-15).
 */
export function capResetsAt(history: readonly Date[], now: Date, pacing: PublishPacing): Date | null {
  const recent = inWindow(history, now, pacing);
  if (pacing.maxPerWindow <= 0 || recent.length < pacing.maxPerWindow) return null;
  // The post that must age out for there to be room again: with a cap of 2
  // and three in the window, the second-newest's slot is not enough.
  const blocking = recent[recent.length - pacing.maxPerWindow]!;
  const at = blocking + pacing.windowMs;
  return at > now.getTime() ? new Date(at) : null;
}

/** How many posts the account has made inside the window. */
export function postsInWindow(history: readonly Date[], now: Date, pacing: PublishPacing): number {
  return inWindow(history, now, pacing).length;
}

function inWindow(history: readonly Date[], now: Date, pacing: PublishPacing): number[] {
  const windowStart = now.getTime() - pacing.windowMs;
  return history
    .map((at) => at.getTime())
    .filter((at) => at > windowStart)
    .sort((a, b) => a - b);
}
