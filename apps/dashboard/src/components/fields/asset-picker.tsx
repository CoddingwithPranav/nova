'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { AlertTriangle, Check, Loader2, Upload } from 'lucide-react';
import {
  previewKindFor,
  type ArtifactKind,
  type ArtifactListItem,
  type ArtifactPage,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { formatBytes, formatRelativeTime } from '@/lib/format';
import { Modal } from '../ui/modal';
import { Button } from '../ui/button';
import { FileGlyph, KIND_ACCENT } from '../files/file-icon';

/**
 * The one asset picker.
 *
 * Every file input in the app opens this — the node inspector, the manual run
 * form, and anywhere else a `file` control appears. A node never implements its
 * own, which is the whole point: the categories, the upload flow and the
 * accepted-kind filtering are decided once.
 *
 * What it returns is an **artifact id**. Not a `File`, not a blob URL, not an
 * object URL: the run may happen minutes later, on a worker that has never seen
 * this browser, and an id is the only reference that survives that.
 */

const CATEGORIES: { id: ArtifactKind | 'ALL'; label: string }[] = [
  { id: 'ALL', label: 'All' },
  { id: 'IMAGE', label: 'Images' },
  { id: 'VIDEO', label: 'Videos' },
  { id: 'AUDIO', label: 'Audio' },
  { id: 'TEXT', label: 'Documents' },
  { id: 'JSON', label: 'Data' },
  { id: 'OTHER', label: 'Other' },
];

const PAGE_SIZE = 48;

/** What a picker restricted to images should put in the file dialog's filter. */
function acceptAttribute(kinds: ArtifactKind[] | undefined): string | undefined {
  if (!kinds || kinds.length === 0) return undefined;
  const accepts = kinds.flatMap((kind) => {
    switch (kind) {
      case 'IMAGE':
        return ['image/*'];
      case 'VIDEO':
        return ['video/*'];
      case 'AUDIO':
        return ['audio/*'];
      case 'TEXT':
        return ['text/*', '.md', '.csv', '.log'];
      case 'JSON':
        return ['application/json', '.json'];
      default:
        return [];
    }
  });
  return accepts.length > 0 ? accepts.join(',') : undefined;
}

export function AssetPicker({
  open,
  onClose,
  onSelect,
  acceptedKinds,
  title = 'Select file',
}: {
  open: boolean;
  onClose: () => void;
  onSelect: (artifact: ArtifactListItem) => void;
  /** Restricts both the categories offered and the listing. Omit for everything. */
  acceptedKinds?: ArtifactKind[];
  title?: string;
}) {
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);

  const categories = useMemo(() => {
    if (!acceptedKinds || acceptedKinds.length === 0) return CATEGORIES;
    // With one accepted kind there is nothing to switch between, so the rail
    // shows that kind alone rather than an "All" that means the same thing.
    const allowed = CATEGORIES.filter((category) => acceptedKinds.includes(category.id as ArtifactKind));
    return allowed.length > 1 ? [{ id: 'ALL' as const, label: 'All' }, ...allowed] : allowed;
  }, [acceptedKinds]);

  const [category, setCategory] = useState<ArtifactKind | 'ALL'>(categories[0]?.id ?? 'ALL');
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);

  // Opening the picker afresh should not resume the last visit's search.
  useEffect(() => {
    if (!open) return;
    setCategory(categories[0]?.id ?? 'ALL');
    setSearch('');
    setChosen(null);
    setUploadError(null);
  }, [open, categories]);

  const kindFilter = category === 'ALL' ? undefined : category;

  const listing = useInfiniteQuery({
    // Rooted at `artifacts` so the SSE layer's blanket invalidation still
    // reaches this list when a job writes a file while the picker is open.
    queryKey: ['artifacts', 'picker', kindFilter ?? 'all', search],
    enabled: open,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.artifacts.list({
        ...(kindFilter ? { kind: kindFilter } : {}),
        ...(search ? { q: search } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
        take: PAGE_SIZE,
      }),
    getNextPageParam: (page: ArtifactPage) => page.nextCursor ?? undefined,
  });

  const artifacts = useMemo(() => {
    const rows = listing.data?.pages.flatMap((page) => page.artifacts) ?? [];
    // "All" inside a restricted picker still means "all of what this field can
    // take" — the listing endpoint filters one kind at a time, so the union is
    // narrowed here.
    if (category !== 'ALL' || !acceptedKinds || acceptedKinds.length === 0) return rows;
    return rows.filter((row) => acceptedKinds.includes(row.kind));
  }, [listing.data, category, acceptedKinds]);

  const upload = useMutation({
    mutationFn: (file: File) => api.artifacts.upload(file, setUploadPercent),
    onSuccess: async (created) => {
      setUploadPercent(null);
      setUploadError(null);
      // The new file must be visible in the list the operator is looking at
      // before it can be picked, so the refetch is awaited rather than fired.
      await queryClient.invalidateQueries({ queryKey: ['artifacts'] });
      setChosen(created.id);
    },
    onError: (cause: unknown) => {
      setUploadPercent(null);
      setUploadError(cause instanceof Error ? cause.message : 'The upload failed.');
    },
  });

  const selected = artifacts.find((artifact) => artifact.id === chosen) ?? null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      subtitle={
        acceptedKinds && acceptedKinds.length > 0
          ? `${acceptedKinds.map((kind) => kind.toLowerCase()).join(', ')} files`
          : 'Every file the lab holds'
      }
      size="lg"
      footer={
        <>
          <span className="mr-auto truncate text-[11px] text-text-faint">
            {selected ? selected.filename : 'Nothing selected'}
          </span>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!selected}
            onClick={() => {
              if (selected) {
                onSelect(selected);
                onClose();
              }
            }}
          >
            Select
          </Button>
        </>
      }
    >
      <div className="flex min-h-[26rem]">
        <nav className="w-40 shrink-0 border-r border-line p-2">
          <ul className="space-y-0.5">
            {categories.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  onClick={() => setCategory(entry.id)}
                  className={clsx(
                    'w-full rounded-full px-2 py-1.5 text-left text-[11px] transition-colors',
                    category === entry.id
                      ? 'bg-panel-raised text-signal'
                      : 'text-text-dim hover:bg-panel-raised/70 hover:text-text',
                  )}
                >
                  {entry.label}
                </button>
              </li>
            ))}
          </ul>

          <div className="mt-3 border-t border-line pt-3">
            <input
              ref={fileInput}
              type="file"
              accept={acceptAttribute(acceptedKinds)}
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                // Reset first: picking the same file twice in a row fires no
                // change event otherwise, and a retry after a failure is
                // exactly that case.
                event.target.value = '';
                if (file) upload.mutate(file);
              }}
            />
            <Button
              className="w-full justify-center"
              icon={<Upload size={12} strokeWidth={1.75} />}
              disabled={upload.isPending}
              onClick={() => fileInput.current?.click()}
            >
              {upload.isPending ? `Uploading ${uploadPercent ?? 0}%` : 'Upload new'}
            </Button>
            {uploadError ? (
              <p className="mt-2 flex items-start gap-1.5 text-[11px] text-state-failed">
                <AlertTriangle size={12} strokeWidth={1.75} className="mt-px shrink-0" />
                {uploadError}
              </p>
            ) : null}
          </div>
        </nav>

        <div className="min-w-0 flex-1">
          <div className="border-b border-line p-2">
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search filenames…"
              className="w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-1.5 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
            />
          </div>

          {listing.isLoading ? (
            <p className="p-8 text-center text-xs text-text-faint">Loading files…</p>
          ) : listing.isError ? (
            <p className="p-8 text-center text-xs text-state-failed">
              Could not load the file library.
            </p>
          ) : artifacts.length === 0 ? (
            <p className="p-8 text-center text-xs text-text-faint">
              No files here yet. Upload one to get started.
            </p>
          ) : (
            <ul className="grid grid-cols-2 gap-2 p-2 sm:grid-cols-3 lg:grid-cols-4">
              {artifacts.map((artifact) => (
                <li key={artifact.id}>
                  <AssetTile
                    artifact={artifact}
                    selected={artifact.id === chosen}
                    onSelect={() => setChosen(artifact.id)}
                    onConfirm={() => {
                      onSelect(artifact);
                      onClose();
                    }}
                  />
                </li>
              ))}
            </ul>
          )}

          {listing.hasNextPage ? (
            <div className="p-2">
              <Button
                className="w-full justify-center"
                disabled={listing.isFetchingNextPage}
                onClick={() => void listing.fetchNextPage()}
                icon={
                  listing.isFetchingNextPage ? (
                    <Loader2 size={12} strokeWidth={1.75} className="animate-spin" />
                  ) : undefined
                }
              >
                Load more
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

function AssetTile({
  artifact,
  selected,
  onSelect,
  onConfirm,
}: {
  artifact: ArtifactListItem;
  selected: boolean;
  onSelect: () => void;
  onConfirm: () => void;
}) {
  const preview = previewKindFor(artifact.mimeType, artifact.filename);

  return (
    <button
      type="button"
      onClick={onSelect}
      onDoubleClick={onConfirm}
      aria-pressed={selected}
      className={clsx(
        'group w-full overflow-hidden rounded-xl border text-left transition-colors',
        selected
          ? 'border-signal bg-signal/5'
          : 'border-line bg-panel-raised hover:border-line-bright',
      )}
    >
      <div className="relative flex h-24 items-center justify-center overflow-hidden bg-ink">
        {preview === 'image' ? (
          // A plain <img>: the bytes come from the authenticated API route,
          // which next/image cannot fetch with credentials.
          <img
            src={api.artifacts.contentUrl(artifact.id)}
            alt=""
            loading="lazy"
            className="size-full object-cover"
          />
        ) : preview === 'video' ? (
          <video
            src={api.artifacts.contentUrl(artifact.id)}
            preload="metadata"
            muted
            className="size-full object-cover"
          />
        ) : (
          <FileGlyph
            filename={artifact.filename}
            mimeType={artifact.mimeType}
            kind={artifact.kind}
            size={28}
          />
        )}
        {selected ? (
          <span className="absolute right-1.5 top-1.5 rounded-full bg-signal p-0.5 text-ink">
            <Check size={11} strokeWidth={2.5} />
          </span>
        ) : null}
      </div>
      <div className="border-t border-line px-2 py-1.5">
        <div className="truncate text-[11px] text-text" title={artifact.filename}>
          {artifact.filename}
        </div>
        <div className="tabular mt-0.5 flex items-center gap-1.5 text-[10px] text-text-faint">
          <span className={KIND_ACCENT[artifact.kind]}>{artifact.kind.toLowerCase()}</span>
          <span>·</span>
          <span>{formatBytes(artifact.bytes)}</span>
          <span>·</span>
          <span>{formatRelativeTime(artifact.createdAt)}</span>
        </div>
      </div>
    </button>
  );
}
