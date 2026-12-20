'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { FolderOpen, Upload } from 'lucide-react';
import type { ArtifactListItem } from '@homelab/shared';
import { api } from '@/lib/api';
import { saveBlob } from '@/lib/download';
import { formatBytes } from '@/lib/format';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { FileCardSkeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm';
import { FileToolbar, type FileFilters } from '@/components/files/file-toolbar';
import { FileGrid, FileList } from '@/components/files/file-views';
import { FileViewer } from '@/components/files/file-viewer';

const PAGE_SIZE = 60;

const DEFAULT_FILTERS: FileFilters = { sort: 'createdAt', order: 'desc' };

export default function FilesPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();

  const [filters, setFilters] = useState<FileFilters>(DEFAULT_FILTERS);
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const sentinel = useRef<HTMLDivElement>(null);
  const uploadInput = useRef<HTMLInputElement>(null);

  /*
   * The key keeps `artifacts` as its root so the SSE layer's blanket
   * `invalidateQueries({ queryKey: ['artifacts'] })` still matches — a new file
   * produced by a job appears here without the live layer knowing about
   * filters (see lib/use-live.ts).
   */
  const files = useInfiniteQuery({
    queryKey: ['artifacts', filters],
    queryFn: ({ pageParam }) =>
      api.artifacts.list({ ...filters, take: PAGE_SIZE, cursor: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  });

  const artifacts = useMemo(
    () => files.data?.pages.flatMap((page) => page.artifacts) ?? [],
    [files.data],
  );

  const openIndex = artifacts.findIndex((artifact) => artifact.id === openId);
  const open = openIndex >= 0 ? artifacts[openIndex]! : null;

  // Infinite scroll. An observer beats a button here because the grid is the
  // kind of thing you scan rather than page through deliberately.
  useEffect(() => {
    const node = sentinel.current;
    if (!node) return;

    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting && files.hasNextPage && !files.isFetchingNextPage) {
        void files.fetchNextPage();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [files]);

  // Selecting a file that a filter change has scrolled away would delete
  // something the user can no longer see.
  useEffect(() => setSelected(new Set()), [filters]);

  const toggleSelect = useCallback((id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const download = useMutation({
    mutationFn: async (artifact: ArtifactListItem) => {
      saveBlob(await api.artifacts.blob(artifact.id), artifact.filename);
    },
    onError: (cause: unknown) =>
      toast.error(cause instanceof Error ? cause.message : 'Could not download the file.'),
  });

  const removeMany = useMutation({
    mutationFn: (ids: string[]) => api.artifacts.removeMany(ids),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] });
      setSelected(new Set());

      if (result.failed === 0) {
        toast.success(`${result.deleted} ${result.deleted === 1 ? 'file' : 'files'} deleted.`);
      } else {
        // Reported rather than swallowed: a partial batch is exactly the case
        // where the user needs to know which half happened.
        toast.error(`${result.deleted} deleted, ${result.failed} could not be.`);
      }
    },
    onError: (cause: unknown) =>
      toast.error(cause instanceof Error ? cause.message : 'Could not delete the files.'),
  });

  const keepMany = useMutation({
    mutationFn: (ids: string[]) => api.artifacts.keep(ids, true),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] });
      setSelected(new Set());
      toast.success(`${result.updated} ${result.updated === 1 ? 'file' : 'files'} kept — retention will leave ${result.updated === 1 ? 'it' : 'them'} alone.`);
    },
    onError: (cause: unknown) => toast.error(cause instanceof Error ? cause.message : 'Could not keep the files.'),
  });

  const deleteSelected = useCallback(async () => {
    const ids = [...selected];
    if (ids.length === 0) return;

    const bytes = artifacts
      .filter((artifact) => selected.has(artifact.id))
      .reduce((total, artifact) => total + artifact.bytes, 0);

    const confirmed = await confirm({
      title: `Delete ${ids.length} ${ids.length === 1 ? 'file' : 'files'}?`,
      danger: true,
      confirmLabel: `Delete ${ids.length}`,
      body: (
        <>
          {formatBytes(bytes)} of stored data is removed for good. The jobs that produced these
          files keep their history.
        </>
      ),
    });
    if (confirmed) removeMany.mutate(ids);
  }, [selected, artifacts, confirm, removeMany]);

  // Page-level shortcuts. Bails inside a field, the same convention the
  // workflow canvas listener uses.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (openId !== null) return;

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        setSelected(new Set(artifacts.map((artifact) => artifact.id)));
      } else if (event.key === 'Escape' && selected.size > 0) {
        setSelected(new Set());
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && selected.size > 0) {
        event.preventDefault();
        void deleteSelected();
      }
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [artifacts, selected, openId, deleteSelected]);

  const isFiltered = Boolean(filters.q || filters.kind || filters.final);

  /**
   * The Files page uploads directly rather than through the asset picker: this
   * *is* the library, and opening a picker on top of it to reach the picker's
   * upload button would be a modal over itself.
   */
  const upload = useMutation({
    mutationFn: (file: File) => api.artifacts.upload(file),
    onSuccess: (created) => {
      toast.success(`Uploaded ${created.filename}`);
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] });
    },
    onError: (cause: unknown) =>
      toast.error(cause instanceof Error ? cause.message : 'The upload failed.'),
  });

  return (
    <>
      <PageHeader eyebrow="Storage" title="Files">
        {artifacts.length > 0 ? (
          <span className="tabular text-[11px] text-text-faint">
            {artifacts.length}
            {files.hasNextPage ? '+' : ''} shown
          </span>
        ) : null}
        <input
          ref={uploadInput}
          type="file"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Reset first, or picking the same file after a failure fires no
            // change event and the retry appears to do nothing.
            event.target.value = '';
            if (file) upload.mutate(file);
          }}
        />
        <Button
          variant="primary"
          icon={<Upload size={13} strokeWidth={1.75} />}
          disabled={upload.isPending}
          onClick={() => uploadInput.current?.click()}
        >
          {upload.isPending ? 'Uploading…' : 'Upload'}
        </Button>
      </PageHeader>

      <FileToolbar
        filters={filters}
        onChange={setFilters}
        view={view}
        onViewChange={setView}
        selectedCount={selected.size}
        onClearSelection={() => setSelected(new Set())}
        onDeleteSelected={() => void deleteSelected()}
        deleting={removeMany.isPending}
        onKeepSelected={() => keepMany.mutate([...selected])}
        keeping={keepMany.isPending}
      />

      {files.isError ? (
        <div className="panel px-4 py-8 text-center">
          <p className="text-sm text-state-failed">
            {files.error instanceof Error ? files.error.message : 'Could not load files.'}
          </p>
          <Button className="mt-3" onClick={() => void files.refetch()}>
            Retry
          </Button>
        </div>
      ) : files.isPending ? (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {Array.from({ length: 8 }, (_, index) => (
            <FileCardSkeleton key={index} />
          ))}
        </ul>
      ) : artifacts.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<FolderOpen size={22} strokeWidth={1.5} />}
            message={isFiltered ? 'No files match those filters.' : 'No files yet.'}
            action={
              isFiltered ? (
                <Button size="sm" onClick={() => setFilters(DEFAULT_FILTERS)}>
                  Clear filters
                </Button>
              ) : (
                <Link href="/tools" className="text-signal hover:underline">
                  Run a tool to produce one
                </Link>
              )
            }
          />
        </div>
      ) : (
        <>
          {view === 'grid' ? (
            <FileGrid
              artifacts={artifacts}
              selected={selected}
              onToggleSelect={toggleSelect}
              onOpen={(artifact) => setOpenId(artifact.id)}
              onDownload={(artifact) => download.mutate(artifact)}
              activeIndex={activeIndex}
              onActiveIndexChange={setActiveIndex}
            />
          ) : (
            <FileList
              artifacts={artifacts}
              selected={selected}
              onToggleSelect={toggleSelect}
              onOpen={(artifact) => setOpenId(artifact.id)}
              onDownload={(artifact) => download.mutate(artifact)}
              activeIndex={activeIndex}
              onActiveIndexChange={setActiveIndex}
            />
          )}

          <div ref={sentinel} className="h-10" aria-hidden />

          {files.isFetchingNextPage ? (
            <p className="eyebrow pulse text-center">Loading more files</p>
          ) : !files.hasNextPage ? (
            <p className="eyebrow text-center">End of results</p>
          ) : null}
        </>
      )}

      <FileViewer
        artifact={open}
        onClose={() => setOpenId(null)}
        onStep={(direction) => {
          const next = artifacts[openIndex + direction];
          if (next) setOpenId(next.id);
        }}
        hasPrevious={openIndex > 0}
        hasNext={openIndex >= 0 && openIndex < artifacts.length - 1}
      />
    </>
  );
}
