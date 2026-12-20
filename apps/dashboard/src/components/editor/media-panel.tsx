'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { AudioLines, Film, ImageIcon, Loader2, Plus, Search, Upload } from 'lucide-react';
import type { ArtifactKind, ArtifactListItem, ArtifactPage } from '@homelab/shared';
import { api } from '@/lib/api';
import { ARTIFACT_DRAG_TYPE, type DraggedArtifact } from './media';

const CATEGORIES: { id: 'ALL' | ArtifactKind; label: string }[] = [
  { id: 'ALL', label: 'All' },
  { id: 'VIDEO', label: 'Video' },
  { id: 'IMAGE', label: 'Image' },
  { id: 'AUDIO', label: 'Audio' },
];
const MEDIA_KINDS: ArtifactKind[] = ['VIDEO', 'IMAGE', 'AUDIO'];
const PAGE_SIZE = 48;

/**
 * The lab's own file library, inside the editor (docs/editor.md): the same
 * listing the asset picker and the Files page read, shown as tiles that drag
 * onto the timeline — or a click adds one at the playhead. Uploading puts the
 * file in the library first, like everything else the lab holds.
 */
export function MediaPanel({ onAdd, onUpload, uploading }: { onAdd: (artifact: DraggedArtifact) => void; onUpload: (files: File[]) => void; uploading: string | null }) {
  const [category, setCategory] = useState<'ALL' | ArtifactKind>('ALL');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  const listing = useInfiniteQuery({
    // Rooted at `artifacts`, so a job's new file appears here live (lib/use-live.ts).
    queryKey: ['artifacts', 'editor', category, query],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.artifacts.list({
        ...(category !== 'ALL' ? { kind: category } : {}),
        ...(query ? { q: query } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
        take: PAGE_SIZE,
      }),
    getNextPageParam: (page: ArtifactPage) => page.nextCursor ?? undefined,
  });
  const rows = useMemo(() => (listing.data?.pages.flatMap((p) => p.artifacts) ?? []).filter((a) => MEDIA_KINDS.includes(a.kind)), [listing.data]);

  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting && listing.hasNextPage && !listing.isFetchingNextPage) void listing.fetchNextPage();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [listing]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="space-y-2 border-b border-line p-2">
        <button
          type="button"
          onClick={() => input.current?.click()}
          className="flex w-full items-center justify-center gap-1.5 rounded-full border border-dashed border-line-bright py-2 text-[11px] text-text-dim hover:border-signal hover:text-signal"
        >
          {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
          {uploading ?? 'Import from computer'}
        </button>
        <input
          ref={input}
          type="file"
          multiple
          accept="video/*,audio/*,image/*"
          className="hidden"
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = '';
            if (files.length) onUpload(files);
          }}
        />
        <div className="flex items-center gap-1 rounded-2xl border border-line-bright/50 bg-ink px-2">
          <Search className="h-3 w-3 text-text-faint" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search files" className="w-full bg-transparent py-1 text-[11px] text-text outline-none placeholder:text-text-faint" />
        </div>
        <div className="flex gap-1">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setCategory(c.id)}
              className={clsx('rounded-full px-2 py-0.5 text-[10px]', category === c.id ? 'bg-signal/15 text-signal' : 'text-text-faint hover:text-text')}
            >
              {c.label}
            </button>
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {listing.isLoading ? <p className="p-2 text-[11px] text-text-faint">Loading…</p> : null}
        {!listing.isLoading && rows.length === 0 ? <p className="p-2 text-[11px] text-text-faint">No media. Import a file, or drop one on the timeline.</p> : null}
        <div className="grid grid-cols-2 gap-2">
          {rows.map((artifact) => (
            <Tile key={artifact.id} artifact={artifact} onAdd={onAdd} />
          ))}
        </div>
        <div ref={sentinel} className="h-4" />
      </div>
    </div>
  );
}

function Tile({ artifact, onAdd }: { artifact: ArtifactListItem; onAdd: (a: DraggedArtifact) => void }) {
  const payload: DraggedArtifact = { id: artifact.id, kind: artifact.kind, filename: artifact.filename };
  const Icon = artifact.kind === 'VIDEO' ? Film : artifact.kind === 'AUDIO' ? AudioLines : ImageIcon;
  const thumb = artifact.kind === 'VIDEO' ? api.artifacts.posterUrl(artifact.id) : artifact.kind === 'IMAGE' ? api.artifacts.contentUrl(artifact.id) : null;
  return (
    <div
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(ARTIFACT_DRAG_TYPE, JSON.stringify(payload));
        e.dataTransfer.effectAllowed = 'copy';
      }}
      className="group relative aspect-video cursor-grab overflow-hidden rounded-2xl border border-line-bright/50 bg-panel-raised active:cursor-grabbing"
      title={`${artifact.filename} — drag onto the timeline`}
    >
      {thumb ? (
        <img src={thumb} alt="" draggable={false} loading="lazy" className="h-full w-full object-cover" onError={(e) => (e.currentTarget.style.display = 'none')} />
      ) : (
        <div className="flex h-full items-center justify-center">
          <Icon className="h-6 w-6 text-trace-memory" />
        </div>
      )}
      <div className="absolute inset-x-0 bottom-0 flex items-center gap-1 bg-ink/80 px-1 py-0.5">
        <Icon className="h-2.5 w-2.5 shrink-0 text-text-faint" />
        <span className="truncate text-[9px] text-text-dim">{artifact.filename}</span>
      </div>
      <button
        type="button"
        title="Add at the playhead"
        onClick={() => onAdd(payload)}
        className="grid size-6 shrink-0 place-items-center rounded-full absolute right-1 top-1 hidden bg-signal/90 text-ink group-hover:grid"
      >
        <Plus className="h-3 w-3" />
      </button>
    </div>
  );
}
