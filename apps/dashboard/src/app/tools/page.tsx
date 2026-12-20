'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Search } from 'lucide-react';
import type { ToolDto } from '@homelab/shared';
import { api } from '@/lib/api';
import { gestureItem, useGestureFocused } from '@/components/gestures/gesture-focus';
import { isSwitchedOff, useSwitchedOffPlatforms } from '@/lib/switched-off';
import { PageHeader } from '@/components/page-header';
import { ToolTile } from '@/components/flow/icon';
import { accentFor } from '@/components/flow/node-styles';
import { useToast } from '@/components/ui/toast';

/**
 * The tool library.
 *
 * Everything shown is read from GET /tools, which serves the resolved
 * manifests — so a tool added this morning appears here, in the node palette,
 * and to the API at the same instant, with no dashboard change.
 */
export default function ToolsPage() {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string>('all');

  const tools = useQuery({ queryKey: ['tools'], queryFn: api.tools.list });
  const off = useSwitchedOffPlatforms();

  const refresh = useMutation({
    mutationFn: api.tools.refreshHealth,
    onSuccess: (data) => queryClient.setQueryData(['tools'], data),
  });

  const categories = useMemo(
    () => [...new Set((tools.data ?? []).map((tool) => tool.category))].sort(),
    [tools.data],
  );

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (tools.data ?? [])
      .filter((tool) => !isSwitchedOff(tool, off))
      .filter((tool) => category === 'all' || tool.category === category)
      .filter((tool) =>
        needle === ''
          ? true
          : `${tool.name} ${tool.id} ${tool.description}`.toLowerCase().includes(needle),
      );
  }, [tools.data, query, category, off]);

  return (
    <>
      <PageHeader eyebrow="Registry" title="Tools">
        <button
          type="button"
          onClick={() => refresh.mutate()}
          disabled={refresh.isPending}
          className="glass h-9 rounded-full px-4 text-[13px] font-semibold text-text-dim transition-colors hover:border-signal/60 hover:text-text disabled:opacity-45"
        >
          {refresh.isPending ? 'Checking…' : 'Check health'}
        </button>
      </PageHeader>

      <div className="mb-5 flex flex-wrap items-center gap-2">
        <label className="relative min-w-[220px] flex-1">
          <Search
            size={15}
            className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-text-faint"
            aria-hidden
          />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search tools"
            aria-label="Search tools"
            className="glass h-10 w-full rounded-xl pr-4 pl-10 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
          />
        </label>

        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter by category">
          <CategoryChip active={category === 'all'} onClick={() => setCategory('all')}>
            All
          </CategoryChip>
          {categories.map((value) => (
            <CategoryChip
              key={value}
              active={category === value}
              onClick={() => setCategory(value)}
            >
              {value}
            </CategoryChip>
          ))}
        </div>
      </div>

      {tools.isPending ? (
        <p className="eyebrow pulse">Loading registry</p>
      ) : visible.length === 0 ? (
        <div className="panel px-4 py-10 text-center">
          <p className="text-sm text-text-dim">
            {tools.data?.length === 0 ? 'No tools registered.' : 'Nothing matches those filters.'}
          </p>
          {tools.data?.length === 0 ? (
            <p className="mt-1 text-xs text-text-faint">
              Add one under <code className="font-code">tools/</code> and register it in{' '}
              <code className="font-code">packages/tool-registry</code>. See{' '}
              <code className="font-code">docs/create-your-first-tool.md</code>.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {visible.map((tool, position) => (
            <ToolCard
              key={tool.id}
              tool={tool}
              position={position}
              onToggled={() => void queryClient.invalidateQueries({ queryKey: ['tools'] })}
            />
          ))}
        </div>
      )}
    </>
  );
}

const HEALTH_DOT: Record<string, string> = {
  DEGRADED: 'bg-state-cancelled',
  UNAVAILABLE: 'bg-state-failed',
};

/**
 * One tool, as the phone's Tools screen draws it (`ToolCard.tsx`): a tinted
 * tile, the name, what it does. The whole card opens the run form; the line
 * at its foot says what it reserves and holds the two quiet actions. A dot
 * appears only when the last health check found a problem — a healthy tool
 * needs no badge.
 */
function ToolCard({
  tool,
  position,
  onToggled,
}: {
  tool: ToolDto;
  /** Where this card sits in the list, for the roving gesture focus. */
  position: number;
  onToggled: () => void;
}) {
  const toast = useToast();
  const focused = useGestureFocused(position);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.tools.setEnabled(tool.id, enabled),
    onSuccess: onToggled,
    // Disabling is refused while an automation still uses the tool, and the
    // API's message names them. Without this the click did nothing visible.
    onError: (error: unknown) =>
      toast.error(error instanceof Error ? error.message : 'Could not change that tool.'),
  });

  const cost: string[] = [];
  if (tool.resources.vramMb > 0) cost.push(`${(tool.resources.vramMb / 1024).toFixed(tool.resources.vramMb % 1024 ? 1 : 0)} GB VRAM`);
  if (tool.resources.memoryMb > 0) cost.push(`${(tool.resources.memoryMb / 1024).toFixed(tool.resources.memoryMb % 1024 ? 1 : 0)} GB RAM`);
  const status = tool.health?.status ?? 'UNKNOWN';
  const dot = tool.enabled ? HEALTH_DOT[status] : undefined;
  const name = tool.node.label || tool.name;

  return (
    <section
      {...gestureItem}
      className={clsx(
        'panel group relative flex flex-col gap-3 p-4 transition-[border-color,background-color,transform] duration-150 hover:-translate-y-0.5 hover:border-signal/45',
        !tool.enabled && 'opacity-55',
        // A hand is on this card. Shown with the focus ring the keyboard
        // already uses, so there is one idea of "the thing you are on".
        focused && 'outline outline-2 outline-offset-2 outline-signal',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <ToolTile brand={tool.node.brand} icon={tool.node.icon} accent={accentFor(tool.category)} size={44} />
        {dot ? (
          <span className="flex items-center gap-1.5 text-[11px] text-text-dim" title={tool.health?.message ?? status}>
            <span className={clsx('size-2 rounded-full', dot)} />
            {status === 'UNAVAILABLE' ? 'Down' : 'Degraded'}
          </span>
        ) : !tool.enabled ? (
          <span className="text-[11px] font-semibold text-text-faint">Off</span>
        ) : null}
      </div>

      <div className="min-w-0 flex-1">
        <h2 className="line-clamp-1 text-[15px] font-semibold text-text">
          {/* The card's one link, stretched over the whole card; the actions
              below sit above it. */}
          <Link
            href={`/tools/${tool.id}`}
            aria-disabled={!tool.enabled}
            className={clsx('after:absolute after:inset-0 after:rounded-[inherit] focus-visible:outline-none', !tool.enabled && 'pointer-events-none')}
          >
            {name}
          </Link>
        </h2>
        <p className="mt-1 line-clamp-2 min-h-[2.5em] text-[13px] leading-[1.25rem] text-text-dim">{tool.description}</p>
      </div>

      <div className="flex items-center gap-2 border-t border-line-bright/25 pt-3 text-[11px] text-text-faint">
        <span className="min-w-0 flex-1 truncate capitalize">
          {tool.category}
          {cost.length ? ` · ${cost.join(' · ')}` : ''}
        </span>
        <Link
          href="/automation"
          className="relative z-10 rounded-full px-2 py-1 font-medium text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-signal"
        >
          Automate
        </Link>
        <button
          type="button"
          onClick={() => toggle.mutate(!tool.enabled)}
          disabled={toggle.isPending}
          className={clsx(
            'relative z-10 rounded-full px-2 py-1 font-medium transition-colors hover:bg-panel-raised/70 disabled:opacity-40',
            tool.enabled ? 'text-text-faint hover:text-state-cancelled' : 'text-state-completed',
          )}
        >
          {tool.enabled ? 'Disable' : 'Enable'}
        </button>
      </div>
    </section>
  );
}

function CategoryChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={clsx(
        'h-8 rounded-full border px-3.5 text-xs font-medium capitalize transition-colors',
        active
          ? 'border-signal bg-signal/12 text-signal'
          : 'border-line-bright/50 bg-panel/50 text-text-dim hover:border-line-bright hover:text-text',
      )}
    >
      {children}
    </button>
  );
}
