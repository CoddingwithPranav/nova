'use client';

import { useQuery } from '@tanstack/react-query';
import { ArchiveRestore, Trash2 } from 'lucide-react';
import { wb } from '@/lib/workboard-api';
import { formatRelativeTime } from '@/lib/format';
import { Skeleton } from '@/components/ui/skeleton';
import { useConfirm } from '@/components/ui/confirm';
import { useToast } from '@/components/ui/toast';
import { Glyph, tone } from '@/components/glyph';
import { TypeGlyph } from '@/components/wb/atoms';
import { useCardParam, useWbRefresh, useWorkboard } from '@/components/wb/use-workboard';

/** What was put away. Restore brings it back exactly; delete is for good. */
export default function ArchivedPage() {
  const lab = useWorkboard();
  const refresh = useWbRefresh();
  const toast = useToast();
  const confirm = useConfirm();
  const [, setCard] = useCardParam();
  const archived = useQuery({ queryKey: ['wb', 'archived'], queryFn: wb.archived });
  const act = (promise: Promise<unknown>, message: string) =>
    promise.then(
      () => (toast.success(message), refresh()),
      (error: Error) => toast.error(error.message),
    );
  if (!archived.data) return <Skeleton className="h-80 rounded-[20px]" />;
  const { cards, projects, workspaces } = archived.data;
  const nothing = !cards.length && !projects.length && !workspaces.length;
  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      {nothing ? <p className="py-14 text-center text-[13px] text-text-faint">Nothing is archived.</p> : null}
      {projects.length || workspaces.length ? (
        <section className="space-y-2">
          <h2 className="text-[14px] font-semibold text-text">Projects and workspaces</h2>
          {workspaces.map((workspace) => (
            <Row key={workspace.id} icon={<Glyph name={workspace.icon} size={15} className="text-text-faint" />} title={`${workspace.name} (workspace)`} when={workspace.archivedAt} onRestore={() => void act(wb.updateWorkspace(workspace.id, { archived: false }), 'Restored')} onDelete={async () => (await confirm({ title: `Delete ${workspace.name}?`, body: 'Its projects and every card in them are deleted for good.', confirmLabel: 'Delete', danger: true })) && void act(wb.deleteWorkspace(workspace.id), 'Deleted')} />
          ))}
          {projects.map((project) => (
            <Row key={project.id} icon={<Glyph name={project.icon} size={15} style={{ color: tone(project.color) }} />} title={`${project.name} · ${project.key}`} when={project.archivedAt} onRestore={() => void act(wb.updateProject(project.id, { archived: false }), 'Restored')} onDelete={async () => (await confirm({ title: `Delete ${project.name}?`, body: 'Every card, comment and attachment link in it is deleted for good.', confirmLabel: 'Delete', danger: true })) && void act(wb.deleteProject(project.id), 'Deleted')} />
          ))}
        </section>
      ) : null}
      {cards.length ? (
        <section className="space-y-2">
          <h2 className="text-[14px] font-semibold text-text">Cards · {cards.length}</h2>
          {cards.map((card) => (
            <Row
              key={card.id}
              icon={<TypeGlyph type={card.type} size={14} />}
              title={`${card.key ? `${card.key} · ` : ''}${card.title}`}
              subtitle={card.projectId ? lab.projects.get(card.projectId)?.name : 'Inbox'}
              when={card.archivedAt}
              onOpen={() => setCard(card.key ?? card.id)}
              onRestore={() => void act(wb.updateCard(card.id, { archived: false }), 'Restored')}
              onDelete={async () => (await confirm({ title: 'Delete this card for good?', body: card.title, confirmLabel: 'Delete', danger: true })) && void act(wb.deleteCard(card.id), 'Deleted')}
            />
          ))}
        </section>
      ) : null}
    </div>
  );
}

function Row({ icon, title, subtitle, when, onOpen, onRestore, onDelete }: { icon: React.ReactNode; title: string; subtitle?: string; when: string | null; onOpen?: () => void; onRestore: () => void; onDelete: () => void }) {
  return (
    <div className="panel flex items-center gap-3 rounded-2xl px-3 py-2.5">
      {icon}
      <button type="button" onClick={onOpen} disabled={!onOpen} className="min-w-0 flex-1 text-left">
        <div className="truncate text-[13px] text-text">{title}</div>
        <div className="text-[11px] text-text-faint">
          {subtitle ? `${subtitle} · ` : ''}archived {when ? formatRelativeTime(when) : ''}
        </div>
      </button>
      <button type="button" onClick={onRestore} className="inline-flex h-8 items-center gap-1 rounded-full border border-line px-3 text-xs text-text hover:border-signal/60">
        <ArchiveRestore size={13} /> Restore
      </button>
      <button type="button" aria-label="Delete for good" onClick={onDelete} className="flex size-8 items-center justify-center rounded-full text-text-faint hover:text-state-failed">
        <Trash2 size={14} />
      </button>
    </div>
  );
}
