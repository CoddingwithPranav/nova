'use client';

import Link from 'next/link';
import clsx from 'clsx';
import type { ToolDto } from '@homelab/shared';

const HEALTH_COLOR: Record<string, string> = {
  HEALTHY: 'bg-state-completed',
  DEGRADED: 'bg-state-cancelled',
  UNAVAILABLE: 'bg-state-failed',
  UNKNOWN: 'bg-state-queued',
};

/**
 * Every tool as a dot and a name, healthy ones quiet, anything else first —
 * fifty tools fit in the space the old list gave twelve, and the eye lands
 * on the one that is red.
 */
export function ToolsHealth({ tools }: { tools: ToolDto[] }) {
  const sorted = [...tools].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const unhealthy = sorted.filter((tool) => rank(tool) < 2).length;

  return (
    <div className="px-4 py-3">
      <p className="mb-2 text-[11px] text-text-faint">
        {tools.length} tools{unhealthy > 0 ? ` · ${unhealthy} need attention` : ' · all healthy'}
      </p>
      <ul className="grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-3">
        {sorted.map((tool) => {
          const status = tool.enabled ? (tool.health?.status ?? 'UNKNOWN') : 'OFF';
          return (
            <li key={tool.id}>
              <Link href={`/tools/${tool.id}`} className="flex items-center gap-2 truncate text-xs text-text-dim hover:text-text" title={`${tool.name} — ${status}`}>
                <span className={clsx('size-1.5 shrink-0 rounded-full', tool.enabled ? HEALTH_COLOR[status] : 'bg-line-bright')} />
                <span className={clsx('truncate', rank(tool) < 2 && 'text-text')}>{tool.name}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function rank(tool: ToolDto): number {
  if (!tool.enabled) return 3;
  const status = tool.health?.status ?? 'UNKNOWN';
  if (status === 'UNAVAILABLE') return 0;
  if (status === 'DEGRADED') return 1;
  return 2;
}
