'use client';

import { Handle, Position, type NodeProps, type Node } from '@xyflow/react';
import clsx from 'clsx';
import { CalendarX, Clock, Hourglass } from 'lucide-react';
import { DAILY_LIMIT_CODE, type NodeRunStatus, type ToolDto } from '@homelab/shared';
import { countdown, useNow } from '@/lib/countdown';
import { NodePlate } from './icon';
import { accentFor, NODE_STATE_STYLES } from './node-styles';

/**
 * The one node component.
 *
 * There is deliberately no per-tool node type. Everything shown here — label,
 * mark, category, inputs, resource cost — is read from the tool's manifest, so
 * registering a tool produces a working node with no UI work at all. That is
 * the whole of §6 (ADR 0008, docs/node-generation.md).
 */
export interface ToolNodeData extends Record<string, unknown> {
  tool: ToolDto | undefined;
  /** The tool id, kept separately so an unregistered tool still renders. */
  toolId: string;
  label: string;
  /** Brand mark id, already resolved against this node's own inputs. */
  brand?: string | null;
  /** Which inputs are set, and how. Drives the summary lines. */
  boundFields: string[];
  literalFields: string[];
  /** Live state when the canvas is showing a run rather than the editor. */
  status?: NodeRunStatus;
  durationMs?: number | null;
  error?: string | null;
  errorCode?: string | null;
  /** A held publisher's slot and the rule holding it (ADR 0026), from its Job. */
  scheduledFor?: string | null;
  blockedReason?: string | null;
  problems?: string[];
}

export type ToolFlowNode = Node<ToolNodeData, 'tool'>;

export function ToolNode({ data, selected }: NodeProps<ToolFlowNode>) {
  const status = data.status ?? 'PENDING';
  const style = NODE_STATE_STYLES[status];
  const missing = !data.tool;
  const hasProblems = (data.problems?.length ?? 0) > 0;
  const broken = missing || hasProblems;

  const isTrigger = data.tool?.trigger != null;
  const isApproval = data.tool?.approval === true;
  const vramMb = data.tool?.resources.vramMb ?? 0;

  return (
    <div
      className={clsx(
        'relative w-[224px] overflow-hidden rounded-panel border bg-panel text-left transition-colors',
        // The border is now identity, not state: selection is the cursor, and a
        // broken node is a thing the graph will not run. State lives on the
        // rail, which is why a colour logo can sit here without competing.
        broken ? 'border-state-failed' : selected ? 'border-signal' : 'border-line',
      )}
    >
      {/*
       * The state rail. Same token as everywhere else — a running node is the
       * same cyan as a running job in the jobs table, which is the point; only
       * where it is drawn has changed.
       */}
      {data.status ? (
        <span
          aria-hidden
          className={clsx(
            'absolute inset-y-0 left-0 w-[2px]',
            style.rail,
            status === 'RUNNING' && 'pulse',
          )}
        />
      ) : null}

      <NodeHandle type="target" position={Position.Left} hidden={isTrigger} />

      <header className="flex items-center gap-2.5 border-b border-line py-2 pr-2.5 pl-3">
        <NodePlate
          brand={data.brand ?? null}
          icon={data.tool?.node.icon ?? 'Box'}
          accent={accentFor(data.tool?.category ?? '')}
          // A gate is a property of the node, not only of a run in progress —
          // so it is visible while you are still building the graph.
          ring={isApproval ? 'border-state-waiting' : undefined}
        />

        <div className="min-w-0 flex-1">
          <div className="truncate font-display text-[13px] leading-tight font-medium text-text">
            {data.label}
          </div>
          {/*
           * Verbatim, not an eyebrow: `KAGGLE.IMAGE` is harder to read than
           * `kaggle.image` and buys nothing but decoration.
           */}
          <div className="mt-0.5 truncate text-[10px] leading-tight text-text-faint">
            {data.toolId}
          </div>
        </div>

        {data.status ? (
          <span
            className={clsx('size-2 shrink-0 rounded-full', style.dot, status === 'RUNNING' && 'pulse')}
            aria-label={style.label}
          />
        ) : null}
      </header>

      <div className="space-y-1 px-3 py-2">
        {missing ? (
          <p className="text-[11px] text-state-failed">This tool is not registered in this lab.</p>
        ) : null}

        {hasProblems ? <p className="text-[11px] text-state-failed">{data.problems?.[0]}</p> : null}

        {data.boundFields.length > 0 ? (
          <Summary label="from" fields={data.boundFields} className="text-signal" />
        ) : null}
        {data.literalFields.length > 0 ? (
          <Summary label="set" fields={data.literalFields} className="text-text-dim" />
        ) : null}

        {data.boundFields.length === 0 && data.literalFields.length === 0 && !broken ? (
          <p className="text-[11px] text-text-faint">No inputs configured</p>
        ) : null}

        {data.status === 'SKIPPED' && data.errorCode === DAILY_LIMIT_CODE ? (
          // Not a failure and not "the branch not taken": the day was full.
          <p className="flex items-start gap-1.5 text-[11px] text-state-cancelled" title={data.error ?? undefined}>
            <CalendarX size={12} strokeWidth={1.75} className="mt-0.5 shrink-0" />
            <span className="line-clamp-2">Daily limit — skipped</span>
          </p>
        ) : data.error ? (
          <p className="line-clamp-2 text-[11px] text-state-failed">{data.error}</p>
        ) : null}

        {data.status === 'QUEUED' && (data.scheduledFor || data.blockedReason) ? (
          <Held scheduledFor={data.scheduledFor ?? null} reason={data.blockedReason ?? null} />
        ) : null}
      </div>

      {/*
       * Measurements, not configuration — so they get their own strip rather
       * than queueing behind the input summary, and the strip only exists when
       * there is something to put in it.
       */}
      {vramMb > 0 || (data.status && data.durationMs != null) ? (
        <footer className="flex items-center justify-between gap-2 border-t border-line px-3 py-1.5">
          <span className="tabular text-[10px] text-text-faint">
            {vramMb > 0 ? `${vramMb.toLocaleString()} MB VRAM` : ''}
          </span>
          <span className="tabular text-[10px] text-text-dim">
            {data.status && data.durationMs != null ? formatDuration(data.durationMs) : ''}
          </span>
        </footer>
      ) : null}

      <NodeHandle type="source" position={Position.Right} />
    </div>
  );
}

