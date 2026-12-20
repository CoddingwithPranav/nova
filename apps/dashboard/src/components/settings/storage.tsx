'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import {
  STORAGE_CLEANUP_CATEGORIES,
  type LabSettings,
  type StorageCleanupCategory,
  type StorageCleanupPreview,
} from '@homelab/shared';
import Link from 'next/link';
import type { CredentialDto } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatBytes } from '@/lib/format';
import { useToast } from '../ui/toast';
import { useConfirm } from '../ui/confirm';

/**
 * Settings → Storage: what the lab keeps, and the button that reclaims what
 * nothing wants.
 *
 * Preview, then purge. The number the operator came for is the bytes — "this
 * frees 3.2 GB" — and it is shown before anything is deleted, per category,
 * so a surprising figure can be unticked rather than regretted. Same two-step
 * as the jobs and logs purges, for the same reason: nobody has seen the rows.
 */

const CATEGORIES: Record<StorageCleanupCategory, { title: string; detail: string; risk: 'none' | 'low' }> = {
  orphanedObjects: {
    title: 'Orphaned objects',
    detail: 'Bytes in the store that no record points at. Invisible on the Files page and unreachable by any other delete. Pure waste.',
    risk: 'none',
  },
  expiredBin: {
    title: 'Expired Bin items',
    detail: 'Files of a failed or cancelled run, or a node test, whose one-day clock has run out. The sweeper would take them within ten minutes anyway.',
    risk: 'none',
  },
  staleIntermediates: {
    title: 'Intermediates of completed runs',
    detail: 'Scene clips, frames and unmixed tracks of a run that finished, when only the final reached its review or publisher. What "Delete intermediate files" below does, applied now.',
    risk: 'none',
  },
  unreferenced: {
    title: 'Unreferenced files',
    detail: 'A finished file whose job was cleared from history and that no post, approval, final or Keep names. Usually the largest category, and the one worth a glance at the count.',
    risk: 'low',
  },
};

