'use client';

import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { ExternalLink, Folder, FolderOpen } from 'lucide-react';
import { api } from '@/lib/api';
import { formatBytes } from '@/lib/format';
import { BrandMark } from '@/components/brand/brand-mark';

/**
 * The Google Drive account behind the archive tier, drawn the way Drive draws
 * itself: the mark, the account, a storage bar, then the folder and what it
 * holds. Hidden entirely while no Drive credential exists — the storage panel
 * above already says the archive tier is optional.
 *
 * What it can show is bounded by the credential's scope (`drive.file`): the
 * account's quota and the one folder the lab created. Never the operator's
 * other folders — the card says so rather than looking incomplete.
 *
 * The bar's fill is Drive's own blue: a brand colour is the documented
 * exception to the theme rule (`docs/appearance.md`), and this card is
 * deliberately the vendor's. Everything else is a token.
 */
export function DriveStatus() {
  const drive = useQuery({ queryKey: ['overview', 'drive'], queryFn: api.overview.drive, refetchInterval: 5 * 60_000 });
  const data = drive.data;
  if (!data || !data.configured) return null;

  const quota = data.account?.quota ?? null;
  const percent = quota && quota.total ? Math.min(100, (quota.used / quota.total) * 100) : null;

  return (
    <section className="panel" aria-label="Google Drive">
      <div className="flex items-center gap-3 border-b border-line px-4 py-2.5">
        <BrandMark id="google-drive" className="size-5" />
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-sm font-medium text-text">Google Drive</h2>
          <p className="truncate text-[11px] text-text-faint">
            {data.account?.email ?? data.credentialName ?? ''}
            {!data.connected ? ' · not connected' : ''}
          </p>
        </div>
        {data.folder.url ? (
          <a
            href={data.folder.url}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1 rounded-lg border border-line-bright/50 bg-ink px-2 py-1 text-[11px] text-text hover:border-signal"
          >
            <ExternalLink className="size-3" />
            Open in Drive
          </a>
        ) : null}
      </div>

      <div className="px-4 py-3">
        {quota ? (
          <>
            <div className="flex items-baseline justify-between text-[11px]">
              <span className="text-text-dim">Storage</span>
              <span className="text-text">
                {formatBytes(quota.used)}
                {quota.total !== null ? <span className="text-text-faint"> of {formatBytes(quota.total)}</span> : <span className="text-text-faint"> · unlimited</span>}
              </span>
            </div>
            <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-panel-raised" role="img" aria-label="Drive storage used">
              <span
                className={clsx('block h-full rounded-full', percent !== null && percent >= 90 ? 'bg-state-failed' : '')}
                style={{ width: `${percent ?? 100}%`, ...(percent !== null && percent < 90 ? { backgroundColor: '#2684FC' } : {}) }}
              />
            </div>
            <p className="mt-1 text-[10px] text-text-faint">
              {formatBytes(quota.inDrive)} in Drive · {formatBytes(quota.inTrash)} in the bin
              {percent !== null ? ` · ${Math.round(percent)}% used` : ''}
            </p>
          </>
        ) : (
          <p className="text-xs text-text-faint">{data.notice ?? 'Reading the quota…'}</p>
        )}

        <ul className="mt-3 border-t border-line pt-3">
          <li className="flex items-center gap-2 text-xs">
            <FolderOpen className="size-4 shrink-0" style={{ color: '#2684FC' }} aria-hidden />
            <span className="min-w-0 flex-1 truncate text-text">{data.folder.name}</span>
            <span className="text-[11px] text-text-dim">{formatBytes(data.folder.bytes)}</span>
            <span className="text-[11px] text-text-faint">
              {data.folder.count} file{data.folder.count === 1 ? '' : 's'}
            </span>
          </li>
          {data.folder.groups.map((group) => (
            <li key={group.name} className="ml-6 mt-1 flex items-center gap-2 text-xs">
              <Folder className="size-3.5 shrink-0 text-text-faint" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-text-dim">{group.name}/</span>
              <span className="text-[11px] text-text-dim">{formatBytes(group.bytes)}</span>
              <span className="text-[11px] text-text-faint">
                {group.count} file{group.count === 1 ? '' : 's'}
              </span>
            </li>
          ))}
          {data.folder.count === 0 ? (
            <li className="ml-6 mt-1 text-[11px] text-text-faint">Nothing archived yet — kept and published files move here after the storage setting's number of days.</li>
          ) : null}
        </ul>
        <p className="mt-2 text-[10px] text-text-faint">
          The lab&apos;s access is limited to this folder and the account&apos;s quota; your other Drive folders are not visible to it.
        </p>
      </div>
    </section>
  );
}
