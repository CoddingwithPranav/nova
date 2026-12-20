'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Clapperboard, Plus, Trash2 } from 'lucide-react';
import { ASPECTS, type Aspect } from '@homelab/shared';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm';
import { useToast } from '@/components/ui/toast';

/** The editor's projects (docs/editor.md). */
export default function EditorPage() {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [aspect, setAspect] = useState<Aspect>('9:16');
  const projects = useQuery({ queryKey: ['editor', 'projects'], queryFn: () => api.editor.list() });

  const create = useMutation({
    mutationFn: () => api.editor.create({ aspect, name: 'Untitled project' }),
    onSuccess: (project) => router.push(`/editor/${project.id}`),
    onError: (error: Error) => toast.error(error.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.editor.remove(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['editor', 'projects'] }),
  });

  return (
    <div>
      <PageHeader eyebrow="Create" title="Editor">
        <div className="flex overflow-hidden rounded-2xl border border-line-bright/50">
          {(Object.keys(ASPECTS) as Aspect[]).map((a) => (
            <button key={a} type="button" onClick={() => setAspect(a)} className={clsx('px-2.5 py-1.5 text-[11px]', aspect === a ? 'bg-signal/15 text-signal' : 'text-text-dim hover:text-text')}>
              {a}
            </button>
          ))}
        </div>
        <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} disabled={create.isPending} onClick={() => create.mutate()}>
          New project
        </Button>
      </PageHeader>
      {projects.data && projects.data.length === 0 ? (
        <EmptyState icon={<Clapperboard className="h-6 w-6" />} message="No projects yet. Start one, drag clips in from your files, generate the rest, and export." />
      ) : null}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
        {projects.data?.map((p) => (
          <Link key={p.id} href={`/editor/${p.id}`} className="group relative rounded-lg border border-line-bright/50 bg-panel p-3 hover:border-signal-dim">
            <div className="flex aspect-video items-center justify-center rounded-2xl bg-ink">
              <Clapperboard className="h-6 w-6 text-text-faint group-hover:text-signal" />
            </div>
            <div className="mt-2 truncate font-display text-sm font-bold text-text">{p.name}</div>
            <div className="text-[10px] text-text-faint">
              {p.aspect} · {p.durationSeconds.toFixed(1)}s · {p.itemCount} items · {new Date(p.updatedAt).toLocaleString()}
            </div>
            <button
              type="button"
              title="Delete project"
              className="grid size-7 shrink-0 place-items-center rounded-full absolute right-2 top-2 hidden bg-ink/80 text-state-failed group-hover:grid"
              onClick={async (e) => {
                e.preventDefault();
                if (await confirm({ title: `Delete “${p.name}”?`, body: 'The project goes; the files it used stay in Files.', confirmLabel: 'Delete', danger: true })) remove.mutate(p.id);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </Link>
        ))}
      </div>
    </div>
  );
}
