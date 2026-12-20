'use client';

import { useState } from 'react';
import clsx from 'clsx';
import {
  Braces,
  Brackets,
  ChevronRight,
  CircleSlash,
  FileDown,
  Hash,
  Link2,
  ToggleLeft,
  Type,
} from 'lucide-react';
import type { JsonNode } from '@/lib/api';

/**
 * A node's real output, as something you click rather than something you type.
 *
 * Every row carries its canonical path, so selecting a value is selecting a
 * binding. Arrays are numbered and expandable, which is the whole point: the
 * schema-derived picker this replaces could describe `files` but never
 * `files[0].url`.
 */

const KIND_ICONS = {
  object: Braces,
  array: Brackets,
  string: Type,
  number: Hash,
  boolean: ToggleLeft,
  null: CircleSlash,
} as const;

export function JsonTree({
  root,
  selectedPath,
  onSelect,
}: {
  root: JsonNode;
  selectedPath?: string | null;
  onSelect?: (path: string) => void;
}) {
  return (
    <ul className="text-[11px] leading-relaxed">
      {(root.children ?? []).map((child) => (
        <TreeRow
          key={child.path}
          node={child}
          depth={0}
          selectedPath={selectedPath ?? null}
          onSelect={onSelect}
        />
      ))}
      {root.children?.length ? null : (
        <li className="px-2 py-1 text-text-faint">This node returned no fields.</li>
      )}
    </ul>
  );
}

function TreeRow({
  node,
  depth,
  selectedPath,
  onSelect,
}: {
  node: JsonNode;
  depth: number;
  selectedPath: string | null;
  onSelect?: (path: string) => void;
}) {
  // Containers start open for the first two levels: the value someone wants is
  // usually a couple of levels down, and making them click twice to see
  // anything defeats the purpose.
  const [open, setOpen] = useState(depth < 2);
  const branch = node.kind === 'object' || node.kind === 'array';
  const selected = selectedPath === node.path;
  const Icon = node.fileRef ? FileDown : KIND_ICONS[node.kind];

  return (
    <li>
      <div
        className={clsx(
          'group flex items-center gap-1 rounded px-1 py-0.5',
          selected ? 'bg-signal/15' : 'hover:bg-panel-raised',
        )}
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
      >
        {branch ? (
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-label={open ? `Collapse ${node.key}` : `Expand ${node.key}`}
            aria-expanded={open}
            className="shrink-0 rounded p-0.5 text-text-faint hover:text-text"
          >
            <ChevronRight size={11} className={clsx('transition-transform', open && 'rotate-90')} />
          </button>
        ) : (
          <span className="w-[16px] shrink-0" aria-hidden />
        )}

        <Icon
          size={11}
          strokeWidth={1.75}
          aria-hidden
          className={clsx('shrink-0', node.fileRef ? 'text-signal' : 'text-text-faint')}
        />

        <span className={clsx('shrink-0', selected ? 'text-signal' : 'text-text')}>{node.key}</span>

        <span className="min-w-0 flex-1 truncate text-text-faint">
          {node.preview}
          {node.truncated ? ' · truncated' : ''}
        </span>

        {onSelect ? (
          <button
            type="button"
            onClick={() => onSelect(node.path)}
            title={node.path}
            className={clsx(
              'shrink-0 rounded border px-1.5 py-0.5 font-sans text-[10px] transition-opacity',
              selected
                ? 'border-signal text-signal'
                : 'border-line text-text-dim opacity-0 group-hover:opacity-100 focus:opacity-100 hover:border-line-bright hover:text-text',
            )}
          >
            <Link2 size={10} strokeWidth={1.75} className="mr-0.5 inline" aria-hidden />
            {selected ? 'Selected' : 'Use'}
          </button>
        ) : null}
      </div>

      {branch && open ? (
        <ul>
          {(node.children ?? []).map((child) => (
            <TreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              onSelect={onSelect}
            />
          ))}
          {node.truncated ? (
            <li
              className="px-1 py-0.5 text-text-faint"
              style={{ paddingLeft: `${(depth + 1) * 12 + 24}px` }}
            >
              … {(node.childCount ?? 0) - (node.children?.length ?? 0)} more not shown
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}
