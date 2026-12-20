'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import clsx from 'clsx';
import { humanizeSummary } from './transcript';
import { formatElapsed, type NovaActivity, type ThinkSpan } from '@homelab/shared';
import type { LiveCall } from './use-nova';
import { refKey } from './use-turn-jobs';

/**
 * Everything Nova did in this conversation, turn by turn, as one list.
 *
 * It used to be the live turn alone, so every new question — spoken ones
 * especially — wiped what came before. The history is the stored activity
 * (`GET /nova/conversations/:id/activity`) plus the live turn, merged the way
 * the transcript merges its messages; only a new conversation empties it.
 *
 * Time still matters most, so each row carries a faint bar proportional to its
 * share of the longest step, and repeats collapse — five identical "Checking …"
 * calls are one row, ×5. Virtualised: a long conversation is hundreds of rows,
 * and only the ones on screen are in the DOM.
 *
 * A step that started something — a job, a run — is a button: it selects that
 * result into the viewer beside the list, which shows one thing at a time.
 */

export interface StepSource {
  key: string;
  summary: string;
  result?: string | undefined;
  status: LiveCall['status'];
  startedAt: number;
  endedAt?: number | undefined;
  turn: number;
  /** What this step started, keyed as the viewer keys it — `job:<id>`/`run:<id>`. */
  resultKey?: string | null;
}

/** A stored call, in the shape the list draws. */
export function stepFromActivity(entry: NovaActivity): StepSource {
  return {
    key: entry.callId,
    summary: entry.summary,
    result: entry.result,
    status: entry.declined ? 'declined' : entry.ok ? 'ok' : 'failed',
    startedAt: Date.parse(entry.startedAt),
    endedAt: Date.parse(entry.endedAt),
    turn: entry.turn,
    resultKey: refKey(entry.ref),
  };
}

/** A live call, in the same shape. */
export function stepFromLive(call: LiveCall, turn: number): StepSource {
  return {
    key: call.callId,
    summary: call.summary,
    result: call.result,
    status: call.status,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    turn,
    resultKey: refKey(call.ref),
  };
}

type Item =
  | { kind: 'turn'; key: string; at: number }
  | {
      kind: 'step';
      key: string;
      summary: string;
      result?: string | undefined;
      status: RowState;
      count: number;
      ms: number;
      resultKey: string | null;
    };

const ROW_PX = 32;
const DIVIDER_PX = 28;

