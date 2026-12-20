'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { FolderPlus, Plus, Settings2, Star } from 'lucide-react';
import type { WbProjectDto } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { Glyph, tone } from '@/components/glyph';
import { Avatar } from '@/components/wb/atoms';
import { NewProjectModal, ProjectSettings } from '@/components/wb/project-settings';
import { useWbRefresh, useWorkboard } from '@/components/wb/use-workboard';
import { useToast } from '@/components/ui/toast';

export default function ProjectsPage() {
  return (
    <Suspense fallback={null}>
      <Projects />
    </Suspense>
  );
}

/** Workspaces and their projects — create, favourite, configure. */
function Projects() {
  const lab = useWorkboard();
  const refresh = useWbRefresh();
  const toast = useToast();
  const router = useRouter();
  const params = useSearchParams();
  const [newIn, setNewIn] = useState<string | null>(params.get('new') ? (lab.data?.workspaces[0]?.id ?? '') : null);
  const [settings, setSettings] = useState<WbProjectDto | null>(null);
  const workspaces = lab.data?.workspaces ?? [];
  const favorites = [...lab.projects.values()].filter((project) => project.favorite);

  const newWorkspace = async () => {
    const name = window.prompt('Workspace name', 'Personal');
    if (!name?.trim()) return;
    try {
      await wb.createWorkspace({ name: name.trim() });
      await refresh();
    } catch (error) {
      toast.error((error as Error).message);
    }
  };

  return (
    <div className="space-y-6">
      {favorites.length ? (
        <section>
          <h2 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-text">
            <Star size={14} fill={tone('state-cancelled')} style={{ color: tone('state-cancelled') }} /> Favorites
          </h2>
          <div className="flex flex-wrap gap-2">
            {favorites.map((project) => (
              <Link key={project.id} href={`/workboard/p/${project.key}`} className="glass inline-flex h-9 items-center gap-2 rounded-full px-3 text-[13px] text-text hover:border-signal/50">
                <Glyph name={project.icon} size={14} style={{ color: tone(project.color) }} />
                {project.name}
              </Link>
            ))}
          </div>
        </section>
      ) : null}

      {workspaces.map((workspace) => (
        <section key={workspace.id} className="space-y-3">
          <div className="flex items-center gap-2">
            <Glyph name={workspace.icon} size={16} className="text-text-faint" />
            <h2 className="font-display text-[18px] font-semibold text-text">{workspace.name}</h2>
            <span className="tabular text-xs text-text-faint">{workspace.projects.length} projects</span>
            <button type="button" onClick={() => setNewIn(workspace.id)} className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-full border border-line px-3 text-xs font-semibold text-text hover:border-signal/60">
              <Plus size={13} /> Project
            </button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {workspace.projects.map((project) => {
              const percent = project.counts.total ? Math.round((project.counts.done / project.counts.total) * 100) : 0;
              return (
                <article key={project.id} className="panel group relative flex flex-col rounded-[20px] p-4 transition-colors hover:border-line-bright">
                  <div className="flex items-start gap-3">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl" style={{ background: `color-mix(in oklab, ${tone(project.color)} 18%, transparent)` }}>
                      <Glyph name={project.icon} size={18} style={{ color: tone(project.color) }} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <Link href={`/workboard/p/${project.key}`} className="block truncate text-[15px] font-semibold text-text after:absolute after:inset-0 hover:text-signal">
                        {project.name}
                      </Link>
                      <div className="tabular text-[11px] text-text-faint">{project.key}</div>
                    </div>
                    <div className="relative z-10 flex gap-1">
                      <button type="button" aria-label={project.favorite ? 'Unfavorite' : 'Favorite'} onClick={() => void wb.toggleFavorite('project', project.id).then(refresh)} className="flex size-8 items-center justify-center rounded-full text-text-faint hover:text-text">
                        <Star size={14} fill={project.favorite ? tone('state-cancelled') : 'none'} style={project.favorite ? { color: tone('state-cancelled') } : undefined} />
                      </button>
                      <button type="button" aria-label="Project settings" onClick={() => setSettings(project)} className="flex size-8 items-center justify-center rounded-full text-text-faint hover:text-text">
                        <Settings2 size={14} />
                      </button>
                    </div>
                  </div>
                  {project.description ? <p className="mt-2 line-clamp-2 text-xs text-text-dim">{project.description}</p> : null}
                  <div className="mt-auto pt-4">
                    <div className="h-1.5 overflow-hidden rounded-full bg-line">
                      <div className="h-full rounded-full" style={{ width: `${percent}%`, background: tone(project.color) }} />
                    </div>
                    <div className="tabular mt-2 flex items-center gap-3 text-[11px] text-text-faint">
                      <span>{project.counts.open} open</span>
                      {project.counts.bugs ? <span style={{ color: tone('state-failed') }}>{project.counts.bugs} bugs</span> : null}
                      {project.counts.overdue ? <span style={{ color: tone('state-cancelled') }}>{project.counts.overdue} overdue</span> : null}
                      <span className="ml-auto flex -space-x-1.5">
                        {project.memberIds.slice(0, 4).map((id) => (
                          <Avatar key={id} user={lab.users.get(id)} size={20} />
                        ))}
                      </span>
                    </div>
                  </div>
                </article>
              );
            })}
            <button type="button" onClick={() => setNewIn(workspace.id)} className="flex min-h-36 flex-col items-center justify-center gap-2 rounded-[20px] border border-dashed border-line-bright/60 text-[13px] text-text-faint transition-colors hover:border-signal/60 hover:text-text">
              <Plus size={18} /> New project
            </button>
          </div>
        </section>
      ))}

      <button type="button" onClick={() => void newWorkspace()} className="inline-flex h-9 items-center gap-1.5 rounded-full border border-line px-4 text-xs font-semibold text-text-dim hover:border-signal/60 hover:text-text">
        <FolderPlus size={14} /> New workspace
      </button>

      {newIn !== null ? (
        <NewProjectModal open onClose={() => setNewIn(null)} workspaceId={newIn || workspaces[0]?.id || ''} onCreated={(key) => (setNewIn(null), router.push(`/workboard/p/${key}`))} />
      ) : null}
      {settings ? <ProjectSettings project={lab.projects.get(settings.id) ?? settings} open onClose={() => setSettings(null)} /> : null}
    </div>
  );
}
