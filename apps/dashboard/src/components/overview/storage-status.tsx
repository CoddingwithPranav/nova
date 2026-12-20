'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import type { StorageTier } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatBytes } from '@/lib/format';

/**
 * What the lab is holding, and where.
 *
 * One stacked bar rather than a donut: these are parts of a single total, read
 * left to right, and a bar puts the live store next to the archive at the same
 * scale. Under it, one meter per real disk — because "the lab holds 40 GB" and
 * "the disk is 94% full" are different worries and only the second wakes
 * somebody up.
 *
 * Colours are theme tokens throughout. A literal — including an arbitrary
 * `bg-[#4a9]`, which bakes the value into the class name — opts out of all ten
 * themes (`docs/appearance.md`).
 */

/** Distinct, in order of appearance. A fourth tier falls back to the faint one. */
const TIER_COLOR = ['bg-signal', 'bg-state-completed', 'bg-state-waiting'];
const BIN_COLOR = 'bg-text-faint';

export function StorageStatus() {
  const storage = useQuery({
    queryKey: ['overview', 'storage'],
    queryFn: api.overview.storage,
    // The figure moves when a run finishes, not second to second.
    refetchInterval: 60_000,
  });

  const data = storage.data;
  if (!data) return null;

  const segments = [
    ...data.tiers.map((tier, index) => ({
      key: tier.backend,
      label: tier.label,
      bytes: tier.bytes,
      count: tier.count,
      color: TIER_COLOR[index] ?? BIN_COLOR,
      archive: tier.archive,
    })),
    ...(data.bin.bytes > 0
      ? [{ key: 'bin', label: 'Bin', bytes: data.bin.bytes, count: data.bin.count, color: BIN_COLOR, archive: false }]
      : []),
  ];

  // The Bin's bytes are already inside a tier's total — a file in the Bin is
  // still sitting in the live store — so the bar is scaled by the tiers alone
  // and the Bin is shown beside them as what would free itself.
  const total = data.total.bytes;

  return (
    <section className="panel" aria-label="Storage">
      <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
        <h2 className="font-display text-sm font-medium text-text">
          Storage <span className="ml-1 text-xs font-normal text-text-dim">{formatBytes(total)}</span>
        </h2>
        <Link href="/settings" className="eyebrow hover:text-signal">
          Manage
        </Link>
      </div>

      <div className="px-4 py-3">
        {total === 0 ? (
          <p className="text-xs text-text-faint">No files stored yet.</p>
        ) : (
          <>
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-panel-raised" role="img" aria-label="Files by storage tier">
              {data.tiers.map((tier, index) => (
                <span
                  key={tier.backend}
                  className={clsx('h-full', TIER_COLOR[index] ?? BIN_COLOR)}
                  style={{ width: `${(tier.bytes / total) * 100}%` }}
                  title={`${tier.label}: ${formatBytes(tier.bytes)}`}
                />
              ))}
            </div>

            <ul className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1">
              {segments.map((segment) => (
                <li key={segment.key} className="flex items-center gap-1.5 text-[11px]">
                  <span className={clsx('size-2 rounded-sm', segment.color)} aria-hidden />
                  <span className="text-text-dim">{segment.label}</span>
                  <span className="text-text">{formatBytes(segment.bytes)}</span>
                  <span className="text-text-faint">
                    {segment.count} file{segment.count === 1 ? '' : 's'}
                    {segment.key === 'bin' ? ', frees itself' : ''}
                  </span>
                </li>
              ))}
            </ul>

            <ArchiveNote archive={data.archive} tiers={data.tiers} />
          </>
        )}

        {data.disks.length > 0 && (
          <ul className="mt-3 space-y-1.5 border-t border-line pt-3">
            {data.disks.map((disk) => (
              <li key={disk.mount} className="flex items-center gap-2 text-[11px]">
                <span className="w-24 shrink-0 truncate text-text-dim" title={disk.mount}>
                  {disk.mount}
                </span>
                <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-panel-raised">
                  <span
                    className={clsx(
                      'block h-full',
                      // Past 90% the disk is the story, so it stops being
                      // decorative and starts reading as a warning.
                      disk.usedPercent >= 90 ? 'bg-state-failed' : disk.usedPercent >= 75 ? 'bg-state-waiting' : 'bg-text-faint',
                    )}
                    style={{ width: `${disk.usedPercent}%` }}
                  />
                </span>
                <span className="shrink-0 text-text-dim">
                  {formatBytes(disk.usedBytes)} / {formatBytes(disk.totalBytes)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

/** Where cold files go, or that nowhere is set up yet. */
function ArchiveNote({
  archive,
  tiers,
}: {
  archive: { connected: boolean; credentialName: string | null; afterDays: number } | null;
  tiers: StorageTier[];
}) {
  if (archive?.connected) {
    // Only worth saying once something has actually moved; before that the
    // setting is visible on the Storage page and repeating it here is noise.
    const moved = tiers.find((tier) => tier.archive);
    return (
      <p className="mt-2 text-[11px] text-text-faint">
        Kept and published files move to {archive.credentialName} after {archive.afterDays} day
        {archive.afterDays === 1 ? '' : 's'}
        {moved ? `; ${moved.count} there now` : ' — nothing moved yet'}.
      </p>
    );
  }

  return (
    <p className="mt-2 text-[11px] text-text-faint">
      No archive connected, so everything stays in the live store.{' '}
      <Link href="/settings" className="text-signal hover:underline">
        Connect Google Drive
      </Link>{' '}
      to move finished files off it.
    </p>
  );
}
