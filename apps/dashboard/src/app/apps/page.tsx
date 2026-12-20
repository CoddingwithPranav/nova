'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AppWindow, Pencil, Trash2, Wrench } from 'lucide-react';
import type { SavedAppDto } from '@homelab/shared';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/page-header';
import { useConfirm } from '@/components/ui/confirm';
import { formatBytes, formatRelativeTime } from '@/lib/format';
import { SAVED_APPS_KEY, usePrefetchApp, useSavedApps } from '@/components/apps/use-saved-apps';

/**
 * Saved mini apps (docs/tools/product.md, Apps). Plain cards, never a running
 * app per card: the page costs the same with two apps or two hundred, and an
 * app's HTML is read only when it is about to be opened (hover or focus).
 */
export default function AppsPage() {
  const apps = useSavedApps();
  const rows = apps.data ?? [];

  return (
    <>
      <PageHeader eyebrow="Apps" title="Saved apps" />
      {apps.isPending ? (
        <p className="eyebrow pulse">Loading apps</p>
      ) : apps.error ? (
        <p className="text-sm text-state-failed">{apps.error.message}</p>
      ) : rows.length === 0 ? (
        <div className="panel px-4 py-12 text-center">
          <p className="text-sm text-text-dim">No saved apps yet.</p>
          <p className="mx-auto mt-1 max-w-md text-xs text-text-faint">
            Run <span className="text-text">Build Mini App</span> from Tools or ask Nova for one, then press Save under it. It appears here and on the
            phone&apos;s Home, and opens any time.
          </p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {rows.map((app) => (
            <AppCard key={app.id} app={app} />
          ))}
        </ul>
      )}
    </>
  );
}

function AppCard({ app }: { app: SavedAppDto }) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const prefetch = usePrefetchApp();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(app.name);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: SAVED_APPS_KEY });
  const rename = useMutation({ mutationFn: (next: string) => api.savedApps.rename(app.id, next), onSuccess: refresh });
  const remove = useMutation({ mutationFn: () => api.savedApps.remove(app.id), onSuccess: refresh });

  return (
    <li className="panel flex flex-col transition-colors duration-150 hover:border-signal/40" onMouseEnter={() => prefetch(app.artifactId)} onFocus={() => prefetch(app.artifactId)}>
      <div className="flex flex-1 items-start gap-3 px-4 py-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-signal/15 font-display text-base text-signal">
          {app.name.trim().charAt(0).toUpperCase() || <AppWindow className="size-4" />}
        </span>
        {editing ? (
          <form
            className="flex min-w-0 flex-1 gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim()) rename.mutate(name.trim());
              setEditing(false);
            }}
          >
            <input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={80}
              className="min-w-0 flex-1 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-sm text-text"
            />
            <button type="submit" className="rounded-full bg-signal px-2 text-[11px] text-ink">
              Save
            </button>
          </form>
        ) : (
          <Link href={`/apps/${app.id}`} className="-mx-2 -my-1.5 min-w-0 flex-1 rounded-xl px-2 py-1.5 transition-colors hover:bg-panel-raised/70">
            <h2 className="truncate font-display text-sm font-medium text-text">{app.name}</h2>
            <p className="eyebrow mt-1">
              {formatBytes(app.bytes)} · {app.lastOpenedAt ? `opened ${formatRelativeTime(app.lastOpenedAt)}` : `saved ${formatRelativeTime(app.createdAt)}`}
            </p>
            {app.fixJobId ? (
              <p className="mt-1 flex items-center gap-1 text-[11px] text-state-running">
                <Wrench className="size-3" /> Fixing…
              </p>
            ) : app.fixError ? (
              <p className="mt-1 line-clamp-2 text-[11px] text-state-failed">Last fix failed: {app.fixError}</p>
            ) : null}
          </Link>
        )}
      </div>
      <footer className="flex items-center justify-end gap-1 border-t border-line px-3 py-1.5">
        <button type="button" title="Rename" aria-label={`Rename ${app.name}`} onClick={() => setEditing(true)} className="grid size-8 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal">
          <Pencil className="size-3.5" />
        </button>
        <button
          type="button"
          title="Remove"
          aria-label={`Remove ${app.name}`}
          disabled={remove.isPending}
          onClick={() =>
            void confirm({
              title: `Remove ${app.name}?`,
              danger: true,
              confirmLabel: 'Remove',
              body: 'It leaves Apps here and on the phone. The file itself stays in Files.',
            }).then((ok) => ok && remove.mutate())
          }
          className="grid size-8 shrink-0 place-items-center rounded-full text-text-faint hover:text-state-failed"
        >
          <Trash2 className="size-3.5" />
        </button>
      </footer>
    </li>
  );
}