export function StoragePanel() {
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();

  const settings = useQuery({ queryKey: ['lab-settings'], queryFn: () => api.settings.lab.get() });
  const [draft, setDraft] = useState<LabSettings | null>(null);
  useEffect(() => {
    if (settings.data && !draft) setDraft(settings.data);
  }, [settings.data, draft]);

  const [selected, setSelected] = useState<Set<StorageCleanupCategory>>(
    () => new Set<StorageCleanupCategory>(['orphanedObjects', 'expiredBin', 'staleIntermediates']),
  );
  const [olderThanHours, setOlderThanHours] = useState(24);
  const [preview, setPreview] = useState<StorageCleanupPreview | null>(null);

  const input = () => ({
    categories: [...selected],
    unreferencedOlderThanHours: olderThanHours,
    limit: 5000,
  });

  const previewCleanup = useMutation({
    mutationFn: () => api.artifacts.cleanupPreview(input()),
    onSuccess: setPreview,
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not preview.'),
  });

  const runCleanup = useMutation({
    mutationFn: () => api.artifacts.cleanup(input()),
    onSuccess: (result) => {
      toast[result.failed > 0 ? 'error' : 'success'](
        `Freed ${formatBytes(result.freedBytes)} — ${result.deleted} removed${result.failed > 0 ? `, ${result.failed} could not be` : ''}${result.hasMore ? '. More remains; run it again.' : '.'}`,
      );
      setPreview(null);
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] });
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Cleanup failed.'),
  });

  const saveSettings = useMutation({
    mutationFn: (next: LabSettings) => api.settings.lab.update(next),
    onSuccess: (saved) => {
      queryClient.setQueryData(['lab-settings'], saved);
      setDraft(saved);
      toast.success('Saved.');
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not save.'),
  });

  const toggle = (category: StorageCleanupCategory) => {
    const next = new Set(selected);
    if (next.has(category)) next.delete(category);
    else next.add(category);
    setSelected(next);
    // A changed selection is a different question; the old answer is stale.
    setPreview(null);
  };

  const purge = async () => {
    if (!preview || preview.totalCount === 0) return;
    const ok = await confirm({
      title: `Free ${formatBytes(preview.totalBytes)}?`,
      danger: true,
      confirmLabel: 'Delete',
      body: (
        <span className="block">
          {preview.totalCount} file{preview.totalCount === 1 ? '' : 's'} across the ticked categories. Kept files, the
          final of a live post, uploads and anything under a running run are never included. This cannot be undone.
        </span>
      ),
    });
    if (ok) runCleanup.mutate();
  };

  const settingsChanged = draft && JSON.stringify(draft.storage) !== JSON.stringify(settings.data?.storage);

  return (
    <div className="space-y-4">
      <section className="panel p-4">
        <h2 className="font-display text-[15px] font-semibold text-text">Clean up</h2>
        <p className="mt-1 text-xs text-text-dim">
          Reclaim the space nothing wants. Tick what to look for, preview to see how much it is, then delete. Anything
          you pressed Keep on, the final of a post that is live, and every upload are never touched.
        </p>

        <div className="mt-3 space-y-2">
          {STORAGE_CLEANUP_CATEGORIES.map((category) => {
            const meta = CATEGORIES[category];
            const found = preview?.categories[category];
            return (
              <label key={category} className="flex cursor-pointer items-start gap-2 rounded-2xl border border-line-bright/50 p-3">
                <input
                  type="checkbox"
                  checked={selected.has(category)}
                  onChange={() => toggle(category)}
                  className="mt-0.5 size-3.5 cursor-pointer accent-signal"
                />
                <span className="min-w-0 flex-1 text-xs">
                  <span className="flex items-center gap-2">
                    <span className="text-text">{meta.title}</span>
                    {meta.risk === 'low' ? (
                      <span className="rounded-lg border border-state-waiting/40 px-1 text-[10px] text-state-waiting">check the count</span>
                    ) : null}
                    {found ? (
                      <span className="ml-auto text-[11px] text-text-dim">
                        {found.count} · {formatBytes(found.bytes)}
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-text-faint">{meta.detail}</span>
                  {category === 'unreferenced' && selected.has(category) ? (
                    <span className="mt-2 flex items-center gap-2 text-text-dim">
                      only if older than
                      <input
                        type="number"
                        min={1}
                        max={24 * 90}
                        value={olderThanHours}
                        onChange={(event) => {
                          setOlderThanHours(Math.max(1, Math.min(24 * 90, Math.round(Number(event.target.value) || 24))));
                          setPreview(null);
                        }}
                        className="w-20 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
                      />
                      hours
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={selected.size === 0 || previewCleanup.isPending}
            onClick={() => previewCleanup.mutate()}
            className="rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text transition-colors hover:border-signal hover:text-signal disabled:opacity-40"
          >
            {previewCleanup.isPending ? 'Looking…' : 'Preview'}
          </button>
          <button
            type="button"
            disabled={!preview || preview.totalCount === 0 || runCleanup.isPending}
            onClick={() => void purge()}
            className={clsx(
              'rounded-full border px-3 py-1.5 text-xs transition-colors disabled:opacity-40',
              preview && preview.totalCount > 0
                ? 'border-state-failed text-state-failed hover:bg-state-failed/10'
                : 'border-line text-text-faint',
            )}
          >
            {runCleanup.isPending ? 'Deleting…' : preview ? `Delete · free ${formatBytes(preview.totalBytes)}` : 'Delete'}
          </button>
          {preview && preview.totalCount === 0 ? (
            <span className="text-[11px] text-text-faint">Nothing to reclaim in the ticked categories.</span>
          ) : null}
        </div>
      </section>

      {draft ? (
        <section className="panel p-4">
          <h2 className="font-display text-[15px] font-semibold text-text">Retention</h2>
          <label className="mt-2 flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={draft.storage.deleteIntermediates}
              onChange={(event) => setDraft({ ...draft, storage: { ...draft.storage, deleteIntermediates: event.target.checked } })}
              className="mt-0.5 size-3.5 cursor-pointer accent-signal"
            />
            <span className="text-xs text-text-dim">
              <span className="text-text">Delete intermediate files after a run completes.</span> Scene clips, last
              frames and unmixed tracks are removed ten minutes after the run finishes; the final video and thumbnail are
              kept. A failed run keeps its files for a day so it can be retried.
            </span>
          </label>

          <label className="mt-3 block">
            <span className="text-xs text-text">Move finished files to Google Drive after</span>
            <span className="mt-1 flex items-center gap-2 text-xs text-text-dim">
              <input
                type="number"
                min={0}
                max={3650}
                value={draft.storage.archiveAfterDays}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    storage: {
                      ...draft.storage,
                      archiveAfterDays: Math.max(0, Math.min(3650, Math.round(Number(event.target.value) || 0))),
                    },
                  })
                }
                className="w-20 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
              />
              days. <span className="text-text-faint">0 turns it off.</span>
            </span>
            <span className="mt-1 block text-[11px] text-text-faint">
              Only a file you pressed Keep on, or the video and thumbnail of a published post, qualifies — copied,
              checksum-verified, then removed from the live store. It still plays from the Files page; a link handed to
              Instagram is always served from the live store.
            </span>
          </label>

          <ArchiveDestination />

          <button
            type="button"
            disabled={!settingsChanged || saveSettings.isPending}
            onClick={() => saveSettings.mutate(draft)}
            className="mt-3 rounded-full border border-signal px-3 py-1.5 text-xs text-signal transition-colors hover:bg-signal/10 disabled:opacity-40"
          >
            {saveSettings.isPending ? 'Saving…' : 'Save'}
          </button>
        </section>
      ) : null}

      <DockerCard />
    </div>
  );
}

/**
 * What Docker is holding on the host, and one button to get some of it back.
 *
 * Build cache is the one that runs away: BuildKit keeps every layer it ever
 * built, and a lab deployed a few times a day refills a week's worth in a
 * week — 128 GB of a 193 GB disk, twice now. Reclaim takes the cache above the
 * reserved floor and images no container uses. It never touches a volume
 * (Postgres, MinIO, the gateway's browser profiles) or a tagged image, so the
 * worst it can cost is a slower next build.
 *
 * Hidden entirely where no housekeeper runs — a laptop, or a deployment whose
 * compose file predates it.
 */
function DockerCard() {
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const docker = useQuery({ queryKey: ['system', 'docker'], queryFn: api.system.docker, retry: false });

  const prune = useMutation({
    mutationFn: api.system.pruneDocker,
    onSuccess: (result) => {
      toast.success(
        result.freed > 0
          ? `Freed ${formatBytes(result.freed)} — ${formatBytes(result.buildCacheFreed)} of build cache and ${result.imagesDeleted} image${result.imagesDeleted === 1 ? '' : 's'}.`
          : 'Nothing to reclaim: the cache is already at its floor.',
      );
      void queryClient.invalidateQueries({ queryKey: ['system', 'docker'] });
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not reclaim.'),
  });

  const data = docker.data;
  if (!data?.configured) return null;
  const usage = data.usage;
  const reclaimable = usage ? usage.images.reclaimable + usage.buildCache.reclaimable : 0;

  const ask = async () => {
    const ok = await confirm({
      title: `Reclaim ${formatBytes(reclaimable)}?`,
      body: 'Build cache above its floor, and images no container is using. Volumes — the database, the object store and the gateway’s browser profiles — and the lab’s own images are never touched; the next build is just slower.',
      confirmLabel: 'Reclaim',
    });
    if (ok) prune.mutate();
  };

  return (
    <section className="panel p-4">
      <h2 className="font-display text-[15px] font-semibold text-text">Docker</h2>
      <p className="mt-1 text-xs text-text-dim">
        What the container runtime is holding on this host — separate from the lab’s own files above.
      </p>

      {usage ? (
        <>
          <ul className="mt-3 space-y-1.5">
            <Row label="Images" detail={`${usage.images.count}`} bytes={usage.images.bytes} reclaimable={usage.images.reclaimable} />
            <Row label="Build cache" detail={`${usage.buildCache.count} layer${usage.buildCache.count === 1 ? '' : 's'}`} bytes={usage.buildCache.bytes} reclaimable={usage.buildCache.reclaimable} />
            <Row label="Volumes" detail={`${usage.volumes.count} — never pruned`} bytes={usage.volumes.bytes} reclaimable={0} />
          </ul>
          <p className="mt-2 text-[11px] text-text-faint">
            {formatBytes(usage.reservedBytes)} of build cache is kept whatever happens, so the next deploy still builds from a warm base.
          </p>
          <button
            type="button"
            disabled={reclaimable === 0 || prune.isPending}
            onClick={() => void ask()}
            className="mt-3 rounded-full border border-signal px-3 py-1.5 text-xs text-signal transition-colors hover:bg-signal/10 disabled:opacity-40"
          >
            {prune.isPending ? 'Reclaiming…' : reclaimable > 0 ? `Reclaim ${formatBytes(reclaimable)}` : 'Nothing to reclaim'}
          </button>
        </>
      ) : (
        <p className="mt-3 text-xs text-state-failed">{data.notice ?? 'The housekeeper did not answer.'}</p>
      )}
    </section>
  );
}

function Row({ label, detail, bytes, reclaimable }: { label: string; detail: string; bytes: number; reclaimable: number }) {
  return (
    <li className="flex items-baseline gap-2 text-xs">
      <span className="w-24 shrink-0 text-text-dim">{label}</span>
      <span className="text-text">{formatBytes(bytes)}</span>
      <span className="text-text-faint">{detail}</span>
      <span className="flex-1" />
      {reclaimable > 0 ? <span className="text-[11px] text-state-waiting">{formatBytes(reclaimable)} reclaimable</span> : null}
    </li>
  );
}

/**
 * Where cold files go — and the Connect button, here rather than only on
 * Integrations.
 *
 * The archive-after setting above is meaningless without a connected Drive,
 * and pointing at another page for the one action that makes it work is how a
 * setting ends up switched on and doing nothing. What stays on Integrations is
 * the client id and secret: those belong with every other OAuth app, and
 * duplicating the whole credential form here would be two places to keep in
 * step.
 *
 * Three states, because they need different things: nothing set up, set up but
 * never consented, and connected.
 */
function ArchiveDestination() {
  const toast = useToast();
  const credentials = useQuery({
    queryKey: ['credentials', 'google-drive'],
    queryFn: () => api.credentials.list('google-drive'),
  });
  const redirect = useQuery({
    queryKey: ['oauth-redirect-uri'],
    queryFn: api.credentialsOAuth.redirectUri,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const rows = credentials.data ?? [];
  // `ArchiveService.ensureTier` takes the *first* connected row, so that is
  // the one to name — a second connected Drive is silently ignored, and
  // saying which is in use is cheaper than explaining it later.
  const connected = rows.find((row: CredentialDto) => row.metadata['connectedAt']);
  const candidate = connected ?? rows[0];

  const connect = useMutation({
    mutationFn: (id: string) => api.credentialsOAuth.start(id),
    // A full-page navigation, not a popup: the consent screen sets its own
    // cookies and several providers refuse to render in a frame.
    onSuccess: (result) => window.location.assign(result.authorizeUrl),
    onError: (error: Error) => toast.error(error.message),
  });

  if (credentials.isPending) return null;

  return (
    <div className="mt-3 rounded-2xl border border-line-bright/50 bg-ink/30 px-3 py-2.5">
      <span className="eyebrow">Archive destination</span>

      {rows.length === 0 ? (
        <p className="mt-1.5 text-[11px] text-text-dim">
          No Google Drive credential yet, so nothing is archived and finished files stay in the live store.{' '}
          <Link href="/settings?tab=integrations" className="text-signal hover:underline">
            Add one in Integrations
          </Link>{' '}
          — it needs an OAuth client id and secret from Google Cloud with the Drive API enabled.
        </p>
      ) : connected ? (
        <>
          <p className="mt-1.5 text-xs text-text">
            <span className="mr-1.5 inline-block size-2 rounded-full bg-state-completed align-middle" aria-hidden />
            Connected — {connected.name}
          </p>
          <p className="mt-1 text-[11px] text-text-faint">
            Writing to the lab&apos;s own folder
            {connected.metadata['folderId'] ? (
              <span className=""> ({connected.metadata['folderId']})</span>
            ) : (
              ', created on the first file moved'
            )}
            . The lab can only see files it made there.
            {rows.length > 1 ? ' Another Drive credential exists; this is the one in use.' : ''}
          </p>
        </>
      ) : (
        <>
          <p className="mt-1.5 text-[11px] text-text-dim">
            {candidate?.name} is set up but nobody has granted it yet, so nothing is being archived. Press Connect and
            choose the Google account whose Drive holds the space.
          </p>
          <button
            type="button"
            disabled={!candidate || connect.isPending}
            onClick={() => candidate && connect.mutate(candidate.id)}
            className="mt-2 rounded-full border border-signal px-3 py-1.5 text-xs text-signal transition-colors hover:bg-signal/10 disabled:opacity-40"
          >
            {connect.isPending ? 'Opening…' : 'Connect'}
          </button>
          <p className="mt-2 text-[11px] text-text-faint">
            This redirect URI must be on the OAuth client in Google Cloud, character for character — &quot;Error 400:
            redirect_uri_mismatch&quot; at sign-in means it is not.
          </p>
          <p className="mt-1 break-all font-code text-[11px] text-text">{redirect.data?.redirectUri ?? '…'}</p>
        </>
      )}
    </div>
  );
}