export function StepsList({
  steps,
  thinking,
  liveTurn,
  selected,
  onSelect,
}: {
  steps: StepSource[];
  thinking: ThinkSpan[];
  /** The live turn's index, so its thinking time sits at its head. */
  liveTurn: number | null;
  /** The result showing in the viewer. */
  selected: string | null;
  onSelect: (key: string) => void;
}) {
  const running = steps.some((step) => step.endedAt === undefined);
  const now = useNow(running);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  const items = useMemo(() => layout(steps, thinking, liveTurn, now), [steps, thinking, liveTurn, now]);
  const longest = useMemo(
    () => Math.max(1, ...items.map((item) => (item.kind === 'step' ? item.ms : 0))),
    [items],
  );

  const virtual = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: (index) => (items[index]?.kind === 'turn' ? DIVIDER_PX : ROW_PX),
    getItemKey: (index) => items[index]?.key ?? index,
    overscan: 8,
  });

  // Follow the newest step while the operator is at the bottom; leave them be
  // once they have scrolled up to read something.
  useEffect(() => {
    if (pinned.current && items.length > 0) virtual.scrollToIndex(items.length - 1, { align: 'end' });
  }, [items.length, virtual]);

  if (items.length === 0) {
    return <p className="px-4 py-4 text-[13px] text-text-dim">Steps appear here as Nova works.</p>;
  }

  return (
    <div
      ref={scroller}
      className="h-full overflow-y-auto px-2"
      onScroll={(event) => {
        const box = event.currentTarget;
        pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
      }}
    >
      <ol aria-label="Steps" className="relative" style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map((row) => {
          const item = items[row.index]!;
          return (
            <li
              key={row.key}
              className="absolute inset-x-0"
              style={{ top: row.start, height: row.size }}
            >
              {item.kind === 'turn' ? (
                <div className="flex h-full items-end gap-2 px-2 pb-1 text-xs text-text-faint">
                  <span className="tabular">
                    {new Date(item.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                  </span>
                  <span className="h-px flex-1 bg-line" aria-hidden />
                </div>
              ) : (
                <Row item={item} longest={longest} selected={item.resultKey !== null && item.resultKey === selected} onSelect={onSelect} />
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

type RowState = LiveCall['status'] | 'thinking';

function Row({
  item,
  longest,
  selected,
  onSelect,
}: {
  item: Extract<Item, { kind: 'step' }>;
  longest: number;
  selected: boolean;
  onSelect: (key: string) => void;
}) {
  const resultKey = item.resultKey;
  const Element = resultKey ? 'button' : 'div';
  return (
    <Element
      {...(resultKey
        ? { type: 'button' as const, onClick: () => onSelect(resultKey), 'aria-pressed': selected, 'data-gesture-item': true }
        : {})}
      className={clsx(
        'relative flex h-full w-full items-center gap-2.5 overflow-hidden rounded-xl px-2.5 text-left text-xs transition-colors',
        resultKey && 'cursor-pointer hover:bg-panel-raised/70',
        selected && 'ring-1 ring-inset ring-signal',
      )}
      title={item.result ? `${item.summary}\n${item.result}` : item.summary}
    >
      <span
        aria-hidden
        className={clsx('absolute inset-y-1 left-0 rounded-lg transition-[width] duration-500 ease-out', BAR[item.status])}
        style={{ width: `${Math.max(2, (item.ms / longest) * 100)}%` }}
      />
      <span className={clsx('relative size-1.5 shrink-0 rounded-full', DOT[item.status])} aria-hidden />
      <span className={clsx('relative truncate', item.status === 'thinking' ? 'text-text-faint' : 'text-text-dim')}>
        {humanizeSummary(item.summary)}
      </span>
      {item.count > 1 ? <span className="tabular relative shrink-0 rounded-full bg-panel-raised px-1.5 text-[11px] text-text-faint">×{item.count}</span> : null}
      <span className="tabular relative ml-auto shrink-0 text-text-faint">{formatElapsed(item.ms)}</span>
    </Element>
  );
}

/**
 * Steps into drawable items: a divider where each turn begins, the live turn's
 * thinking at its head, and consecutive calls that say the same thing merged.
 */
function layout(steps: StepSource[], thinking: ThinkSpan[], liveTurn: number | null, now: number): Item[] {
  const items: Item[] = [];
  let turn: number | null = null;
  const thought = thinking.reduce((sum, span) => sum + Math.max(0, span.endedAt - span.startedAt), 0);
  let thoughtShown = false;

  const openTurn = (index: number, at: number) => {
    items.push({ kind: 'turn', key: `turn-${index}`, at });
    turn = index;
    if (index === liveTurn && thought > 0 && !thoughtShown) {
      thoughtShown = true;
      items.push({ kind: 'step', key: 'thinking', summary: 'Thinking', status: 'thinking', count: 1, ms: thought, resultKey: null });
    }
  };

  for (const step of steps) {
    if (step.turn !== turn) openTurn(step.turn, step.startedAt);
    const ms = Math.max(0, (step.endedAt ?? now) - step.startedAt);
    const last = items.at(-1);
    const resultKey = step.resultKey ?? null;
    // Two calls that started different things are two results, and each must
    // stay selectable — only a repeat that made nothing new collapses.
    if (
      last?.kind === 'step' &&
      last.status !== 'thinking' &&
      last.summary === step.summary &&
      last.resultKey === null &&
      resultKey === null
    ) {
      last.count += 1;
      last.ms += ms;
      last.status = step.status;
      last.result = step.result;
      continue;
    }
    items.push({ kind: 'step', key: step.key, summary: step.summary, result: step.result, status: step.status, count: 1, ms, resultKey });
  }

  // A live turn that has only thought so far still shows that it is thinking.
  if (liveTurn !== null && thought > 0 && !thoughtShown) openTurn(liveTurn, thinking[0]?.startedAt ?? now);
  return items;
}

function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

/** The lab's own state colours, so running here is running on the Jobs page. */
const BAR: Record<RowState, string> = {
  thinking: 'bg-panel-raised/50',
  running: 'bg-state-running/12',
  ok: 'bg-panel-raised/60',
  failed: 'bg-state-failed/15',
  declined: 'bg-state-cancelled/10',
};

const DOT: Record<RowState, string> = {
  thinking: 'bg-line-bright',
  running: 'bg-state-running pulse',
  ok: 'bg-state-completed',
  failed: 'bg-state-failed',
  declined: 'bg-state-cancelled',
};
