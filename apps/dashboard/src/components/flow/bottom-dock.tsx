'use client';

import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { ChevronDown, PlayCircle, RefreshCw, TriangleAlert, X } from 'lucide-react';
import { api } from '@/lib/api';
import type { WorkflowNode } from '@homelab/shared';
import { ResizeHandle } from '../ui/resize-handle';
import { useResizablePanel } from '../ui/use-resizable-panel';
import { JsonTree } from './json-tree';

/**
 * The dock under the canvas, where a node's real output is inspected.
 *
 * It exists because the output picker needs somewhere with room: a tree six
 * levels deep does not fit in a 300px rail beside the fields it is filling in.
 * Vertically resizable, and collapsed by default so it costs nothing until
 * asked for.
 *
 * It must live inside the canvas's bounded flex column — React Flow measures
 * its container, and a parent that is not itself a flex box leaves the canvas
 * at auto height, which renders zero pixels and looks like a broken page.
 */

export interface DockTarget {
  /** The upstream node whose output is being inspected. */
  nodeId: string;
  /** The downstream field a picked path will be written into. */
  field: string;
}

export function BottomDock({
  workflowId,
  target,
  nodes,
  selectedPath,
  onPick,
  onClose,
  onRunNode,
  running,
}: {
  workflowId: string;
  target: DockTarget;
  nodes: WorkflowNode[];
  selectedPath: string | null;
  onPick: (path: string, fingerprint: string | null) => void;
  onClose: () => void;
  onRunNode: (nodeId: string) => void;
  running: boolean;
}) {
  const panel = useResizablePanel({
    storageKey: 'dock',
    direction: 'vertical',
    // The handle is above the dock, so dragging up grows it.
    edge: 'start',
    defaultSize: 260,
    minSize: 120,
    // Relative, so the canvas keeps a usable share of a short viewport.
    maxSize: () => Math.max(200, Math.round(window.innerHeight * 0.7)),
  });

  const sample = useQuery({
    queryKey: ['output-sample', workflowId, target.nodeId],
    queryFn: () => api.workflows.outputSample(workflowId, target.nodeId),
    // Never cached across mounts: the point of this panel is to show what the
    // node returned *last time it ran*, and a stale tree is worse than a spinner.
    staleTime: 0,
  });

  const sourceNode = nodes.find((node) => node.id === target.nodeId);
  const sourceLabel = sourceNode?.label ?? sourceNode?.toolId ?? target.nodeId;
  const data = sample.data;

  return (
    <>
      <ResizeHandle panel={panel} direction="vertical" />
      <section
        ref={panel.panelRef as React.RefCallback<HTMLElement>}
        style={{ height: `var(--panel-size, 260px)` }}
        className="flex shrink-0 flex-col border-t border-line bg-panel"
        aria-label="Node output"
      >
        <header className="flex items-center gap-2 border-b border-line px-3 py-1.5">
          <span className="eyebrow">Output of</span>
          <span className="truncate font-display text-xs text-text">{sourceLabel}</span>
          <span className="eyebrow text-text-faint">→ {target.field}</span>

          <div className="ml-auto flex items-center gap-1.5">
            {data?.capturedAt ? (
              <span className="text-[11px] text-text-faint">
                from {new Date(data.capturedAt).toLocaleString()}
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => onRunNode(target.nodeId)}
              disabled={running}
              className="flex items-center gap-1 rounded-xl border border-line-bright/50 px-2 py-1 text-[11px] text-text-dim hover:border-line-bright hover:text-text disabled:opacity-50"
            >
              {data?.available ? (
                <RefreshCw size={11} strokeWidth={1.75} aria-hidden />
              ) : (
                <PlayCircle size={11} strokeWidth={1.75} aria-hidden />
              )}
              {running ? 'Running…' : data?.available ? 'Run & reinspect' : 'Run to inspect'}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close output panel"
              className="rounded p-1 text-text-faint hover:text-text"
            >
              <X size={13} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-auto p-1.5">
          {sample.isPending ? (
            <p className="p-2 text-xs text-text-faint">Loading…</p>
          ) : !data?.available || !data.tree ? (
            <Empty label={sourceLabel} />
          ) : (
            <JsonTree
              root={data.tree}
              selectedPath={selectedPath}
              onSelect={(path) => onPick(path, data.fingerprint)}
            />
          )}
        </div>
      </section>
    </>
  );
}

function Empty({ label }: { label: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center">
      <ChevronDown size={16} strokeWidth={1.5} className="text-text-faint" aria-hidden />
      <p className="text-xs text-text-dim">“{label}” has not produced output yet.</p>
      <p className="max-w-md text-[11px] text-text-faint">
        Run it once and its real output appears here as a tree — including everything inside arrays,
        which a tool&apos;s schema alone cannot describe. Running tests that node on its own; the
        workflow is not saved and nothing else executes.
      </p>
    </div>
  );
}

/** Shown in the inspector when a saved path no longer matches the output. */
export function DriftWarning({ onReinspect }: { onReinspect: () => void }) {
  return (
    <p
      className={clsx(
        'mt-1 flex items-start gap-1.5 rounded border border-state-cancelled/30',
        'bg-state-cancelled/5 px-2 py-1 text-[11px] text-state-cancelled',
      )}
    >
      <TriangleAlert size={11} strokeWidth={1.75} className="mt-0.5 shrink-0" aria-hidden />
      <span className="flex-1">
        This node&apos;s output changed shape since the path was chosen.{' '}
        <button type="button" onClick={onReinspect} className="underline hover:text-text">
          Re-inspect
        </button>{' '}
        to check it still resolves.
      </span>
    </p>
  );
}
