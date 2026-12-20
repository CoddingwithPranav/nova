'use client';

import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { EditorShell } from '@/components/editor/editor-shell';

/** One editor project, full-bleed (docs/editor.md). */
export default function EditorProjectPage() {
  const { id } = useParams<{ id: string }>();
  // Loaded once: after that the editor owns the document and autosaves it,
  // so a background refetch must never replace what is being edited.
  const project = useQuery({ queryKey: ['editor', 'project', id], queryFn: () => api.editor.get(id), staleTime: Infinity, refetchOnWindowFocus: false });
  if (project.isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <span className="eyebrow pulse">Opening project</span>
      </div>
    );
  }
  if (!project.data) {
    return <div className="p-8 text-sm text-state-failed">{(project.error as Error | null)?.message ?? 'Project not found'}</div>;
  }
  return <EditorShell key={project.data.id} project={project.data} />;
}
