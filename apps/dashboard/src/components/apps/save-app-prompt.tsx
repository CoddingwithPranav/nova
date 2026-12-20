'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { isMiniApp } from '@homelab/shared';
import { api } from '@/lib/api';
import { SAVED_APPS_KEY, useSavedApps } from './use-saved-apps';

type AppLike = { id: string; mimeType: string; metadata: Record<string, unknown> | null };

const DISMISSED = 'nova.apps.notNow';

function dismissedIds(): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(DISMISSED) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}

/**
 * "Save this app?" under a file Build Mini App made — it then lives on /apps
 * and on the phone's Home. Renders nothing for any other file.
 */
export function SaveAppPrompt({ artifact, className }: { artifact: AppLike; className?: string }) {
  if (!isMiniApp(artifact)) return null;
  return <Prompt artifact={artifact} className={className} />;
}

function Prompt({ artifact, className }: { artifact: AppLike; className?: string | undefined }) {
  const queryClient = useQueryClient();
  const apps = useSavedApps();
  const [hidden, setHidden] = useState(() => dismissedIds().has(artifact.id));
  const saved = apps.data?.find((app) => app.artifactId === artifact.id);
  const save = useMutation({
    mutationFn: () => api.savedApps.save(artifact.id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: SAVED_APPS_KEY }),
  });

  if (apps.isPending || (hidden && !saved)) return null;
  const box = `flex flex-wrap items-center gap-2 border-t border-line bg-panel px-3 py-2 text-[11px] ${className ?? ''}`;

  if (saved) {
    return (
      <div className={box}>
        <span className="text-state-completed">Saved to Apps</span>
        <Link href={`/apps/${saved.id}`} className="text-signal hover:underline">
          Open
        </Link>
      </div>
    );
  }

  return (
    <div className={box}>
      <span className="text-text">Save this app?</span>
      <span className="text-text-faint">It stays in Apps here and on the phone.</span>
      <span className="ml-auto flex gap-2">
        <button
          type="button"
          onClick={() => {
            try {
              sessionStorage.setItem(DISMISSED, JSON.stringify([...dismissedIds(), artifact.id]));
            } catch {
              /* a private window: it simply asks again */
            }
            setHidden(true);
          }}
          className="rounded-xl border border-line-bright/50 px-2 py-1 text-text-dim hover:border-signal hover:text-signal"
        >
          Not now
        </button>
        <button
          type="button"
          disabled={save.isPending}
          onClick={() => save.mutate()}
          className="rounded-full bg-signal px-2 py-1 font-medium text-ink hover:opacity-90 disabled:opacity-40"
        >
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
      </span>
      {save.error ? <span className="w-full text-state-failed">{save.error.message}</span> : null}
    </div>
  );
}
