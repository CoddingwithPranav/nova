'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Undo2, Wrench } from 'lucide-react';
import { api } from '@/lib/api';
import { useConfirm } from '@/components/ui/confirm';
import { AppFrame } from '@/components/apps/app-frame';
import { SAVED_APPS_KEY, useSavedApps } from '@/components/apps/use-saved-apps';

/**
 * One saved app, full height. "Fix a bug" queues `product.miniapp.fix` as a
 * Job; the list polls while it runs and the frame switches to the fixed
 * version when it lands — keeping the app's saved data, which is keyed by the
 * saved app rather than the file.
 */
export default function AppPlayerPage() {
  const { id } = useParams<{ id: string }>();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const apps = useSavedApps();
  const app = apps.data?.find((each) => each.id === id);
  const [fixing, setFixing] = useState(false);
  const [problem, setProblem] = useState('');
  const opened = useRef(false);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: SAVED_APPS_KEY });
  const fix = useMutation({
    mutationFn: (text: string) => api.savedApps.fix(id, text),
    onSuccess: () => {
      setFixing(false);
      setProblem('');
      refresh();
    },
  });
  const undo = useMutation({ mutationFn: () => api.savedApps.undo(id), onSuccess: refresh });

  if (apps.isPending) return <p className="eyebrow pulse">Loading the app</p>;
  if (!app) {
    return (
      <div className="panel px-4 py-10 text-center text-sm text-text-dim">
        This app is not saved any more. <Link href="/apps" className="text-signal hover:underline">All apps</Link>
      </div>
    );
  }

  return (
    <div className="panel flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-line-bright/30 px-3 py-2">
        <Link href="/apps" aria-label="All apps" className="grid size-8 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal">
          <ArrowLeft className="size-4" />
        </Link>
        <h1 className="min-w-0 flex-1 truncate font-display text-sm text-text">{app.name}</h1>
        {app.fixJobId ? (
          <span className="flex items-center gap-1 text-[11px] text-state-running">
            <Wrench className="size-3" /> Fixing — it switches over when done
          </span>
        ) : null}
        {app.previousArtifactId && !app.fixJobId ? (
          <button
            type="button"
            disabled={undo.isPending}
            onClick={() => undo.mutate()}
            title="Go back to the version before the last fix"
            className="flex items-center gap-1 rounded-xl border border-line-bright/50 px-2 py-1 text-[11px] text-text-dim hover:border-signal hover:text-signal"
          >
            <Undo2 className="size-3" /> Undo last fix
          </button>
        ) : null}
        <button
          type="button"
          disabled={Boolean(app.fixJobId)}
          onClick={() => setFixing((open) => !open)}
          className="flex items-center gap-1 rounded-full bg-signal px-2 py-1 text-[11px] font-medium text-ink hover:opacity-90 disabled:opacity-40"
        >
          <Wrench className="size-3" /> Fix a bug
        </button>
      </div>
      {app.fixError && !app.fixJobId ? (
        <p className="border-b border-line bg-state-failed/5 px-3 py-1.5 text-[11px] text-state-failed">The last fix did not work: {app.fixError}</p>
      ) : null}
      {fixing ? (
        <form
          className="flex flex-col gap-2 border-b border-line-bright/30 px-3 py-2 sm:flex-row sm:items-start"
          onSubmit={(event) => {
            event.preventDefault();
            const text = problem.trim();
            if (text.length < 3) return;
            void confirm({
              title: 'Fix this app?',
              confirmLabel: 'Fix it',
              body: 'The lab rebuilds the app with this fixed, keeping its look and your saved data. It spends a generation, and the version you have now stays one Undo away.',
            }).then((ok) => ok && fix.mutate(text));
          }}
        >
          <textarea
            autoFocus
            value={problem}
            onChange={(event) => setProblem(event.target.value)}
            maxLength={3000}
            rows={2}
            placeholder="What is wrong — “the total does not update when I delete a row”"
            className="min-h-[3rem] flex-1 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-sm text-text"
          />
          <button type="submit" disabled={fix.isPending || problem.trim().length < 3} className="rounded-full bg-signal px-3 py-1.5 text-xs font-medium text-ink disabled:opacity-40">
            {fix.isPending ? 'Sending…' : 'Send fix'}
          </button>
          {fix.error ? <p className="text-[11px] text-state-failed">{fix.error.message}</p> : null}
        </form>
      ) : null}
      <div className="min-h-0 flex-1">
        <AppFrame
          key={app.artifactId}
          savedAppId={app.id}
          artifactId={app.artifactId}
          title={app.name}
          onReady={() => {
            if (opened.current) return;
            opened.current = true;
            void api.savedApps.opened(app.id).catch(() => undefined);
          }}
        />
      </div>
    </div>
  );
}
