'use client';

import Link from 'next/link';
import clsx from 'clsx';
import { PLATFORMS, type PlatformTotals, type SocialPlatform } from '@homelab/shared';
import { Change, PlatformMark, compact } from '../performance/platform';

/**
 * The four platforms as one line each, sorted by what moved.
 *
 * Replaces a 2×2 grid of cards that was mostly zeros: a platform with nothing
 * this period is a fact worth one short line, not a card with four zeros in
 * it. Views lead because they are the number that changes; the rest sits
 * behind in a quieter weight. A platform not yet connected says so and links
 * to where that is done, instead of pretending to be a channel with no
 * audience.
 */
export function PlatformStrip({ platforms, connected }: { platforms: PlatformTotals[]; connected: Set<string> }) {
  const rows = [...platforms].sort((a, b) => {
    const ac = connected.has(a.platform) ? 1 : 0;
    const bc = connected.has(b.platform) ? 1 : 0;
    return bc - ac || b.views - a.views;
  });

  return (
    <ul className="divide-y divide-line rounded-2xl border border-line-bright/50 bg-panel" aria-label="Platforms, last 28 days">
      {rows.map((row) => {
        const isConnected = connected.has(row.platform);
        const quiet = isConnected && row.views === 0 && row.posts === 0;
        return (
          <li key={row.platform} className={clsx('flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5', !isConnected && 'opacity-60')}>
            <PlatformMark platform={row.platform as SocialPlatform} className="size-4 shrink-0" />
            <span className="w-20 shrink-0 text-sm text-text">{PLATFORMS[row.platform].label}</span>

            {!isConnected ? (
              <Link href="/settings?tab=integrations" className="text-xs text-text-faint hover:text-signal">
                not connected — connect it
              </Link>
            ) : quiet ? (
              <span className="text-xs text-text-faint">nothing this month</span>
            ) : (
              <>
                <span className="text-sm text-text">{compact(row.views)}</span>
                <span className="text-xs text-text-faint">{PLATFORMS[row.platform].viewsLabel.toLowerCase()}</span>
                <Change current={row.views} previous={row.previous.views} />
                <span className="basis-full text-xs text-text-faint md:ml-auto md:basis-auto md:whitespace-nowrap">
                  {row.posts} {row.posts === 1 ? 'post' : 'posts'} · {compact(row.likes)} likes · {compact(row.comments)} comments
                </span>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}
