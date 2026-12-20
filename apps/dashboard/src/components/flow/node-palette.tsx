'use client';

import { useMemo, useState } from 'react';
import { isSwitchedOff, useSwitchedOffPlatforms } from '@/lib/switched-off';
import clsx from 'clsx';
import { Search } from 'lucide-react';
import type { ToolDto } from '@homelab/shared';
import { ResizeHandle } from '../ui/resize-handle';
import { useResizablePanel } from '../ui/use-resizable-panel';
import { NodePlate } from './icon';
import { accentFor } from './node-styles';

/**
 * The node palette, built entirely from GET /tools.
 *
 * Nothing here is hand-maintained: a tool registered this morning is in the
 * palette this morning, grouped by its own category and searchable by its own
 * description (docs/node-generation.md).
 */
export function NodePalette({
  tools,
  onAdd,
}: {
  tools: ToolDto[];
  onAdd: (tool: ToolDto) => void;
}) {
  const [query, setQuery] = useState('');
  const off = useSwitchedOffPlatforms();

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const visible = tools
      .filter((tool) => !tool.node.hidden)
      .filter((tool) => !isSwitchedOff(tool, off))
      .filter((tool) =>
        needle === ''
          ? true
          : `${tool.name} ${tool.id} ${tool.description} ${tool.category}`
              .toLowerCase()
              .includes(needle),
      );

    const byCategory = new Map<string, ToolDto[]>();
    for (const tool of visible) {
      const bucket = byCategory.get(tool.category) ?? [];
      bucket.push(tool);
      byCategory.set(tool.category, bucket);
    }

    return [...byCategory.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [tools, query, off]);

  const panel = useResizablePanel({
    storageKey: 'palette',
    direction: 'horizontal',
    edge: 'end',
    defaultSize: 230,
    minSize: 180,
    maxSize: 420,
  });

  return (
    <>
      <aside
        ref={panel.panelRef as React.RefCallback<HTMLElement>}
        // Width comes from the CSS variable the hook writes during a drag, so
        // resizing reflows this one box and never re-renders React.
        style={{ width: `var(--panel-size, 230px)` }}
        className="flex shrink-0 flex-col border-r border-line bg-panel"
      >
        <div className="border-b border-line p-2">
          <label className="relative block">
            <Search
              size={13}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-text-faint"
              aria-hidden
            />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search tools"
              aria-label="Search tools"
              className="w-full rounded-xl border border-line-bright/50 bg-ink py-1.5 pr-2 pl-7 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
            />
          </label>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {groups.length === 0 ? (
            <p className="px-1 py-4 text-xs text-text-faint">
              {tools.length === 0 ? 'No tools registered yet.' : `Nothing matches “${query}”.`}
            </p>
          ) : null}

          {groups.map(([category, entries]) => (
            <section key={category} className="mb-3">
              <h3 className="eyebrow px-1 pb-1">{category}</h3>
              <ul className="space-y-0.5">
                {entries.map((tool) => (
                  <li key={tool.id}>
                    <button
                      type="button"
                      onClick={() => onAdd(tool)}
                      disabled={!tool.enabled}
                      title={tool.description}
                      draggable
                      onDragStart={(event) => {
                        event.dataTransfer.setData('application/homelab-tool', tool.id);
                        event.dataTransfer.effectAllowed = 'copy';
                      }}
                      className={clsx(
                        'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors',
                        tool.enabled ? 'hover:bg-panel-raised' : 'cursor-not-allowed opacity-40',
                      )}
                    >
                      <NodePlate
                        brand={tool.node.brand}
                        icon={tool.node.icon}
                        size={22}
                        accent={accentFor(tool.category)}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-text">{tool.name}</span>
                        <span className="block truncate text-[11px] text-text-faint">
                          {tool.description}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <p className="border-t border-line px-3 py-2 text-[11px] text-text-faint">
          Click or drag a tool onto the canvas.
        </p>
      </aside>
      <ResizeHandle panel={panel} direction="horizontal" />
    </>
  );
}