/**
 * A queued node that is waiting on purpose — a held publisher — with a live
 * countdown to its slot, so a run that is pacing its posts does not look
 * stuck. The rule holding it is the tooltip.
 */
function Held({ scheduledFor, reason }: { scheduledFor: string | null; reason: string | null }) {
  const now = useNow();
  const ordered = reason?.startsWith('Waiting:');
  const label = ordered
    ? reason!.replace(/\s*\(.*\)$/, '')
    : scheduledFor
      ? `Posts ${countdown(scheduledFor, now)}`
      : 'Held for pacing';
  return (
    <p className="flex items-center gap-1.5 text-[11px] text-state-waiting" title={reason ?? undefined}>
      {ordered ? (
        <Hourglass size={12} strokeWidth={1.75} className="shrink-0" />
      ) : (
        <Clock size={12} strokeWidth={1.75} className="shrink-0" />
      )}
      <span className="tabular truncate">{label}</span>
    </p>
  );
}

/**
 * A handle with a hit area larger than its dot.
 *
 * The visible target is 8px because that is what reads correctly at canvas
 * zoom; the grabbable one is 16px because 8px is genuinely hard to hit with a
 * mouse. A trigger has no input: it is a graph root by definition, so there is
 * nothing to connect and the missing handle says so.
 */
function NodeHandle({
  type,
  position,
  hidden,
}: {
  type: 'source' | 'target';
  position: Position;
  hidden?: boolean;
}) {
  if (hidden) return null;

  return (
    <Handle
      type={type}
      position={position}
      className="!size-4 !border-0 !bg-transparent after:absolute after:top-1/2 after:left-1/2 after:size-2 after:-translate-x-1/2 after:-translate-y-1/2 after:rounded-full after:border after:border-line-bright after:bg-panel-raised after:transition-colors hover:after:border-signal hover:after:bg-signal-dim"
    />
  );
}

function Summary({
  label,
  fields,
  className,
}: {
  label: string;
  fields: string[];
  className: string;
}) {
  const shown = fields.slice(0, 3).join(', ');
  const rest = fields.length > 3 ? ` +${fields.length - 3}` : '';
  return (
    <p className="flex gap-2 text-[11px]">
      <span className="w-8 shrink-0 text-text-faint">{label}</span>
      <span className={clsx('truncate', className)}>
        {shown}
        {rest}
      </span>
    </p>
  );
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}
